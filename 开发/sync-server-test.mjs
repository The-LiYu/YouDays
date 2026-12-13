import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/* 自建服务器通道的端到端回归：本地起一个 mock /api，驱动真实前端代码走完
   连接 → 上传 → 自动备份 → 版本冲突 → 恢复 → 历史版本 → 断开。 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WWW = path.join(ROOT, '手机端', 'native', 'www');
const OUT = path.join(ROOT, '预览');
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 47851;
const API_PORT = 47852;
const DEBUG_PORT = 9345;
const WIDTH = 390;
const HEIGHT = 844;

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

fs.mkdirSync(OUT, { recursive: true });

const staticServer = http.createServer((req, res) => {
  const pathname = decodeURIComponent((req.url || '/').split('?')[0]);
  const target = path.join(WWW, pathname === '/' ? 'index.html' : pathname);
  fs.readFile(target, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(target)] || 'application/octet-stream' });
    res.end(data);
  });
});
await new Promise((resolve) => staticServer.listen(PORT, '127.0.0.1', resolve));

/* ------------------------------ mock 同步服务 ------------------------------ */
const ACCOUNT = { user: 'youri', password: 'server-pass' };
let revision = 0;
let savedAt = '';
let snapshot = null;
const versions = new Map();
const tokens = new Set();
const apiLog = [];

function stamp() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

function countsOf(text) {
  try {
    const data = JSON.parse(text);
    return {
      events: (data.events || []).length,
      birthdays: (data.birthdays || []).length,
      todos: (data.todos || []).length
    };
  } catch (err) {
    return { events: 0, birthdays: 0, todos: 0 };
  }
}

function json(res, status, payload, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => resolve(body));
  });
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Youri-Base');
}

const apiServer = http.createServer(async (req, res) => {
  cors(res);
  apiLog.push(`${req.method} ${req.url}`);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  const url = new URL(req.url || '/', `http://127.0.0.1:${API_PORT}`);
  const authed = () => {
    const header = req.headers.authorization || '';
    return header.startsWith('Bearer ') && tokens.has(header.slice(7));
  };

  if (url.pathname === '/api/health') {
    return json(res, 200, { ok: true, app: 'youri-sync', version: 'test', time: new Date().toISOString(), accounts: 1 });
  }

  if (url.pathname === '/__bump') {
    revision += 1;
    savedAt = new Date(Date.now() + 20000).toISOString();
    if (snapshot) {
      const data = JSON.parse(snapshot);
      data.savedAt = savedAt;
      data.revision = revision;
      snapshot = JSON.stringify(data);
    }
    return json(res, 200, { revision, savedAt });
  }

  if (url.pathname === '/__state') {
    return json(res, 200, { revision, savedAt, events: snapshot ? countsOf(snapshot).events : 0, versions: [...versions.keys()] });
  }

  if (url.pathname === '/api/login' && req.method === 'POST') {
    let data = {};
    try {
      data = JSON.parse(await readBody(req));
    } catch (err) {
      data = {};
    }
    if (data.user !== ACCOUNT.user || data.password !== ACCOUNT.password) {
      return json(res, 401, { error: 'auth', message: '账号或密码不正确' });
    }
    const token = `token-${Date.now()}-${tokens.size}`;
    tokens.add(token);
    return json(res, 200, { ok: true, user: ACCOUNT.user, token, expiresAt: Math.floor(Date.now() / 1000) + 2592000 });
  }

  if (!authed()) return json(res, 401, { error: 'auth', message: '请先登录' });

  if (url.pathname === '/api/account') {
    return json(res, 200, {
      ok: true,
      user: ACCOUNT.user,
      revision,
      savedAt,
      counts: snapshot ? countsOf(snapshot) : {},
      bytes: snapshot ? Buffer.byteLength(snapshot) : 0
    });
  }

  if (url.pathname === '/api/snapshot' && req.method === 'GET') {
    if (!snapshot) return json(res, 404, { error: 'empty', message: '云端还没有备份' });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Youri-Revision': String(revision),
      'X-Youri-SavedAt': savedAt
    });
    res.end(snapshot);
    return;
  }

  if (url.pathname === '/api/snapshot' && req.method === 'PUT') {
    const raw = await readBody(req);
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      return json(res, 400, { error: 'bad_snapshot', message: '不是 JSON' });
    }
    if (!data || data.app !== 'youri' || !Array.isArray(data.events) || !Array.isArray(data.cats)) {
      return json(res, 400, { error: 'bad_snapshot', message: '不是优日备份' });
    }
    const base = req.headers['x-youri-base'];
    if (base != null && String(base).trim() !== '' && Number(base) !== revision) {
      return json(res, 409, {
        error: 'conflict',
        message: '云端有更新的备份',
        remote: { revision, savedAt, counts: snapshot ? countsOf(snapshot) : {} }
      });
    }
    revision += 1;
    savedAt = new Date().toISOString();
    const payload = {
      app: 'youri',
      version: 2,
      savedAt,
      revision,
      updatedAt: Number(data.updatedAt) || 0,
      counts: countsOf(raw),
      events: data.events || [],
      cats: data.cats || [],
      birthdays: data.birthdays || [],
      todos: data.todos || []
    };
    snapshot = JSON.stringify(payload);
    versions.set(`youri-backup-${stamp()}.json`, snapshot);
    return json(res, 200, { ok: true, revision, savedAt, counts: payload.counts, bytes: Buffer.byteLength(snapshot) });
  }

  if (url.pathname === '/api/versions' && req.method === 'GET') {
    const items = [...versions.entries()]
      .sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .slice(0, 7)
      .map(([file, text]) => ({ file, savedAt: countsOf(text) && JSON.parse(text).savedAt, counts: countsOf(text) }));
    return json(res, 200, { ok: true, items });
  }

  if (url.pathname.startsWith('/api/versions/') && req.method === 'GET') {
    const file = decodeURIComponent(url.pathname.slice('/api/versions/'.length));
    if (!versions.has(file)) return json(res, 404, { error: 'not_found', message: '没有这份历史版本' });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(versions.get(file));
    return;
  }

  return json(res, 404, { error: 'not_found', message: '没有这个接口' });
});
await new Promise((resolve) => apiServer.listen(API_PORT, '127.0.0.1', resolve));

