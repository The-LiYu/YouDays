# 服务端 · 云同步

「优日」的同步服务：一个单文件 Python 服务（只用标准库），给 App 的同步页提供账号登录、快照上传下载和历史版本，另外带一个网页后台，可以在电脑浏览器里看云端备份、管理账号。App 的另一条通道仍然是坚果云 WebDAV，两边互不影响。

## 为什么是现在这套

- 手机端是 Capacitor WebView，Android 默认不允许明文 HTTP，所以同步入口必须是 **HTTPS**。
- 现在跑在 Azure 那台机器上（`ssh az`）。它已经有自己的域名 `mem.glazerain.icu` 和一只 memos 用的 nginx 容器，443 上有有效证书。所以直接复用这条现成的入口，加一个 `location /youri/` 反代到宿主机上的同步服务，不用再申请域名、证书，也不用动云厂商的安全组。
- 服务绑定在 `172.18.0.1:8787`（docker0 网关地址）而不是 `127.0.0.1`：反代在容器里，容器访问宿主必须走这个地址。这也是这台机器上另一个服务（记账本 API）的既有做法。

```
手机 App ──HTTPS──> mem.glazerain.icu/youri/... (nginx 容器, 443)
浏览器后台 ──HTTPS──┘        │  proxy_pass 剥离 /youri 前缀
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

# 2. 放代码、网页后台与单元
sudo install -o root -g root -m 644 youri_sync.py /opt/youri-sync/youri_sync.py
sudo install -o root -g root -m 644 youri-sync.service /etc/systemd/system/youri-sync.service
sudo mkdir -p /opt/youri-sync/web
sudo install -o root -g root -m 644 web/index.html /opt/youri-sync/web/index.html

# 3. 初始化配置（生成 token_secret），建第一个管理员账号
sudo python3 /opt/youri-sync/youri_sync.py --config /etc/youri-sync/config.json init
sudo python3 /opt/youri-sync/youri_sync.py --config /etc/youri-sync/config.json adduser youri --admin

# 4. 配置目录交给服务账号，网页后台才能直接改账号
sudo chown -R youri:youri /etc/youri-sync
sudo chmod 750 /etc/youri-sync && sudo chmod 600 /etc/youri-sync/config.json

# 5. 常驻
sudo systemctl daemon-reload
sudo systemctl enable --now youri-sync.service
curl -s http://172.18.0.1:8787/api/health
```

`/etc/youri-sync` 归 `youri` 所有是必须的：网页后台增删账号时会在这个目录里写临时文件再 `rename` 覆盖 config，只有文件可写、目录不可写是不够的。

第 6 步是反代：编辑 memos 的 nginx 配置（宿主 `/opt/memos/nginx/nginx.conf`，容器内只读挂载），在 443 那个 server 块里加：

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

更新代码时重新 `install` 那两处文件（`youri_sync.py`、`web/index.html`），再 `systemctl restart youri-sync`。只改网页的话连重启都不用，刷新浏览器即可（页面每次请求都从磁盘读）。

## 网页后台

浏览器打开 `https://mem.glazerain.icu/youri/`，用 App 同步页那组账号密码登录。

- **我的备份**：左列是云端快照（版本号、最近备份时间、日子 / 生日 / 待办数量与字节数）和历史版本，右列是当前账号与同步服务状态。
  - 「下载当前备份」把快照存成 `youri-backup-YYYYMMDD.json`；右侧「同步服务」显示服务地址与版本，可一键「刷新数据」。
  - 「修改我的密码」自己改密码要填当前密码，改完当前登录失效。
- **历史版本**：服务端归档的最近 7 份当天快照，标题右侧显示份数，每份可以单独下载；时间显示为「今天 / 昨天 / M月D日 HH:MM」。
- **账号管理**（仅管理员可见，切换顶部标签进入）：列出所有账号的版本与最近备份，可以新建账号（密码留空自动生成，只显示一次）、改密码、设为 / 取消管理员、删除账号（要输入账号名确认，云端数据一起删）。
- 布局：宽屏左内容右侧栏（960px 以下侧栏两列并排，640px 以下全部单列），390 / 320 无横向滚动。
- 权限：普通账号只能看自己的备份、改自己的密码（要填当前密码）；管理员可以管理所有账号，但**不能删除自己**，也**不能把最后一个管理员降级**。
- 登录状态存在 `sessionStorage`，关掉标签页就没了；令牌仍然是 30 天有效的那个。

页面就是单个 `web/index.html`，样式和脚本都在里面，没有构建步骤。找不到这个文件时，`GET /` 会退回一个只显示服务状态的简易页。

账号增删改是**立即生效**的：服务进程直接改写配置并替换内存中的副本，不用重启（命令行改配置才需要重启，因为 CLI 改的是磁盘文件，进程读不到）。

## 日常运维

