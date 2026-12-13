#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""优日 · 云同步服务

单文件、只用标准库，提供一个账号体系 + 快照存取 + 历史版本的 HTTP 接口，
给「优日」App 的同步页使用（另一条通道仍然是坚果云 WebDAV）。

    python3 youri_sync.py init                 # 生成配置与令牌密钥
    python3 youri_sync.py adduser <用户名>      # 新增账号（不给密码就随机生成）
    python3 youri_sync.py passwd <用户名>       # 重设密码
    python3 youri_sync.py deluser <用户名>      # 删除账号与它的数据
    python3 youri_sync.py users                # 列出账号
    python3 youri_sync.py serve                # 启动服务（默认 127.0.0.1:8787）

接口：
    GET  /api/health                 服务状态，不需要登录
    POST /api/login                  {"user","password"} → {"token","expiresAt"}
    GET  /api/account                当前账号的快照信息（版本号、保存时间、条目数）
    GET  /api/snapshot               读取快照，没有备份时返回 404
    PUT  /api/snapshot               覆盖写入快照，可带 X-Youri-Base 做版本冲突检测
    GET  /api/versions               历史版本列表（最近 7 份）
    GET  /api/versions/<文件名>       读取某个历史版本

登录之后所有接口用 `Authorization: Bearer <token>`。
服务只监听回环地址，对外由反向代理（tailscale serve / nginx）提供 HTTPS。
"""

import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import threading
import time
from collections import deque
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SERVER_NAME = 'youri-sync'
SERVER_VERSION = '1.1.0'
APP_ID = 'youri'
SNAPSHOT_VERSION = 2
MAX_BODY = 8 * 1024 * 1024          # 单份快照上限 8 MB
VERSION_KEEP = 7                    # 历史版本保留份数
VERSION_RE = re.compile(r'^youri-backup-\d{8}\.json$')
USERS_RE = re.compile(r'^[A-Za-z0-9_.@-]{1,32}$')
DEFAULT_CONFIG = '/etc/youri-sync/config.json'
DEFAULT_BIND = '127.0.0.1'
DEFAULT_PORT = 8787
WEB_DIR = os.environ.get('YOURI_WEB_DIR') or os.path.join(os.path.dirname(os.path.abspath(__file__)), 'web')
MIN_PASSWORD = 8                    # 网页后台建号时的最短密码


# ---------------------------- 小工具 ----------------------------

def now_iso():
    """服务端统一用 UTC ISO8601，客户端 Date.parse 直接能读。"""
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace('+00:00', 'Z')


def day_stamp(dt=None):
    dt = dt or datetime.now()
    return f'{dt.year:04d}{dt.month:02d}{dt.day:02d}'


def atomic_write(path, text):
    """先写临时文件再 replace，避免读到半截快照。"""
    tmp = f'{path}.{os.getpid()}.{threading.get_ident()}.tmp'
    with open(tmp, 'w', encoding='utf-8') as fp:
        fp.write(text)
        fp.flush()
        os.fsync(fp.fileno())
    os.replace(tmp, path)


def hash_password(password, salt=None, iterations=210000):
    salt_bytes = bytes.fromhex(salt) if salt else secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), salt_bytes, iterations)
    return {'salt': salt_bytes.hex(), 'hash': digest.hex(), 'iterations': iterations}


def verify_password(password, record):
    if not isinstance(record, dict):
        return False
    try:
        salt = record.get('salt') or ''
        expect = record.get('hash') or ''
        iterations = int(record.get('iterations') or 210000)
    except (TypeError, ValueError):
        return False
    if not salt or not expect:
        return False
    digest = hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), bytes.fromhex(salt), iterations)
    return hmac.compare_digest(digest.hex(), expect)


def random_password(groups=4, size=4):
    """去掉容易看错的 0/O/1/l/I。"""
    alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
    return '-'.join(''.join(secrets.choice(alphabet) for _ in range(size)) for _ in range(groups))


# ---------------------------- 配置 ----------------------------

def load_config(path):
    with open(path, encoding='utf-8') as fp:
        cfg = json.load(fp)
    if not isinstance(cfg, dict):
        raise ValueError('配置文件格式不对')
    cfg.setdefault('data_dir', '/var/lib/youri-sync')
    cfg.setdefault('token_days', 30)
    cfg.setdefault('accounts', {})
    if not cfg.get('token_secret'):
        raise ValueError('缺少 token_secret，请先运行 init')
    return cfg


def save_config(path, cfg):
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    atomic_write(path, json.dumps(cfg, ensure_ascii=False, indent=2))
    os.chmod(path, 0o600)


def is_admin(cfg, user):
    accounts = cfg.get('accounts') or {}
    record = accounts.get(user) or {}
    if record.get('admin'):
        return True
    if any(item.get('admin') for item in accounts.values()):
        return False
    # 老配置里没有管理员标记：把最早创建的账号当作管理员，免得升级后没人能管
    return user in admin_names(cfg)


def admin_names(cfg):
    accounts = cfg.get('accounts') or {}
    names = [name for name, record in accounts.items() if record.get('admin')]
    if names or not accounts:
        return names
    oldest = min(accounts.items(), key=lambda kv: str((kv[1] or {}).get('createdAt') or ''))
    return [oldest[0]]


def ensure_default_admin(cfg, path):
    """老配置里一个管理员都没有：把最早的账号固化成管理员并写回。
    只读文件系统写不进去时保留 is_admin 的兜底，功能不受影响，只是网页上改不了角色。"""
    accounts = cfg.get('accounts') or {}
    if not accounts or any((record or {}).get('admin') for record in accounts.values()):
        return None
    oldest = admin_names(cfg)[0]
    accounts[oldest]['admin'] = True
    try:
        save_config(path, cfg)
    except OSError:
        pass
    return oldest


# ---------------------------- 令牌 ----------------------------

def b64e(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b'=').decode('ascii')


def b64d(text):
    pad = '=' * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + pad)


def issue_token(cfg, user):
    payload = {'u': user, 'exp': int(time.time()) + int(cfg.get('token_days', 30)) * 86400}
    body = b64e(json.dumps(payload, separators=(',', ':')).encode('utf-8'))
    sig = b64e(hmac.new(cfg['token_secret'].encode('utf-8'), body.encode('ascii'), hashlib.sha256).digest())
    return f'v1.{body}.{sig}'


def read_token(cfg, token):
    """校验签名与有效期，返回用户名；不合法返回 None。"""
    if not isinstance(token, str) or not token.startswith('v1.'):
        return None
    parts = token.split('.')
    if len(parts) != 3:
        return None
    _, body, sig = parts
    expect = b64e(hmac.new(cfg['token_secret'].encode('utf-8'), body.encode('ascii'), hashlib.sha256).digest())
    if not hmac.compare_digest(sig, expect):
        return None
    try:
        payload = json.loads(b64d(body).decode('utf-8'))
    except (ValueError, json.JSONDecodeError):
        return None
    user = payload.get('u')
    if not isinstance(user, str) or int(payload.get('exp') or 0) < time.time():
        return None
    return user


# ---------------------------- 存储 ----------------------------

class Store:
    """每个账号一个目录：snapshot.json + meta.json + versions/。"""

    def __init__(self, root):
        self.root = root
        self._locks = {}
        self._guard = threading.Lock()
        os.makedirs(root, exist_ok=True)
        try:
            os.chmod(root, 0o750)
        except OSError:
            pass

    def lock(self, user):
        with self._guard:
            if user not in self._locks:
                self._locks[user] = threading.RLock()
            return self._locks[user]

    def paths(self, user):
        key = hashlib.sha256(user.encode('utf-8')).hexdigest()[:16]
        base = os.path.join(self.root, key)
        return base, os.path.join(base, 'snapshot.json'), os.path.join(base, 'meta.json'), os.path.join(base, 'versions')

    def meta(self, user):
        _, _, meta_path, _ = self.paths(user)
        try:
            with open(meta_path, encoding='utf-8') as fp:
                data = json.load(fp)
            if isinstance(data, dict):
                return data
        except (OSError, ValueError):
            pass
        return {'revision': 0, 'savedAt': '', 'counts': {}, 'bytes': 0}

    def snapshot_text(self, user):
        _, snap_path, _, _ = self.paths(user)
        try:
            with open(snap_path, encoding='utf-8') as fp:
                return fp.read()
        except FileNotFoundError:
            return None

    def put(self, user, payload, base=None):
        """写入快照。base 不为 None 时按版本号做乐观锁，返回 (ok, meta)。"""
        with self.lock(user):
            dirpath, snap_path, meta_path, versions_dir = self.paths(user)
            os.makedirs(versions_dir, exist_ok=True)
            meta = self.meta(user)
            current = int(meta.get('revision') or 0)
            if base is not None and str(base).strip() != '':
                try:
                    if int(base) != current:
                        return False, meta
                except ValueError:
                    return False, meta
            revision = current + 1
            saved_at = now_iso()
            counts = {
                'events': len(payload.get('events') or []),
                'birthdays': len(payload.get('birthdays') or []),
                'todos': len(payload.get('todos') or [])
            }
            snapshot = {
                'app': APP_ID,
                'version': SNAPSHOT_VERSION,
                'savedAt': saved_at,
                'revision': revision,
                'updatedAt': int(payload.get('updatedAt') or 0),
                'counts': counts,
                'events': payload.get('events') or [],
                'cats': payload.get('cats') or [],
                'birthdays': payload.get('birthdays') or [],
                'todos': payload.get('todos') or []
            }
            text = json.dumps(snapshot, ensure_ascii=False, separators=(',', ':'))
            atomic_write(snap_path, text)
            stamp = day_stamp()
            atomic_write(os.path.join(versions_dir, f'youri-backup-{stamp}.json'), text)
            self.prune(versions_dir)
            next_meta = {
                'revision': revision,
                'savedAt': saved_at,
                'counts': counts,
                'bytes': len(text.encode('utf-8')),
                'version': stamp
            }
            atomic_write(meta_path, json.dumps(next_meta, ensure_ascii=False, indent=2))
            return True, next_meta

    def prune(self, versions_dir):
        try:
            names = sorted((n for n in os.listdir(versions_dir) if VERSION_RE.match(n)), reverse=True)
        except OSError:
            return
        for name in names[VERSION_KEEP:]:
            try:
                os.remove(os.path.join(versions_dir, name))
            except OSError:
                pass

    def versions(self, user):
        _, _, _, versions_dir = self.paths(user)
        out = []
        try:
            names = sorted((n for n in os.listdir(versions_dir) if VERSION_RE.match(n)), reverse=True)
        except OSError:
            return out
        for name in names[:VERSION_KEEP]:
            item = {'file': name, 'savedAt': '', 'counts': {'events': 0, 'birthdays': 0, 'todos': 0}}
            try:
                with open(os.path.join(versions_dir, name), encoding='utf-8') as fp:
                    data = json.load(fp)
                item['savedAt'] = str(data.get('savedAt') or '')
                counts = data.get('counts') or {}
                item['counts'] = {
                    'events': int(counts.get('events') or len(data.get('events') or [])),
                    'birthdays': int(counts.get('birthdays') or len(data.get('birthdays') or [])),
                    'todos': int(counts.get('todos') or len(data.get('todos') or []))
                }
            except (OSError, ValueError):
                continue
            out.append(item)
        return out

    def version_text(self, user, name):
        if not VERSION_RE.match(name or ''):
            return None
        _, _, _, versions_dir = self.paths(user)
        try:
            with open(os.path.join(versions_dir, name), encoding='utf-8') as fp:
                return fp.read()
        except OSError:
            return None

    def drop_account(self, user):
        import shutil
        dirpath, _, _, _ = self.paths(user)
        shutil.rmtree(dirpath, ignore_errors=True)


# ---------------------------- 登录限速 ----------------------------

class Throttle:
    """同一个来源 10 分钟内最多 20 次失败，超过先拒绝一会儿。"""

    def __init__(self, limit=20, window=600):
        self.limit = limit
        self.window = window
        self.hits = {}
        self.guard = threading.Lock()

    def blocked(self, key):
        now = time.time()
        with self.guard:
            queue = self.hits.get(key)
            if not queue:
                return False
            while queue and now - queue[0] > self.window:
                queue.popleft()
            return len(queue) >= self.limit

    def fail(self, key):
        with self.guard:
            self.hits.setdefault(key, deque()).append(time.time())

    def reset(self, key):
        with self.guard:
            self.hits.pop(key, None)


# ---------------------------- HTTP ----------------------------

def valid_snapshot(data):
    if not isinstance(data, dict):
        return '快照不是一个 JSON 对象'
    if data.get('app') != APP_ID:
        return '这不是「优日」的备份'
    for key in ('events', 'cats'):
        if not isinstance(data.get(key), list):
            return f'快照缺少 {key}'
    for key in ('birthdays', 'todos'):
        if data.get(key) is not None and not isinstance(data.get(key), list):
            return f'快照的 {key} 不是数组'
    return ''


class Handler(BaseHTTPRequestHandler):
    server_version = f'{SERVER_NAME}/{SERVER_VERSION}'
    sys_version = ''
    protocol_version = 'HTTP/1.1'

    # --- 基础设施 ---

    def log_message(self, fmt, *args):
        sys.stdout.write('[%s] %s %s\n' % (time.strftime('%Y-%m-%d %H:%M:%S'), self.client_ip(), fmt % args))
        sys.stdout.flush()

    def client_ip(self):
        forwarded = self.headers.get('X-Forwarded-For') or ''
        if forwarded:
            return forwarded.split(',')[0].strip()
        return self.client_address[0] if self.client_address else '-'

    def cors(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, PUT, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Youri-Base, X-Youri-Token')
        self.send_header('Access-Control-Expose-Headers', 'X-Youri-Revision, X-Youri-SavedAt')
        self.send_header('Access-Control-Max-Age', '86400')

    def send_json(self, status, payload, extra=None):
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.cors()
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def send_text(self, status, text, content_type='application/json; charset=utf-8', extra=None):
        body = text.encode('utf-8')
        self.send_response(status)
        self.cors()
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def read_json(self):
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            return None, '请求长度不合法'
        if length <= 0:
            return None, '请求体是空的'
        if length > MAX_BODY:
            return None, '快照太大（超过 8 MB）'
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode('utf-8')), ''
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None, '请求体不是合法的 JSON'

    def auth_user(self):
        header = self.headers.get('Authorization') or ''
        token = header[7:].strip() if header.lower().startswith('bearer ') else (self.headers.get('X-Youri-Token') or '').strip()
        if not token:
            self.send_json(401, {'error': 'auth', 'message': '请先登录'})
            return None
        user = read_token(self.server.config, token)
        if not user or user not in self.server.config['accounts']:
            self.send_json(401, {'error': 'auth', 'message': '登录已过期，请重新连接'})
            return None
        return user

    # --- 路由 ---

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        self.route('GET')

    def do_HEAD(self):
        self.route('GET')

    def do_PUT(self):
        self.route('PUT')

    def do_POST(self):
        self.route('POST')

    def route(self, method):
        path = (self.path or '/').split('?')[0]
        if len(path) > 1 and path.endswith('/'):
            path = path.rstrip('/')
        try:
            if path in ('/', '/index.html'):
                return self.page_index()
            if path == '/api/health':
                return self.api_health()
            if path == '/api/login' and method == 'POST':
                return self.api_login()
            if path == '/api/account' and method == 'GET':
                return self.api_account()
            if path == '/api/snapshot':
                if method == 'GET':
                    return self.api_snapshot_get()
                if method == 'PUT':
                    return self.api_snapshot_put()
                return self.send_json(405, {'error': 'method', 'message': '只支持 GET / PUT'})
            if path == '/api/versions' and method == 'GET':
                return self.api_versions()
            if path.startswith('/api/versions/') and method == 'GET':
                return self.api_version_get(path[len('/api/versions/'):])
            if path == '/api/users':
                if method == 'GET':
                    return self.api_users_list()
                if method == 'POST':
                    return self.api_user_create()
                return self.send_json(405, {'error': 'method', 'message': '只支持 GET / POST'})
            if path.startswith('/api/users/'):
                rest = path[len('/api/users/'):]
                name, _, action = rest.partition('/')
                if method != 'POST':
                    return self.send_json(405, {'error': 'method', 'message': '只支持 POST'})
                if action == 'password':
                    return self.api_user_password(name)
                if action == 'role':
                    return self.api_user_role(name)
                if action == 'delete':
                    return self.api_user_delete(name)
                return self.send_json(404, {'error': 'not_found', 'message': '没有这个操作'})
            return self.send_json(404, {'error': 'not_found', 'message': '没有这个接口'})
        except BrokenPipeError:
            pass
        except Exception as exc:  # 兜底：单个请求出错不要拖垮服务
            self.log_message('处理 %s %s 出错：%r', method, path, exc)
            try:
                self.send_json(500, {'error': 'server', 'message': '服务器内部错误'})
            except Exception:
                pass

    # --- 页面 ---

    def page_index(self):
        """优先返回 web/index.html 这个管理页；文件不在就退回极简状态页。"""
        page = os.path.join(WEB_DIR, 'index.html')
        try:
            with open(page, encoding='utf-8') as fp:
                html = fp.read()
            self.send_text(200, html, 'text/html; charset=utf-8')
            return
        except OSError:
            pass
        accounts = len(self.server.config['accounts'])
        html = f'''<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>优日 · 云同步</title>
<style>
body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#f6f2eb;color:#231e18;font:15px/1.7 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}}
main{{width:min(420px,86vw);padding:28px 26px;border:1px solid #ece4d8;border-radius:18px;background:#fffdf9}}
h1{{margin:0 0 4px;font-size:18px;letter-spacing:.06em}}
p{{margin:6px 0;font-size:13px;color:#5d5449}}
code{{font-size:12px;color:#8a6f4e}}
</style></head>
<body><main>
<h1>优日 · 云同步</h1>
<p>服务运行中 · 版本 {SERVER_VERSION}</p>
<p>账号 {accounts} 个 · 服务器时间 {now_iso()}</p>
<p>在「优日」App 的同步页选择「自建服务器」，填这个地址、账号和密码即可。</p>
<p><code>/api/health</code> 可以自查服务状态。</p>
<p>把管理页放到 <code>{WEB_DIR}/index.html</code> 后刷新这里就能登录管理。</p>
</main></body></html>'''
        self.send_text(200, html, 'text/html; charset=utf-8')

    # --- 接口 ---

    def api_health(self):
        self.send_json(200, {
            'ok': True,
            'app': f'{SERVER_NAME}',
            'version': SERVER_VERSION,
            'time': now_iso(),
            'accounts': len(self.server.config['accounts'])
        })

    def api_login(self):
        data, problem = self.read_json()
        if problem:
            return self.send_json(400, {'error': 'bad_request', 'message': problem})
        ip = self.client_ip()
        if self.server.throttle.blocked(ip):
            return self.send_json(429, {'error': 'throttle', 'message': '尝试次数太多，请过几分钟再试'})
        user = str(data.get('user') or '').strip()
        password = str(data.get('password') or '')
        record = (self.server.config['accounts'].get(user) or {}).get('password')
        if not record or not verify_password(password, record):
            self.server.throttle.fail(ip)
            return self.send_json(401, {'error': 'auth', 'message': '账号或密码不正确'})
        self.server.throttle.reset(ip)
        token = issue_token(self.server.config, user)
        self.send_json(200, {
            'ok': True,
            'user': user,
            'token': token,
            'expiresAt': int(time.time()) + int(self.server.config.get('token_days', 30)) * 86400
        })

    def api_account(self):
        user = self.auth_user()
        if not user:
            return
        meta = self.server.store.meta(user)
        record = self.server.config['accounts'].get(user) or {}
        self.send_json(200, {
            'ok': True,
            'user': user,
            'admin': is_admin(self.server.config, user),
            'createdAt': str(record.get('createdAt') or ''),
            'revision': int(meta.get('revision') or 0),
            'savedAt': str(meta.get('savedAt') or ''),
            'counts': meta.get('counts') or {},
            'bytes': int(meta.get('bytes') or 0)
        })

    def api_snapshot_get(self):
        user = self.auth_user()
        if not user:
            return
        text = self.server.store.snapshot_text(user)
        if text is None:
            return self.send_json(404, {'error': 'empty', 'message': '云端还没有备份，请先上传一次'})
        meta = self.server.store.meta(user)
        self.send_text(200, text, extra={
            'X-Youri-Revision': str(int(meta.get('revision') or 0)),
            'X-Youri-SavedAt': str(meta.get('savedAt') or '')
        })

    def api_snapshot_put(self):
        user = self.auth_user()
        if not user:
            return
        data, problem = self.read_json()
        if problem:
            return self.send_json(400, {'error': 'bad_request', 'message': problem})
        problem = valid_snapshot(data)
        if problem:
            return self.send_json(400, {'error': 'bad_snapshot', 'message': problem})
        base = self.headers.get('X-Youri-Base')
        ok, meta = self.server.store.put(user, data, base)
        if not ok:
            return self.send_json(409, {
                'error': 'conflict',
                'message': '云端有更新的备份',
                'remote': {
                    'revision': int(meta.get('revision') or 0),
                    'savedAt': str(meta.get('savedAt') or ''),
                    'counts': meta.get('counts') or {}
                }
            })
        self.send_json(200, {
            'ok': True,
            'revision': int(meta.get('revision') or 0),
            'savedAt': str(meta.get('savedAt') or ''),
            'counts': meta.get('counts') or {},
            'bytes': int(meta.get('bytes') or 0)
        })

    def api_versions(self):
        user = self.auth_user()
        if not user:
            return
        self.send_json(200, {'ok': True, 'items': self.server.store.versions(user)})

    def api_version_get(self, name):
        user = self.auth_user()
        if not user:
            return
        text = self.server.store.version_text(user, name)
        if text is None:
            return self.send_json(404, {'error': 'not_found', 'message': '没有这份历史版本'})
        self.send_text(200, text)

    # --- 账号管理（管理员） ---

    def require_admin(self):
        user = self.auth_user()
        if not user:
            return None
        if not is_admin(self.server.config, user):
            self.send_json(403, {'error': 'forbidden', 'message': '只有管理员能管理账号'})
            return None
        return user

    def commit_config(self, new_cfg):
        """落盘成功后才替换内存里的配置，避免写失败时状态和文件对不上。"""
        server = self.server
        with server.config_lock:
            save_config(server.config_path, new_cfg)
            server.config = new_cfg
        server.store.root = new_cfg['data_dir']

    def account_card(self, name):
        record = self.server.config['accounts'].get(name) or {}
        meta = self.server.store.meta(name)
        return {
            'user': name,
            'admin': is_admin(self.server.config, name),
            'createdAt': str(record.get('createdAt') or ''),
            'revision': int(meta.get('revision') or 0),
            'savedAt': str(meta.get('savedAt') or ''),
            'counts': meta.get('counts') or {},
            'bytes': int(meta.get('bytes') or 0)
        }

    def api_users_list(self):
        if not self.require_admin():
            return
        names = sorted(self.server.config['accounts'].keys())
        self.send_json(200, {'ok': True, 'items': [self.account_card(name) for name in names]})

    def api_user_create(self):
        operator = self.require_admin()
        if not operator:
            return
        data, problem = self.read_json()
        if problem:
            return self.send_json(400, {'error': 'bad_request', 'message': problem})
        user = str(data.get('user') or '').strip()
        if not USERS_RE.match(user):
            return self.send_json(400, {'error': 'bad_user', 'message': '账号只能用字母、数字和 _ . @ -，长度 1–32'})
        password = str(data.get('password') or '')
        if password and len(password) < MIN_PASSWORD:
            return self.send_json(400, {'error': 'weak_password', 'message': f'密码至少 {MIN_PASSWORD} 位'})
        generated = not password
        if generated:
            password = random_password()
        new_cfg = json.loads(json.dumps(self.server.config))
        if user in new_cfg['accounts']:
            return self.send_json(409, {'error': 'exists', 'message': f'账号 {user} 已经存在'})
        new_cfg['accounts'][user] = {
            'password': hash_password(password),
            'createdAt': now_iso(),
            'admin': bool(data.get('admin'))
        }
        try:
            self.commit_config(new_cfg)
        except OSError as exc:
            self.log_message('写配置失败：%r', exc)
            return self.send_json(500, {'error': 'config', 'message': '服务没有写配置文件的权限，账号没有创建'})
        self.log_message('%s 新建账号 %s（管理员：%s）', operator, user, '是' if data.get('admin') else '否')
        self.send_json(200, {
            'ok': True,
            'user': self.account_card(user),
            'password': password if generated else '',
            'generated': generated
        })

    def api_user_password(self, name):
        me = self.auth_user()
        if not me:
            return
        target = (name or '').strip()
        admin = is_admin(self.server.config, me)
        if target != me and not admin:
            return self.send_json(403, {'error': 'forbidden', 'message': '只能改自己的密码'})
        if target not in self.server.config['accounts']:
            return self.send_json(404, {'error': 'not_found', 'message': f'没有账号 {target}'})
        data, problem = self.read_json()
        if problem:
            return self.send_json(400, {'error': 'bad_request', 'message': problem})
        if not admin:
            current = str(data.get('currentPassword') or '')
            record = self.server.config['accounts'][target].get('password')
            if not verify_password(current, record):
                return self.send_json(403, {'error': 'bad_password', 'message': '当前密码不正确'})
        password = str(data.get('password') or '')
        if password and len(password) < MIN_PASSWORD:
            return self.send_json(400, {'error': 'weak_password', 'message': f'密码至少 {MIN_PASSWORD} 位'})
        generated = not password
        if generated:
            password = random_password()
        new_cfg = json.loads(json.dumps(self.server.config))
        new_cfg['accounts'][target]['password'] = hash_password(password)
        try:
            self.commit_config(new_cfg)
        except OSError as exc:
            self.log_message('写配置失败：%r', exc)
            return self.send_json(500, {'error': 'config', 'message': '服务没有写配置文件的权限，密码没有修改'})
        self.log_message('%s 重设了 %s 的密码', me, target)
        self.send_json(200, {'ok': True, 'user': target, 'password': password if generated else '', 'generated': generated})

    def api_user_role(self, name):
        operator = self.require_admin()
        if not operator:
            return
        target = (name or '').strip()
        if target not in self.server.config['accounts']:
            return self.send_json(404, {'error': 'not_found', 'message': f'没有账号 {target}'})
        data, problem = self.read_json()
        if problem:
            return self.send_json(400, {'error': 'bad_request', 'message': problem})
        make_admin = bool(data.get('admin'))
        if not make_admin and len(admin_names(self.server.config)) <= 1:
            return self.send_json(400, {'error': 'last_admin', 'message': '至少要留一个管理员'})
        new_cfg = json.loads(json.dumps(self.server.config))
        new_cfg['accounts'][target]['admin'] = make_admin
        try:
            self.commit_config(new_cfg)
        except OSError as exc:
            self.log_message('写配置失败：%r', exc)
            return self.send_json(500, {'error': 'config', 'message': '服务没有写配置文件的权限，角色没有修改'})
        self.log_message('%s 把 %s 设为%s管理员', operator, target, '' if make_admin else '非')
        self.send_json(200, {'ok': True, 'user': self.account_card(target)})

    def api_user_delete(self, name):
        operator = self.require_admin()
        if not operator:
            return
        target = (name or '').strip()
        if target == operator:
            return self.send_json(400, {'error': 'self', 'message': '不能删除自己正在用的账号'})
        if target not in self.server.config['accounts']:
            return self.send_json(404, {'error': 'not_found', 'message': f'没有账号 {target}'})
        data, _ = self.read_json()
        keep_data = bool((data or {}).get('keepData'))
        new_cfg = json.loads(json.dumps(self.server.config))
        del new_cfg['accounts'][target]
        try:
            self.commit_config(new_cfg)
        except OSError as exc:
            self.log_message('写配置失败：%r', exc)
            return self.send_json(500, {'error': 'config', 'message': '服务没有写配置文件的权限，账号没有删除'})
        if not keep_data:
            self.server.store.drop_account(target)
        self.log_message('%s 删除了账号 %s（保留数据：%s）', operator, target, '是' if keep_data else '否')
        self.send_json(200, {'ok': True, 'user': target, 'dataKept': keep_data})


class YouriServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, config, store, config_path=DEFAULT_CONFIG):
        super().__init__(address, Handler)
        self.config = config
        self.store = store
        self.config_path = config_path
        self.config_lock = threading.Lock()
        self.throttle = Throttle()


# ---------------------------- 命令 ----------------------------

def cmd_init(args):
    path = args.config
    if os.path.exists(path):
        print(f'配置已存在：{path}')
        return 0
    cfg = {
        'data_dir': args.data_dir,
        'token_secret': secrets.token_hex(32),
        'token_days': 30,
        'accounts': {}
    }
    os.makedirs(args.data_dir, exist_ok=True)
    try:
        os.chmod(args.data_dir, 0o750)
    except OSError:
        pass
    save_config(path, cfg)
    print(f'已生成配置：{path}')
    print(f'数据目录：{args.data_dir}')
    print('接下来用 adduser 建一个账号。')
    return 0


def cmd_adduser(args):
    cfg = load_config(args.config)
    user = args.user.strip()
    if not USERS_RE.match(user):
        print('用户名只能用字母、数字和 _ . @ -，长度 1–32')
        return 2
    if user in cfg['accounts']:
        print(f'账号已存在：{user}')
        return 2
    password = args.password or random_password()
    cfg['accounts'][user] = {
        'password': hash_password(password),
        'createdAt': now_iso(),
        'admin': bool(getattr(args, 'admin', False))
    }
    save_config(args.config, cfg)
    print(f'已创建账号：{user}')
    if not args.password:
        print(f'密码：{password}')
        print('（只显示这一次，忘记了用 passwd 重设）')
    return 0


def cmd_passwd(args):
    cfg = load_config(args.config)
    user = args.user.strip()
    if user not in cfg['accounts']:
        print(f'没有这个账号：{user}')
        return 2
    password = args.password or random_password()
    cfg['accounts'][user]['password'] = hash_password(password)
    save_config(args.config, cfg)
    print(f'已重设 {user} 的密码')
    if not args.password:
        print(f'新密码：{password}')
    return 0


def cmd_deluser(args):
    cfg = load_config(args.config)
    user = args.user.strip()
    if user not in cfg['accounts']:
        print(f'没有这个账号：{user}')
        return 2
    del cfg['accounts'][user]
    save_config(args.config, cfg)
    if not args.keep_data:
        Store(cfg['data_dir']).drop_account(user)
    print(f'已删除账号：{user}')
    return 0


def cmd_users(args):
    cfg = load_config(args.config)
    if not cfg['accounts']:
        print('还没有账号')
        return 0
    store = Store(cfg['data_dir'])
    admins = set(admin_names(cfg))
    for name, record in cfg['accounts'].items():
        meta = store.meta(name)
        saved = meta.get('savedAt') or '还没有备份'
        role = ' [管理员]' if name in admins else ''
        print(f'{name}{role}\t版本 {meta.get("revision") or 0}\t{saved}\t创建于 {record.get("createdAt", "-")}')
    return 0


def cmd_serve(args):
    cfg = load_config(args.config)
    if not cfg.get('accounts'):
        print('还没有账号，先运行 adduser')
        return 2
    store = Store(cfg['data_dir'])
    promoted = ensure_default_admin(cfg, args.config)
    if promoted:
        print(f'老配置没有管理员，已把 {promoted} 设为管理员')
    httpd = YouriServer((args.bind, args.port), cfg, store, config_path=args.config)
    print(f'{SERVER_NAME} {SERVER_VERSION} 监听 http://{args.bind}:{args.port}，账号 {len(cfg["accounts"])} 个')
    print(f'管理页：{os.path.join(WEB_DIR, "index.html")}')
    sys.stdout.flush()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print('收到中断，正在退出')
    finally:
        httpd.server_close()
    return 0


def build_parser():
    parser = argparse.ArgumentParser(description='优日云同步服务')
    parser.add_argument('--config', default=DEFAULT_CONFIG, help=f'配置文件路径，默认 {DEFAULT_CONFIG}')
    sub = parser.add_subparsers(dest='command')

    p_init = sub.add_parser('init', help='生成配置文件')
    p_init.add_argument('--data-dir', default=os.environ.get('YOURI_DATA_DIR', '/var/lib/youri-sync'))
    p_init.set_defaults(func=cmd_init)

    p_add = sub.add_parser('adduser', help='新增账号')
    p_add.add_argument('user')
    p_add.add_argument('--password', default='', help='不填就随机生成')
    p_add.add_argument('--admin', action='store_true', help='设为管理员，可以登录网页后台管理账号')
    p_add.set_defaults(func=cmd_adduser)

    p_pwd = sub.add_parser('passwd', help='重设密码')
    p_pwd.add_argument('user')
    p_pwd.add_argument('--password', default='')
    p_pwd.set_defaults(func=cmd_passwd)

    p_del = sub.add_parser('deluser', help='删除账号')
    p_del.add_argument('user')
    p_del.add_argument('--keep-data', action='store_true', help='保留云端快照')
    p_del.set_defaults(func=cmd_deluser)

    p_list = sub.add_parser('users', help='列出账号')
    p_list.set_defaults(func=cmd_users)

    p_serve = sub.add_parser('serve', help='启动服务')
    p_serve.add_argument('--bind', default=DEFAULT_BIND)
    p_serve.add_argument('--port', type=int, default=DEFAULT_PORT)
    p_serve.set_defaults(func=cmd_serve)
    return parser


def main(argv):
    parser = build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, 'command', None):
        parser.print_help()
        return 1
    return args.func(args)


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