/* ------------------------------ headless Edge ------------------------------ */
const edge = spawn(EDGE, [
  '--headless=new',
  `--remote-debugging-port=${DEBUG_PORT}`,
  `--user-data-dir=${path.join(process.env.TEMP, 'youri-server-sync-profile')}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--hide-scrollbars',
  'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getWs() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?about:blank`, { method: 'PUT' });
      if (res.ok) return (await res.json()).webSocketDebuggerUrl;
    } catch (err) {
      /* wait */
    }
    await sleep(200);
  }
  throw new Error('Edge debug endpoint not ready');
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method && this.handlers.has(msg.method)) {
        this.handlers.get(msg.method).forEach((fn) => fn(msg.params));
      }
    });
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = (this.nextId += 1);
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
}

const ws = new WebSocket(await getWs());
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', reject, { once: true });
});
const cdp = new CDP(ws);
const errors = [];
cdp.on('Runtime.exceptionThrown', (p) => errors.push(p.exceptionDetails.text + ' ' + (p.exceptionDetails.exception?.description || '')));
cdp.on('Log.entryAdded', (p) => {
  if (p.entry.level === 'error' && !/Failed to load resource/.test(p.entry.text)) errors.push(p.entry.text);
});

await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
await cdp.send('Log.enable');
await cdp.send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 2, mobile: true, screenWidth: WIDTH, screenHeight: HEIGHT });
await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
  source: `window.__YOURI_SERVER_BASE__ = "http://127.0.0.1:${API_PORT}";`
});

