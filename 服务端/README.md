# 服务端 · 云同步

「优日」的同步服务：一个单文件 Python 服务（只用标准库），给 App 的同步页提供账号登录、快照上传下载和历史版本。App 的另一条通道仍然是坚果云 WebDAV，两边互不影响。

## 为什么是现在这套

- 手机端是 Capacitor WebView，Android 默认不允许明文 HTTP，所以同步入口必须是 **HTTPS**。
- 现在跑在 Azure 那台机器上（`ssh az`）。它已经有自己的域名 `mem.glazerain.icu` 和一只 memos 用的 nginx 容器，443 上有有效证书。所以直接复用这条现成的入口，加一个 `location /youri/` 反代到宿主机上的同步服务，不用再申请域名、证书，也不用动云厂商的安全组。
- 服务绑定在 `172.18.0.1:8787`（docker0 网关地址）而不是 `127.0.0.1`：反代在容器里，容器访问宿主必须走这个地址。这也是这台机器上另一个服务（记账本 API）的既有做法。

```
手机 App ──HTTPS──> mem.glazerain.icu/youri/... (nginx 容器, 443)
                          │  proxy_pass 剥离 /youri 前缀
                          ▼
                    172.18.0.1:8787  youri_sync.py (systemd)
                          │
                          ▼
                    /var/lib/youri-sync/<账号哈希>/
                        snapshot.json  meta.json  versions/
```

## 部署步骤

服务器：Ubuntu 24.04 / Python 3.12。

```bash
# 1. 服务账号与目录
sudo useradd --system --home /opt/youri-sync --shell /usr/sbin/nologin youri
sudo mkdir -p /opt/youri-sync /etc/youri-sync /var/lib/youri-sync
sudo chown youri:youri /var/lib/youri-sync
sudo chmod 750 /var/lib/youri-sync

# 2. 放代码与单元
sudo install -o root -g root -m 644 youri_sync.py /opt/youri-sync/youri_sync.py
sudo install -o root -g root -m 644 youri-sync.service /etc/systemd/system/youri-sync.service

# 3. 初始化配置（生成 token_secret），建账号
sudo python3 /opt/youri-sync/youri_sync.py --config /etc/youri-sync/config.json init
sudo python3 /opt/youri-sync/youri_sync.py --config /etc/youri-sync/config.json adduser youri
sudo chown root:youri /etc/youri-sync/config.json && sudo chmod 640 /etc/youri-sync/config.json

# 4. 常驻
sudo systemctl daemon-reload
sudo systemctl enable --now youri-sync.service
curl -s http://172.18.0.1:8787/api/health
```

第 3 步用 `sudo` 直接跑而不是 `sudo -u youri`：`adduser` / `passwd` / `deluser` 要写 `/etc/youri-sync/config.json`，而这个文件是 `root:youri 640`，服务账号只能读。改完配置记得把属主改回来，否则服务读不到配置。

第 5 步是反代：编辑 memos 的 nginx 配置（宿主 `/opt/memos/nginx/nginx.conf`，容器内只读挂载），在 443 那个 server 块里加：

```nginx
# Youri sync API: host systemd unit youri-sync listens 172.18.0.1:8787
location /youri/ {
    proxy_pass http://172.18.0.1:8787/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    proxy_read_timeout 120s;
    client_max_body_size 12m;
}
```

改完先备份原文件，再验证并热重载：

```bash
sudo cp -a /opt/memos/nginx/nginx.conf /opt/memos/nginx/nginx.conf.bak-$(date +%Y%m%d-%H%M%S)
sudo docker exec memos-nginx nginx -t && sudo docker exec memos-nginx nginx -s reload
curl -s https://mem.glazerain.icu/youri/api/health
```

`proxy_pass` 末尾的斜杠不能省：它负责把 `/youri/api/snapshot` 改写成 `/api/snapshot`，后端路由是按根路径写的。

更新代码时只需要重新 `install` 那一个文件，再 `systemctl restart youri-sync`。

## 日常运维

```bash
CFG=/etc/youri-sync/config.json
sudo python3 /opt/youri-sync/youri_sync.py --config $CFG users        # 看账号和版本
sudo python3 /opt/youri-sync/youri_sync.py --config $CFG passwd youri # 重设密码（不给 --password 就随机生成）
sudo python3 /opt/youri-sync/youri_sync.py --config $CFG deluser youri --keep-data
sudo chown root:youri $CFG && sudo chmod 640 $CFG                     # 每次改完配置补一下
sudo systemctl restart youri-sync   # 账号增删改之后要重启，配置只在启动时读一次
journalctl -u youri-sync -f
```

- 数据全在 `/var/lib/youri-sync`，按账号名哈希分目录；备份这个目录就等于备份所有云端快照。
- `snapshot.json` 是当前快照，`versions/youri-backup-YYYYMMDD.json` 是当天归档，最多 7 份，`meta.json` 记 `revision`。
- 登录连续失败 20 次会限速 10 分钟，来源 IP 取自 `X-Forwarded-For`（反代已经带上了真实 IP）。

## 接口

登录后所有请求带 `Authorization: Bearer <token>`；令牌 30 天有效，客户端会用保存的密码自动续期。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 服务状态，不需要登录 |
| POST | `/api/login` | `{user, password}` → `{token, expiresAt}` |
| GET | `/api/account` | 当前账号的 `revision` / `savedAt` / `counts` / `bytes` |
| GET | `/api/snapshot` | 读取快照；没有备份返回 404 |
| PUT | `/api/snapshot` | 覆盖写入；带 `X-Youri-Base: <revision>` 时做乐观锁，不一致返回 409 + 远端信息 |
| GET | `/api/versions` | 历史版本列表（最近 7 份） |
| GET | `/api/versions/<file>` | 读取某个历史版本 |

以上都是相对服务根路径的；通过域名访问时前面多一段 `/youri`，即 `https://mem.glazerain.icu/youri/api/health`。`GET /` 是一个状态页，用浏览器打开就能确认服务和账号数量。

## 安全边界

- 接口通过 nginx 暴露在公网 443，靠账号密码 + 令牌鉴权；服务本身只监听 `172.18.0.1`，不经反代无法从公网直接访问。
- 密码用 PBKDF2-HMAC-SHA256（21 万次）加盐保存，配置文件 `root:youri 640`，令牌是 HMAC-SHA256 签名，服务端不存明文密码。
- 快照上限 8 MB，只校验 `app === 'youri'` 和必需数组，内容由客户端负责校验。
- systemd 单元开了 `ProtectSystem=strict`、`ProtectHome`、`NoNewPrivileges`，可写目录只有 `/var/lib/youri-sync`。
- nginx 那边加了 HSTS 和 `nosniff`，和 memos 共用一个 443，所以证书续期跟着 memos 那套走。
- 因为对公网开放，密码别用短口令；`deluser` 删掉的账号会连数据目录一起删，`--keep-data` 可以只删账号。

## 迁移记录

原先部署在腾讯云那台（`ssh txy`）上，靠 Tailscale 的 `tailscale serve` 提供 tailnet 内 HTTPS——那台机器 80 被拦截、443 和高位端口安全组没放行，只能这么绕。后来换到这台上，手机端不用再挂着 Tailscale。

旧机器上的 `youri-sync.service` 已 `disable --now`，`tailscale serve` 已 `reset`，`/var/lib/youri-sync` 和 `/etc/youri-sync` 保留着，需要回退时重新启用即可（注意它的单元里 `--bind` 是 `127.0.0.1`，且要重新配 `tailscale serve`）。
