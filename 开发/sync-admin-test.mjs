import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/* 网页后台的端到端回归：起一个临时 python 服务（独立 config 与数据目录），
   用无头 Edge 打开 /youri 管理页，走完登录 → 概览 → 建号 → 改密 → 设管理员 → 删除。 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, '服务端', 'youri_sync.py');
const OUT = path.join(ROOT, '预览');
const WORK = path.join(ROOT, 'Temp', 'admin-e2e');
const CONFIG = path.join(WORK, 'config.json');
const DATA = path.join(WORK, 'data');
const PORT = 47881;
const DEBUG_PORT = 9365;
const BASE = `http://127.0.0.1:${PORT}`;
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const WIDTH = 430;
const HEIGHT = 900;
const PYTHON = process.env.PYTHON || 'python';

fs.mkdirSync(OUT, { recursive: true });
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runCli(...args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(PYTHON, [SERVER, '--config', CONFIG, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    proc.stdout.on('data', (chunk) => { out += chunk; });
    proc.stderr.on('data', (chunk) => { out += chunk; });
    proc.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(out || `退出码 ${code}`))));
  });
}

function waitPort(port, tries = 80) {
  return new Promise((resolve, reject) => {
    let left = tries;
    const tick = () => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => { sock.destroy(); resolve(); });
      sock.once('error', () => {
        sock.destroy();
        left -= 1;
        if (left <= 0) reject(new Error('等待服务端口超时'));
        else setTimeout(tick, 200);
      });
    };
    tick();
  });
}

async function http(method, p, body, token) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  return { status: res.status, text };
}

await runCli('init', '--data-dir', DATA);
await runCli('adduser', 'boss', '--password', 'boss-pass-1', '--admin');
await runCli('adduser', 'kid', '--password', 'kid-pass-1');

const server = spawn(PYTHON, [SERVER, '--config', CONFIG, 'serve', '--bind', '127.0.0.1', '--port', String(PORT)], { stdio: 'ignore' });
await waitPort(PORT);

const edge = spawn(EDGE, [
  '--headless=new',
  `--remote-debugging-port=${DEBUG_PORT}`,
  `--user-data-dir=${path.join(ROOT, 'Temp', '.edge-profile-admin')}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--hide-scrollbars',
  'about:blank'
], { stdio: 'ignore' });

async function getWs() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?about:blank`, { method: 'PUT' });
      if (res.ok) return (await res.json()).webSocketDebuggerUrl;
    } catch (err) { /* wait */ }
    await sleep(200);
  }
  throw new Error('Edge 调试端口没起来');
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
await cdp.send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 2, mobile: false, screenWidth: WIDTH, screenHeight: HEIGHT });

const results = {};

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

const loaded = new Promise((resolve) => cdp.on('Page.loadEventFired', resolve));
await cdp.send('Page.navigate', { url: `${BASE}/` });
await loaded;
await sleep(700);

// 1. 登录页
results.loginVisible = await evaluate("!document.querySelector('#loginView').hidden && document.querySelector('#appView').hidden");
results.healthText = await evaluate("document.querySelector('#healthText').textContent");
await shot('26-admin-login');

// 2. 错误密码
await evaluate("document.querySelector('#loginUser').value = 'boss'");
await evaluate("document.querySelector('#loginPass').value = 'wrong-pass'");
await evaluate("document.querySelector('#loginBtn').click()");
await sleep(700);
results.badPasswordMsg = await evaluate("document.querySelector('#loginMsg').textContent");

// 3. 正确登录
await evaluate("document.querySelector('#loginPass').value = 'boss-pass-1'");
await evaluate("document.querySelector('#loginBtn').click()");
await sleep(900);
results.appVisible = await evaluate("!document.querySelector('#appView').hidden");
results.whoName = await evaluate("document.querySelector('#whoName').textContent");
results.roleBadge = await evaluate("!document.querySelector('#whoRole').hidden");
results.emptySnapshot = await evaluate("document.querySelector('#metaTime').textContent");
results.downloadDisabled = await evaluate("document.querySelector('#downloadBtn').disabled");
results.versionEmpty = await evaluate("document.querySelector('#versionList').textContent.trim()");
await shot('27-admin-mine');

// 3.5 上传一份快照后测下载：下载到的必须是原始 JSON（曾因把 JSON 解析成对象再塞进 Blob，存成 [object Object]）
const bossLogin = await http('POST', '/api/login', { user: 'boss', password: 'boss-pass-1' });
const seedToken = JSON.parse(bossLogin.text).token;
const seeded = await http('PUT', '/api/snapshot', {
  app: 'youri',
  version: 2,
  savedAt: new Date().toISOString(),
  events: [{ id: 'e1', name: '测试日子', date: '2026-12-13', cat: '', note: '', repeat: 'none' }],
  cats: [],
  birthdays: [],
  todos: []
}, seedToken);
results.seedUploadStatus = seeded.status;