const loaded = new Promise((resolve) => cdp.on('Page.loadEventFired', resolve));
await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` });
await loaded;
await sleep(800);
await cdp.send('Runtime.evaluate', { expression: 'localStorage.clear()' });
const reloaded = new Promise((resolve) => cdp.on('Page.loadEventFired', resolve));
await cdp.send('Page.reload');
await reloaded;
await sleep(800);

async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result.value;
}

async function shot(name) {
  const result = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
  fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(result.data, 'base64'));
  console.log('shot', name);
}

const results = {};

// 先建一个日子
await evaluate("document.querySelector('#fabNew').click()");
await sleep(450);
await evaluate(`(() => {
  const cells = [...document.querySelectorAll('.cal-cell:not(.out)')];
  const today = new Date().getDate();
  (cells.find((c) => Number(c.textContent) > today) || cells[cells.length - 1]).click();
})()`);
await evaluate(`(() => {
  const input = document.querySelector('#evName');
  input.value = '服务器同步';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('#saveBtn').click();
})()`);
await sleep(600);

// 打开同步（默认就是自建服务器）
await evaluate("document.querySelector('[data-act=\"open-settings\"]').click()");
await sleep(350);
await evaluate("document.querySelector('[data-act=\"settings-sync\"]').click()");
await sleep(500);
results.mode = await evaluate("document.querySelector('#syncModeSeg .seg-btn.on').dataset.mode");
results.serverFieldsVisible = await evaluate("!document.querySelector('#serverFields').hidden && document.querySelector('#webdavFields').hidden");
results.placeholder = await evaluate("document.querySelector('#srvBase').placeholder");

// 错误密码
await evaluate(`(() => {
  document.querySelector('#srvUser').value = 'youri';
  document.querySelector('#srvPass').value = 'wrong-pass';
})()`);
await evaluate("document.querySelector('[data-act=\"sync-connect\"]').click()");
await sleep(700);
results.wrongPasswordMsg = await evaluate("document.querySelector('#cloudMsg').textContent");
results.wrongPasswordStatus = await evaluate("document.querySelector('#cloudStatusTitle').textContent");

// 正确密码
await evaluate("document.querySelector('#srvPass').value = 'server-pass'");
await evaluate("document.querySelector('[data-act=\"sync-connect\"]').click()");
await sleep(900);
results.connectedStatus = await evaluate("document.querySelector('#cloudStatusTitle').textContent");
results.connectedSub = await evaluate("document.querySelector('#cloudStatusSub').textContent");
results.connectedMsg = await evaluate("document.querySelector('#cloudMsg').textContent");

// 上传
await evaluate("document.querySelector('[data-act=\"sync-upload\"]').click()");
await sleep(900);
results.uploadMsg = await evaluate("document.querySelector('#cloudMsg').textContent");
const stateAfterUpload = await (await fetch(`http://127.0.0.1:${API_PORT}/__state`)).json();
results.cloudEvents = stateAfterUpload.events;
results.cloudRevision = stateAfterUpload.revision;
await shot('09-sync-connected');

// 切到另一条通道预览：状态卡与历史版本不该显示旧通道的连接状态
await evaluate("document.querySelector('[data-act=\"pick-sync-mode\"][data-mode=\"webdav\"]').click()");
await sleep(400);
results.switchStatus = await evaluate("document.querySelector('#cloudStatusTitle').textContent");
results.switchSub = await evaluate("document.querySelector('#cloudStatusSub').textContent");
results.switchVersionsHidden = await evaluate("document.querySelector('#cloudVersions').hidden");
await evaluate("document.querySelector('[data-act=\"pick-sync-mode\"][data-mode=\"server\"]').click()");
await sleep(600);
results.switchBackStatus = await evaluate("document.querySelector('#cloudStatusTitle').textContent");
results.switchBackVersionsHidden = await evaluate("document.querySelector('#cloudVersions').hidden");

// 自动备份
await evaluate("document.querySelector('[data-act=\"toggle-auto\"]').click()");
results.autoOn = await evaluate("document.querySelector('#autoRow').getAttribute('aria-checked')");
await evaluate("document.querySelector('[data-act=\"sync-close\"]').click()");
await sleep(350);
await evaluate("document.querySelector('#fabNew').click()");
await sleep(450);
await evaluate(`(() => {
  const cells = [...document.querySelectorAll('.cal-cell:not(.out)')];
  (cells.find((c) => Number(c.textContent) > new Date().getDate()) || cells[cells.length - 1]).click();
})()`);
await evaluate(`(() => {
  const input = document.querySelector('#evName');
  input.value = '自动备份日子';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('#saveBtn').click();
})()`);
await sleep(3800);
const stateAfterAuto = await (await fetch(`http://127.0.0.1:${API_PORT}/__state`)).json();
results.cloudEventsAfterAuto = stateAfterAuto.events;
results.syncDot = await evaluate("document.querySelector('.sync-btn').dataset.sync");