```bash
CFG=/etc/youri-sync/config.json
sudo -u youri python3 /opt/youri-sync/youri_sync.py --config $CFG users        # 看账号和角色
sudo -u youri python3 /opt/youri-sync/youri_sync.py --config $CFG adduser lin --admin
sudo -u youri python3 /opt/youri-sync/youri_sync.py --config $CFG passwd youri # 重设密码（不给 --password 就随机生成）
sudo -u youri python3 /opt/youri-sync/youri_sync.py --config $CFG deluser lin --keep-data
sudo systemctl restart youri-sync   # CLI 改完要重启，配置只在启动时读一次
journalctl -u youri-sync -f
```

用 `sudo -u youri` 而不是 `sudo`：配置目录和文件都属于 `youri`，这样写回去的属主才不会变成 root（否则服务读不到自己的配置）。

- 数据全在 `/var/lib/youri-sync`，按账号名哈希分目录；备份这个目录就等于备份所有云端快照。
- `snapshot.json` 是当前快照，`versions/youri-backup-YYYYMMDD.json` 是当天归档，最多 7 份，`meta.json` 记 `revision`。
- 登录连续失败 20 次会限速 10 分钟，来源 IP 取自 `X-Forwarded-For`（反代已经带上了真实 IP）。
- 老配置里一个管理员都没有时，服务启动会把最早创建的账号固化成管理员并写回配置，日志里会打印 `老配置没有管理员，已把 xxx 设为管理员`。

## 接口

登录后所有请求带 `Authorization: Bearer <token>`；令牌 30 天有效，客户端会用保存的密码自动续期。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 服务状态，不需要登录 |
| POST | `/api/login` | `{user, password}` → `{token, expiresAt}` |
| GET | `/api/account` | 当前账号的 `admin` / `revision` / `savedAt` / `counts` / `bytes` |
| GET | `/api/snapshot` | 读取快照；没有备份返回 404 |
| PUT | `/api/snapshot` | 覆盖写入；带 `X-Youri-Base: <revision>` 时做乐观锁，不一致返回 409 + 远端信息 |
| GET | `/api/versions` | 历史版本列表（最近 7 份） |
| GET | `/api/versions/<file>` | 读取某个历史版本 |
| GET | `/api/users` | 账号列表（管理员） |
| POST | `/api/users` | 新建账号 `{user, password?, admin?}`（管理员）；密码留空则返回一次生成的密码 |
| POST | `/api/users/<name>/password` | 改密码 `{password, currentPassword?}`；改自己必须带当前密码，管理员改别人不用 |
| POST | `/api/users/<name>/role` | 设 / 取消管理员 `{admin}`；不能取消最后一个管理员 |
| POST | `/api/users/<name>/delete` | 删除账号 `{keepData?}`；不能删自己 |

以上都是相对服务根路径的；通过域名访问时前面多一段 `/youri`，即 `https://mem.glazerain.icu/youri/api/health`。`GET /` 是网页后台（找不到页面文件时退回状态页）。

## 安全边界

- 接口和后台都通过 nginx 暴露在公网 443，靠账号密码 + 令牌鉴权；服务本身只监听 `172.18.0.1`，不经反代无法从公网直接访问。
- 密码用 PBKDF2-HMAC-SHA256（21 万次）加盐保存；配置目录 `youri:youri 750`、配置文件 `600`，只有服务账号和 root 能读。服务进程能写配置，是为了让网页后台能直接改账号。
- 令牌是 HMAC-SHA256 签名，服务端不存明文密码；改密码不会让旧令牌立刻失效，令牌有效期仍按 30 天算。
- 快照上限 8 MB，只校验 `app === 'youri'` 和必需数组，内容由客户端负责校验。
- systemd 单元开了 `ProtectSystem=strict`、`ProtectHome`、`NoNewPrivileges`，可写目录只有 `/var/lib/youri-sync` 和 `/etc/youri-sync`。
- 网页后台的写操作都会进 `journalctl -u youri-sync`：谁在什么时候建了哪个账号、改了谁的密码、删了谁，都有记录。
- nginx 那边加了 HSTS 和 `nosniff`，和 memos 共用一个 443，证书续期跟着 memos 那套走。
- 因为对公网开放，密码别用短口令；后台建号要求至少 8 位。

## 迁移记录

原先部署在腾讯云那台（`ssh txy`）上，靠 Tailscale 的 `tailscale serve` 提供 tailnet 内 HTTPS——那台机器 80 被拦截、443 和高位端口安全组没放行，只能这么绕。后来换到这台上，手机端不用再挂着 Tailscale。

旧机器上的 `youri-sync.service` 已 `disable --now`，`tailscale serve` 已 `reset`，`/var/lib/youri-sync` 和 `/etc/youri-sync` 保留着，需要回退时重新启用即可（注意它的单元里 `--bind` 是 `127.0.0.1`，且要重新配 `tailscale serve`）。