const reloaded = new Promise((resolve) => cdp.on('Page.loadEventFired', resolve));
await cdp.send('Page.reload');
await reloaded;
await sleep(800);
results.downloadEnabled = !(await evaluate("document.querySelector('#downloadBtn').disabled"));

// 拦下 createObjectURL，读它拿到的 Blob 内容
await evaluate(`(() => {
  window.__files = [];
  const orig = URL.createObjectURL;
  URL.createObjectURL = function (blob) {
    blob.text().then((t) => window.__files.push({ size: blob.size, text: t }));
    return orig.call(URL, blob);
  };
})()`);

const readBlob = `((i) => {
  const f = (window.__files || [])[i];
  if (!f) return null;
  let parsed = null;
  try { parsed = JSON.parse(f.text); } catch (e) { /* 不是 JSON */ }
  return { size: f.size, head: f.text.slice(0, 24), isJson: !!parsed, events: parsed ? (parsed.events || []).length : -1 };
})`;

await evaluate("document.querySelector('#downloadBtn').click()");
await sleep(700);
results.snapshotFile = await evaluate(`${readBlob}(0)`);

await evaluate("document.querySelector('#versionList [data-download]').click()");
await sleep(700);
results.versionFile = await evaluate(`${readBlob}(1)`);
results.latestVersionText = await evaluate("document.querySelector('#versionList .item .name').textContent");

// 4. 账号管理
await evaluate("document.querySelector('#usersTab').click()");
await sleep(800);
results.userRows = await evaluate("document.querySelectorAll('#userList .item').length");
results.firstUserText = await evaluate("document.querySelector('#userList .item .name').textContent.trim()");
await shot('28-admin-users');

// 5. 新建账号（密码留空，自动生成）
await evaluate("document.querySelector('#newUserBtn').click()");
await sleep(300);
await evaluate("document.querySelector('#newUserName').value = 'temp-user'");
await evaluate("document.querySelector('#newUserAdmin').checked = true");
await evaluate("document.querySelector('#createBtn').click()");
await sleep(900);
results.secretDialog = await evaluate("!!document.querySelector('#secretText')");
results.secretValue = await evaluate("(document.querySelector('#secretText') || {}).textContent || ''");
results.secretDialogsLength = results.secretValue.length;
await evaluate("document.querySelector('[data-close]').click()");
await sleep(300);
results.rowsAfterCreate = await evaluate("document.querySelectorAll('#userList .item').length");
results.tempHasBadge = await evaluate("[...document.querySelectorAll('#userList .item')].some((row) => row.textContent.includes('temp-user') && row.textContent.includes('管理员'))");

// 6. 给 kid 改密码
await evaluate(`(() => {
  const row = [...document.querySelectorAll('#userList .item')].find((r) => r.textContent.includes('kid'));
  row.querySelector('[data-passwd]').click();
})()`);
await sleep(300);
await evaluate("document.querySelector('#newPass').value = 'kid-pass-9'");
await evaluate("document.querySelector('#passBtn').click()");
await sleep(800);
results.passToast = await evaluate("document.querySelector('#toast').textContent");
const kidLogin = await http('POST', '/api/login', { user: 'kid', password: 'kid-pass-9' });
results.kidNewPasswordStatus = kidLogin.status;

// 7. 删除 temp-user（要输入账号名）
await evaluate(`(() => {
  const row = [...document.querySelectorAll('#userList .item')].find((r) => r.textContent.includes('temp-user'));
  row.querySelector('[data-delete]').click();
})()`);
await sleep(300);
await evaluate("document.querySelector('#delBtn').click()");
await sleep(500);
results.deleteGuardMsg = await evaluate("document.querySelector('#dialogMsg').textContent");
await evaluate("document.querySelector('#confirmName').value = 'temp-user'");
await evaluate("document.querySelector('#delBtn').click()");
await sleep(900);
results.rowsAfterDelete = await evaluate("document.querySelectorAll('#userList .item').length");

const loginRes = await http('POST', '/api/login', { user: 'boss', password: 'boss-pass-1' });
const bossToken = JSON.parse(loginRes.text).token;
const usersRes = await http('GET', '/api/users', null, bossToken);
results.apiUsersStatus = usersRes.status;
results.apiUsersCount = JSON.parse(usersRes.text).items.length;

// 8. 退出
await evaluate("document.querySelector('#logoutBtn').click()");
await sleep(400);
results.backToLogin = await evaluate("!document.querySelector('#loginView').hidden");

console.log(JSON.stringify({ ...results, errors }, null, 2));

ws.close();
edge.kill();
server.kill();
await sleep(300);
process.exit(0);