// 冲突：模拟另一台设备先传了一版
await fetch(`http://127.0.0.1:${API_PORT}/__bump`);
await evaluate(`(() => {
  state.events.push(normalizeEvent({ id: uid('e_'), name: '冲突测试', date: todayStr(), createdAt: Date.now() }));
  persist();
})()`);
await sleep(3800);
results.conflictPrompt = await evaluate("!!document.querySelector('#confirmLayer.open') && document.querySelector('#confirmTitle').textContent.includes('云端备份更新')");
const beforeCancel = await (await fetch(`http://127.0.0.1:${API_PORT}/__state`)).json();
await evaluate("document.querySelector('[data-act=\"confirm-cancel\"]').click()");
await sleep(700);
const afterCancel = await (await fetch(`http://127.0.0.1:${API_PORT}/__state`)).json();
results.conflictKept = beforeCancel.events === afterCancel.events;

// 关闭自动备份，删掉本地一条，再从云端恢复
await evaluate("document.querySelector('[data-act=\"open-settings\"]').click()");
await sleep(350);
await evaluate("document.querySelector('[data-act=\"settings-sync\"]').click()");
await sleep(400);
await evaluate("document.querySelector('[data-act=\"toggle-auto\"]').click()");
await evaluate("document.querySelector('[data-act=\"sync-close\"]').click()");
await sleep(350);
await evaluate(`(() => {
  const row = [...document.querySelectorAll('.event')].find((r) => r.textContent.includes('自动备份日子'));
  row.click();
})()`);
await sleep(350);
await evaluate("document.querySelector('[data-act=\"delete-event\"]').click()");
await sleep(300);
await evaluate("document.querySelector('[data-act=\"confirm-ok\"]').click()");
await sleep(500);
results.eventsBeforeRestore = await evaluate("document.querySelectorAll('.event').length");
results.namesBeforeRestore = await evaluate("[...document.querySelectorAll('.event-name')].map((el) => el.textContent).join(',')");

await evaluate("document.querySelector('[data-act=\"open-settings\"]').click()");
await sleep(350);
await evaluate("document.querySelector('[data-act=\"settings-sync\"]').click()");
await sleep(400);
results.versionRows = await evaluate("document.querySelectorAll('#cloudVersionList .version-row').length");
await evaluate("document.querySelector('[data-act=\"sync-restore\"]').click()");
await sleep(800);
results.restoreConfirmVisible = await evaluate("!!document.querySelector('#confirmLayer.open')");
await evaluate("document.querySelector('[data-act=\"confirm-ok\"]').click()");
await sleep(900);
results.eventsAfterRestore = await evaluate("document.querySelectorAll('.event').length");
results.namesAfterRestore = await evaluate("[...document.querySelectorAll('.event-name')].map((el) => el.textContent).join(',')");
results.restoreMsg = await evaluate("document.querySelector('#cloudMsg').textContent");
results.revisionAfterRestore = await evaluate("JSON.parse(localStorage.getItem('youri.sync.v2')).server.revision");

// 历史版本列表
await evaluate("document.querySelector('[data-act=\"sync-close\"]').click()");
await sleep(300);
await evaluate("document.querySelector('[data-act=\"open-settings\"]').click()");
await sleep(350);
await evaluate("document.querySelector('[data-act=\"settings-sync\"]').click()");
await sleep(900);
results.versionRowsAfter = await evaluate("document.querySelectorAll('#cloudVersionList .version-row').length");
results.versionCounts = await evaluate("document.querySelector('#cloudVersionList .version-row small')?.textContent || ''");
await evaluate("document.querySelector('[data-act=\"sync-close\"]').click()");
await sleep(300);

// 断开
await evaluate("document.querySelector('[data-act=\"open-settings\"]').click()");
await sleep(350);
await evaluate("document.querySelector('[data-act=\"settings-sync\"]').click()");
await sleep(400);
await evaluate("document.querySelector('[data-act=\"sync-disconnect\"]').click()");
await sleep(400);
await evaluate("document.querySelector('[data-act=\"confirm-ok\"]').click()");
await sleep(600);
results.disconnectedStatus = await evaluate("document.querySelector('#cloudStatusTitle').textContent");
results.autoAfterDisconnect = await evaluate("JSON.parse(localStorage.getItem('youri.sync.v2')).auto");
results.serverAfterDisconnect = await evaluate("JSON.parse(localStorage.getItem('youri.sync.v2')).server.user");
results.settingsHint = await evaluate(`(() => { closeSyncSheet(); openSettingsSheet(); return document.querySelector('#settingsSyncHint').textContent; })()`);

results.errors = errors;
console.log(JSON.stringify(results, null, 2));

ws.close();
edge.kill();
staticServer.close();
apiServer.close();
process.exit(0);
