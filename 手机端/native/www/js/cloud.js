/* 优日 · 同步（自建云服务器 / WebDAV） */

/* 两条通道共用一套流程：连接测试 → 覆盖式上传（自动备份防抖）→ 从云端恢复 → 历史版本。
   自建服务器走 /api 接口，用账号密码换令牌；WebDAV 走标准协议，用账号 + 应用密码。 */

const SYNC_KEY = 'youri.sync.v2';
const LEGACY_SYNC_KEY = 'youri.cloud.v1';
const SYNC_MODES = ['server', 'webdav'];
const DAV_DEFAULT_PATH = '/youri-backup.json';
/* 测试脚本会用 __YOURI_DAV_BASE__ / __YOURI_SERVER_BASE__ 指向本地 mock */
const DAV_FALLBACK_BASE = String(window.__YOURI_DAV_BASE__ || 'https://dav.jianguoyun.com/dav').replace(/\/+$/, '');
const SERVER_FALLBACK_BASE = String(window.__YOURI_SERVER_BASE__ || 'https://mem.glazerain.icu/youri').replace(/\/+$/, '');

function defaultWebDav() {
  return { base: '', email: '', password: '', path: DAV_DEFAULT_PATH };
}

function defaultServer() {
  return { base: '', user: '', password: '', token: '', tokenExp: 0, revision: 0, savedAt: '' };
}

function defaultSyncConfig() {
  return { mode: 'server', auto: false, lastSync: 0, lastCount: 0, webdav: defaultWebDav(), server: defaultServer() };
}

function cloneSync(cfg) {
  return JSON.parse(JSON.stringify(cfg));
}

function normalizeDavPath(value) {
  let p = String(value || '').trim() || DAV_DEFAULT_PATH;
  if (!p.startsWith('/')) p = `/${p}`;
  p = p.replace(/\/{2,}/g, '/');
  if (p.endsWith('/')) p += 'youri-backup.json';
  if (!/\.json$/i.test(p)) p += '.json';
  return p;
}

function normalizeSyncConfig(saved) {
  const cfg = defaultSyncConfig();
  if (!saved || typeof saved !== 'object') return cfg;
  if (SYNC_MODES.includes(saved.mode)) cfg.mode = saved.mode;
  cfg.auto = !!saved.auto;
  cfg.lastSync = Number(saved.lastSync) || 0;
  cfg.lastCount = Number(saved.lastCount) || 0;
  const dav = saved.webdav && typeof saved.webdav === 'object' ? saved.webdav : null;
  if (dav) {
    cfg.webdav = {
      base: String(dav.base || '').trim().replace(/\/+$/, ''),
      email: String(dav.email || ''),
      password: String(dav.password || ''),
      path: normalizeDavPath(dav.path)
    };
  }
  const srv = saved.server && typeof saved.server === 'object' ? saved.server : null;
  if (srv) {
    cfg.server = {
      base: String(srv.base || '').trim().replace(/\/+$/, ''),
      user: String(srv.user || ''),
      password: String(srv.password || ''),
      token: String(srv.token || ''),
      tokenExp: Number(srv.tokenExp) || 0,
      revision: Number(srv.revision) || 0,
      savedAt: String(srv.savedAt || '')
    };
  }
  return cfg;
}

/* 老版本只有一个 WebDAV 配置，读到这里自动搬进新结构 */
function loadSyncConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem(SYNC_KEY) || 'null');
    if (saved && typeof saved === 'object') return normalizeSyncConfig(saved);
  } catch (err) {
    /* 新配置损坏时继续找旧配置 */
  }
  const cfg = defaultSyncConfig();
  try {
    const old = JSON.parse(localStorage.getItem(LEGACY_SYNC_KEY) || 'null');
    if (old && old.email && old.password) {
      cfg.mode = 'webdav';
      cfg.auto = !!old.auto;
      cfg.lastSync = Number(old.lastSync) || 0;
      cfg.lastCount = Number(old.lastCount) || 0;
      cfg.webdav = {
        base: String(old.base || '').trim().replace(/\/+$/, ''),
        email: String(old.email),
        password: String(old.password),
        path: normalizeDavPath(old.path)
      };
    }
  } catch (err) {
    /* 旧配置也读不出来就当作没连接 */
  }
  return cfg;
}

let cloud = loadSyncConfig();
let cloudBusy = false;
let cloudPending = false;
let cloudAutoTimer = 0;
let syncDraft = null;
let skipNextAuto = false;
/* 上一次出错发生在哪条通道：用户切到另一条通道时不要把旧的报错挂在上面 */
let lastErrorMode = '';

function saveSyncConfig() {
  if (DEMO) return;
  try {
    const data = {
      mode: cloud.mode,
      auto: cloud.auto,
      lastSync: cloud.lastSync,
      lastCount: cloud.lastCount,
      webdav: { ...cloud.webdav },
      server: { ...cloud.server }
    };
    localStorage.setItem(SYNC_KEY, JSON.stringify(data));
  } catch (err) {
    /* 忽略存储失败 */
  }
}

function isServerMode() {
  return cloud.mode === 'server';
}

function channelOf(cfg) {
  const target = cfg || cloud;
  return target.mode === 'webdav' ? target.webdav : target.server;
}

function isConnected() {
  return isServerMode() ? !!cloud.server.token : !!cloud.webdav.email;
}

function syncAccount() {
  return isServerMode() ? cloud.server.user : cloud.webdav.email;
}

function syncChannelName() {
  if (isServerMode()) return '云服务器';
  return 'WebDAV';
}

/* 通道名接在「已连接」后面：英文名补一个空格，中文名不留空 */
function connectedLabel() {
  const name = syncChannelName();
  return /^[A-Za-z]/.test(name) ? `已连接 ${name}` : `已连接${name}`;
}

function syncState() {
  if (cloudBusy) return 'busy';
  if (cloud.lastError) return 'error';
  if (!isConnected()) return 'off';
  if (cloudPending) return 'dirty';
  return 'on';
}

function isSyncOpen() {
  const el = $('#syncLayer');
  return !!el && !el.hidden && el.classList.contains('open');
}

/* ---------------------------- 通用请求 ---------------------------- */

function basicAuth(user, pass) {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let binary = '';
  bytes.forEach((b) => {
    binary += String.fromCharCode(b);
  });
  return `Basic ${btoa(binary)}`;
}

function nativeHttp() {
  return window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorHttp;
}

/* App 内走原生请求（不受 CORS 限制），浏览器预览走 fetch（自建服务器已开放 CORS） */
async function httpRequest(url, { method = 'GET', headers = {}, body = null } = {}) {
  const plugin = nativeHttp();
  try {
    if (plugin) {
      const res = await plugin.request({
        url,
        method,
        headers,
        data: body,
        responseType: 'text',
        connectTimeout: 15000,
        readTimeout: 25000
      });
      const text = typeof res.data === 'string' ? res.data : res.data == null ? '' : JSON.stringify(res.data);
      return { status: res.status, text, headers: res.headers || {} };
    }
    const res = await fetch(url, { method, headers, body });
    return { status: res.status, text: await res.text(), headers: {} };
  } catch (err) {
    throw new Error(nativeHttp() ? '网络连接失败，请检查网络后重试' : '请求没有发出去：网络不通或被浏览器跨域拦住，请用手机 App 试');
  }
}

/* ---------------------------- 自建服务器 ---------------------------- */

function serverBase(ch) {
  return String(ch.base || SERVER_FALLBACK_BASE).replace(/\/+$/, '');
}

function serverErrorText(status) {
  if (status === 401) return '账号或密码不正确，或登录已过期';
  if (status === 404) return '云端还没有备份';
  if (status === 409) return '云端有更新的备份';
  if (status === 429) return '尝试次数太多，请稍后再试';
  if (status === 413) return '快照太大，服务器拒绝接收';
  if (status >= 500) return '云端服务暂时不可用';
  return `请求失败（HTTP ${status}）`;
}

async function serverLogin(ch) {
  if (!ch.user || !ch.password) throw new Error('请填写账号和密码');
  const res = await httpRequest(`${serverBase(ch)}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user: ch.user, password: ch.password })
  });
  if (res.status !== 200) throw new Error(serverErrorText(res.status));
  let data = null;
  try {
    data = JSON.parse(res.text);
  } catch (err) {
    data = null;
  }
  if (!data || !data.token) throw new Error('服务器返回的数据看不懂');
  ch.token = String(data.token);
  ch.tokenExp = Number(data.expiresAt) || 0;
  return ch;
}

/* 带令牌请求接口；令牌过期（401）时自动用保存的密码换一次新的 */
async function serverCall(ch, path, options = {}) {
  const needLogin = !ch.token || (ch.tokenExp && ch.tokenExp * 1000 < Date.now() + 60000);
  if (needLogin) await serverLogin(ch);
  const send = (token) => httpRequest(`${serverBase(ch)}${path}`, {
    method: options.method || 'GET',
    headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` },
    body: options.body || null
  });
  let res = await send(ch.token);
  if (res.status === 401 && ch.user && ch.password) {
    await serverLogin(ch);
    res = await send(ch.token);
  }
  return res;
}

async function testServer(ch) {
  await serverLogin(ch);
  const res = await serverCall(ch, '/api/account');
  if (res.status !== 200) throw new Error(serverErrorText(res.status));
  try {
    const data = JSON.parse(res.text);
    ch.revision = Number(data.revision) || 0;
    ch.savedAt = String(data.savedAt || '');
  } catch (err) {
    ch.revision = 0;
  }
}

/* ---------------------------- WebDAV ---------------------------- */

function davErrorText(status) {
  if (status === 401) return '账号或应用密码不正确';
  if (status === 403) return '没有访问权限，或网盘流量 / 空间不足';
  if (status === 404) return '云端文件不存在';
  if (status === 405) return '服务器不支持这个操作';
  if (status === 409) return '备份文件所在的文件夹不存在';
  if (status === 507) return '网盘空间不足';
  if (status >= 500) return '云端服务暂时不可用';
  return `请求失败（HTTP ${status}）`;
}

async function davRequest(ch, { method, path = '/', body = null, headers = {} }) {
  const base = String(ch.base || DAV_FALLBACK_BASE).replace(/\/+$/, '');
  const encodedPath = path.split('/').map((part) => encodeURIComponent(part)).join('/');
  return httpRequest(`${base}${encodedPath}`, {
    method,
    headers: { Authorization: basicAuth(ch.email, ch.password), ...headers },
    body
  });
}

async function testDav(ch) {
  // 用 GET 探测：文件存在返回 200，尚未备份返回 404，都能证明账号可用。
  // 不使用 PROPFIND，因为 Android 的 HttpURLConnection 不支持自定义方法。
  const file = await davRequest(ch, { method: 'GET', path: ch.path });
  if (file.status === 200 || file.status === 204 || file.status === 404) return;
  throw new Error(davErrorText(file.status));
}

/* ---------------------------- 快照 ---------------------------- */

function makeCloudSnapshot() {
  return {
    app: 'youri',
    version: 2,
    savedAt: new Date().toISOString(),
    updatedAt: state.updatedAt || 0,
    counts: {
      events: state.events.length,
      birthdays: state.birthdays.length,
      todos: state.todos.length
    },
    events: state.events,
    cats: state.cats,
    birthdays: state.birthdays,
    todos: state.todos
  };
}

function parseCloudSnapshot(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error('云端文件不是有效的 JSON');
  }
  if (!data || data.app !== 'youri' || !Array.isArray(data.events) || !Array.isArray(data.cats)) {
    throw new Error('云端文件不是「优日」的备份');
  }
  return {
    events: sanitizeEvents(data.events),
    cats: sanitizeCats(data.cats),
    birthdays: sanitizeBirthdays(data.birthdays),
    todos: sanitizeTodos(data.todos),
    savedAt: data.savedAt,
    updatedAt: Number(data.updatedAt) || 0,
    revision: Number(data.revision) || 0
  };
}

/* ---------------------------- 上传 ---------------------------- */

/* 返回 {ok:true, revision, savedAt} 或 {ok:false, conflict:{revision,savedAt,counts}} */
async function putServerSnapshot(ch, body, baseRevision) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (baseRevision != null) headers['X-Youri-Base'] = String(baseRevision);
  const res = await serverCall(ch, '/api/snapshot', { method: 'PUT', headers, body });
  if (res.status === 409) {
    let remote = { revision: 0, savedAt: '', counts: {} };
    try {
      const data = JSON.parse(res.text);
      if (data && data.remote) remote = data.remote;
    } catch (err) {
      /* 读不出远端信息时按普通冲突处理 */
    }
    return { ok: false, conflict: remote };
  }
  if (res.status !== 200) throw new Error(serverErrorText(res.status));
  let data = null;
  try {
    data = JSON.parse(res.text);
  } catch (err) {
    data = null;
  }
  ch.revision = Number(data && data.revision) || ch.revision + 1;
  ch.savedAt = String((data && data.savedAt) || '');
  return { ok: true, revision: ch.revision, savedAt: ch.savedAt };
}

async function putDavSnapshot(ch, body) {
  const res = await davRequest(ch, {
    method: 'PUT',
    path: ch.path,
    body,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
  if (![200, 201, 204].includes(res.status)) throw new Error(davErrorText(res.status));
  return { ok: true };
}

function snapshotCountsText(counts) {
  const c = counts || {};
  return `${Number(c.events) || 0} 个日子、${Number(c.birthdays) || 0} 个生日、${Number(c.todos) || 0} 条待办`;
}

/* 上传前发现别的设备改过云端：先问一句，确认才覆盖 */
async function askOverwrite(remote, silent) {
  const when = remote && remote.savedAt ? formatSyncTime(Date.parse(remote.savedAt)) : '';
  const counts = remote && remote.counts ? snapshotCountsText(remote.counts) : '一份更新的备份';
  const ok = await askConfirm({
    title: '云端备份更新了',
    text: `云端有一份${when ? ` ${when} ` : ''}的备份（${counts}），比本机上次同步更新。\n继续上传会用本机数据覆盖它。`,
    okText: '仍然覆盖'
  });
  if (ok) return true;
  cloud.lastError = '';
  setCloudMsg('已保留云端备份，本次没有上传', 'info');
  if (silent) toast('云端有更新的备份，自动上传已暂停');
  return false;
}

async function uploadCloud(silent = false) {
  if (cloudBusy || !isConnected()) {
    if (!silent) setCloudMsg('请先填写连接信息并保存', 'error');
    return;
  }
  cloudPending = false;
  cloud.lastError = '';
  cloudBusy = true;
  if (!silent) setCloudMsg('正在上传备份…', 'info');
  renderTopbar();
  if (isSyncOpen()) renderCloudStatus();
  try {
    const body = JSON.stringify(makeCloudSnapshot());
    if (isServerMode()) {
      let result = await putServerSnapshot(cloud.server, body, cloud.server.revision);
      if (!result.ok) {
        if (!(await askOverwrite(result.conflict, silent))) return;
        result = await putServerSnapshot(cloud.server, body, Number(result.conflict.revision) || '');
        if (!result.ok) throw new Error('云端刚刚又被改过，请先恢复或稍后重试');
      }
    } else {
      /* 覆盖前先看一眼云端：别的设备在我们上次同步后改过，就停下来问一句 */
      if (cloud.lastSync) {
        try {
          const remote = await davRequest(cloud.webdav, { method: 'GET', path: cloud.webdav.path });
          if (remote.status === 200) {
            let snap = null;
            try {
              snap = parseCloudSnapshot(remote.text);
            } catch (err) {
              snap = null;
            }
            const remoteAt = snap && snap.savedAt ? Date.parse(snap.savedAt) : 0;
            if (remoteAt && remoteAt > cloud.lastSync + 1500) {
              const counts = {
                events: snap.events.length,
                birthdays: snap.birthdays.length,
                todos: snap.todos.length
              };
              if (!(await askOverwrite({ savedAt: snap.savedAt, counts }, silent))) return;
            }
          }
        } catch (err) {
          /* 检查失败时按正常上传走，不阻断用户 */
        }
      }
      await putDavSnapshot(cloud.webdav, body);
      try {
        await archiveDavVersion(body);
      } catch (err) {
        /* 历史版本写失败不影响主备份 */
      }
    }
    cloud.lastSync = Date.now();
    cloud.lastCount = state.events.length;
    saveSyncConfig();
    if (silent) {
      if (isSyncOpen()) renderCloudStatus();
    } else {
      setCloudMsg(`已备份 ${snapshotCountsText({ events: state.events.length, birthdays: state.birthdays.length, todos: state.todos.length })}`, 'success');
      loadCloudVersions();
    }
  } catch (err) {
    cloud.lastError = err.message || '上传失败';
    lastErrorMode = cloud.mode;
    if (silent) toast(`自动备份失败：${cloud.lastError}`);
    else setCloudMsg(cloud.lastError, 'error');
  } finally {
    cloudBusy = false;
    renderTopbar();
    if (isSyncOpen()) renderSyncSheet(false);
  }
}

function queueAutoBackup() {
  if (DEMO) return;
  if (skipNextAuto) {
    skipNextAuto = false;
    return;
  }
  if (!cloud.auto || !isConnected()) return;
  cloudPending = true;
  renderTopbar();
  if (isSyncOpen()) renderCloudStatus();
  window.clearTimeout(cloudAutoTimer);
  cloudAutoTimer = window.setTimeout(() => {
    if (!cloud.auto || !isConnected()) {
      cloudPending = false;
      renderTopbar();
      return;
    }
    if (cloudBusy) {
      cloudAutoTimer = window.setTimeout(() => uploadCloud(true), 1600);
      return;
    }
    uploadCloud(true);
  }, 2200);
}

/* ---------------------------- 历史版本 ---------------------------- */

function cloudStamp(date = new Date()) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`;
}

function versionDir() {
  const i = cloud.webdav.path.lastIndexOf('/');
  return i >= 0 ? cloud.webdav.path.slice(0, i + 1) : '/';
}

function versionPath(file) {
  return `${versionDir()}${file}`;
}

function versionIndexPath() {
  return `${versionDir()}youri-backup-versions.json`;
}

function parseVersionIndex(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return [];
  }
  if (!data || !Array.isArray(data.items)) return [];
  return data.items
    .filter((it) => it && /^youri-backup-\d{8}\.json$/.test(it.file || ''))
    .slice(0, 7)
    .map((it) => ({
      file: it.file,
      savedAt: it.savedAt || '',
      counts: {
        events: Number(it.counts && it.counts.events) || 0,
        birthdays: Number(it.counts && it.counts.birthdays) || 0,
        todos: Number(it.counts && it.counts.todos) || 0
      }
    }));
}

async function readDavVersionIndex() {
  const res = await davRequest(cloud.webdav, { method: 'GET', path: versionIndexPath() });
  if (res.status === 404) return [];
  if (res.status !== 200) throw new Error(davErrorText(res.status));
  return parseVersionIndex(res.text);
}

/* 每次上传顺手写一份当天版本；同一天覆盖同一个文件，只保留最近 7 份 */
async function archiveDavVersion(body) {
  const file = `youri-backup-${cloudStamp()}.json`;
  const res = await davRequest(cloud.webdav, {
    method: 'PUT',
    path: versionPath(file),
    body,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
  if (![200, 201, 204].includes(res.status)) return;
  const items = await readDavVersionIndex();
  const next = items.filter((it) => it.file !== file);
  next.unshift({
    file,
    savedAt: new Date().toISOString(),
    counts: {
      events: state.events.length,
      birthdays: state.birthdays.length,
      todos: state.todos.length
    }
  });
  const kept = next.slice(0, 7);
  const dropped = next.slice(7);
  for (const item of dropped) {
    try {
      await davRequest(cloud.webdav, { method: 'DELETE', path: versionPath(item.file) });
    } catch (err) {
      /* 旧版本删不掉就先留着，不影响新备份 */
    }
  }
  await davRequest(cloud.webdav, {
    method: 'PUT',
    path: versionIndexPath(),
    body: JSON.stringify({ app: 'youri', kind: 'versions', items: kept }),
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}

async function readServerVersions() {
  const res = await serverCall(cloud.server, '/api/versions');
  if (res.status !== 200) throw new Error(serverErrorText(res.status));
  let data = null;
  try {
    data = JSON.parse(res.text);
  } catch (err) {
    data = null;
  }
  return data && Array.isArray(data.items) ? data.items : [];
}

function renderCloudVersions(items) {
  const host = $('#cloudVersions');
  const list = $('#cloudVersionList');
  if (!host || !list) return;
  host.hidden = !items.length;
  if (!items.length) {
    list.innerHTML = '';
    return;
  }
  list.innerHTML = items.map((it) => {
    const when = it.savedAt ? formatSyncTime(Date.parse(it.savedAt)) : it.file.slice(14, 18) + '年';
    const counts = `${Number(it.counts && it.counts.events) || 0} 个日子 · ${Number(it.counts && it.counts.birthdays) || 0} 个生日 · ${Number(it.counts && it.counts.todos) || 0} 条待办`;
    return `<button class="version-row" data-act="restore-version" data-file="${esc(it.file)}">
      <span class="version-main"><b>${esc(when)}</b><small>${counts}</small></span>
      <span class="set-arrow" aria-hidden="true">›</span>
    </button>`;
  }).join('');
}

async function loadCloudVersions() {
  const host = $('#cloudVersions');
  if (!host) return;
  const switching = syncDraft && isSyncOpen() && syncDraft.mode !== cloud.mode;
  if (!isConnected() || cloudBusy || switching) {
    host.hidden = true;
    return;
  }
  try {
    const items = isServerMode() ? await readServerVersions() : await readDavVersionIndex();
    renderCloudVersions(items);
  } catch (err) {
    host.hidden = true;
  }
}

async function fetchVersionText(file) {
  if (isServerMode()) {
    const res = await serverCall(cloud.server, `/api/versions/${encodeURIComponent(file)}`);
    if (res.status !== 200) throw new Error(serverErrorText(res.status));
    return res.text;
  }
  const res = await davRequest(cloud.webdav, { method: 'GET', path: versionPath(file) });
  if (res.status !== 200) throw new Error(davErrorText(res.status));
  return res.text;
}

async function restoreCloudVersion(file) {
  if (cloudBusy || !isConnected() || !/^youri-backup-\d{8}\.json$/.test(file || '')) return;
  cloudBusy = true;
  cloud.lastError = '';
  renderCloudStatus();
  renderTopbar();
  let snap;
  try {
    snap = parseCloudSnapshot(await fetchVersionText(file));
  } catch (err) {
    cloud.lastError = err.message || '读取历史版本失败';
    lastErrorMode = cloud.mode;
    cloudBusy = false;
    setCloudMsg(cloud.lastError, 'error');
    renderCloudStatus();
    renderTopbar();
    return;
  }
  cloudBusy = false;
  renderTopbar();
  renderCloudStatus();
  const when = snap.savedAt ? formatSyncTime(Date.parse(snap.savedAt)) : file.slice(14, 18);
  const ok = await askConfirm({
    title: '恢复这个历史版本？',
    text: `${when} 的备份有 ${snap.events.length} 个日子、${snap.birthdays.length} 个生日、${snap.todos.length} 条待办。\n恢复后会覆盖本机现在的 ${state.events.length} 个日子、${state.birthdays.length} 个生日、${state.todos.length} 条待办。`,
    okText: '恢复'
  });
  if (!ok) {
    setCloudMsg('已取消恢复', 'info');
    return;
  }
  applyCloudSnapshot(snap);
  renderCloudStatus();
  setCloudMsg(`已恢复 ${state.events.length} 个日子、${state.birthdays.length} 个生日、${state.todos.length} 条待办`, 'success');
  loadCloudVersions();
}

/* ---------------------------- 恢复 / 状态 ---------------------------- */

function applyCloudSnapshot(snap) {
  state.cats = snap.cats;
  state.events = snap.events;
  state.birthdays = snap.birthdays;
  state.todos = snap.todos;
  state.collapsed = {};
  skipNextAuto = true;
  window.clearTimeout(cloudAutoTimer);
  cloudPending = false;
  persist();
  cloud.lastSync = Date.now();
  cloud.lastCount = state.events.length;
  if (isServerMode() && Number.isFinite(Number(snap.revision))) {
    cloud.server.revision = Number(snap.revision);
  }
  saveSyncConfig();
  renderAll();
}

function formatSyncTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const hh = pad2(d.getHours());
  const mm = pad2(d.getMinutes());
  if (d.toDateString() === now.toDateString()) return `今天 ${hh}:${mm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

function setCloudMsg(text, tone = 'info') {
  const el = $('#cloudMsg');
  if (!el) return;
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.textContent = text;
  el.dataset.tone = tone;
}

function renderCloudStatus() {
  const status = $('#cloudStatus');
  if (!status) return;
  status.dataset.state = syncState();
  const title = $('#cloudStatusTitle');
  const sub = $('#cloudStatusSub');
  /* 同步页可以临时切到另一条通道预览；还没保存时按「未连接」显示，别把旧通道的状态挂在新通道上 */
  const draftMode = syncDraft && isSyncOpen() ? syncDraft.mode : cloud.mode;
  const switching = draftMode !== cloud.mode;
  const errorHere = !!cloud.lastError && (!switching || lastErrorMode === draftMode);
  if (cloudBusy) {
    title.textContent = '正在同步…';
    sub.textContent = '请稍候，不要关闭页面';
  } else if (errorHere) {
    title.textContent = '同步遇到问题';
    sub.textContent = cloud.lastError;
  } else if (switching) {
    title.textContent = '未连接';
    sub.textContent = '点「保存并测试连接」启用这条通道';
  } else if (isConnected()) {
    title.textContent = connectedLabel();
    const last = cloud.lastSync ? `最近备份 ${formatSyncTime(cloud.lastSync)}` : '还没有备份';
    const rev = isServerMode() && cloud.server.revision ? ` · 云端版本 ${cloud.server.revision}` : '';
    sub.textContent = `${syncAccount()} · ${last}${rev}`;
  } else {
    title.textContent = '未连接';
    sub.textContent = isServerMode() ? '填写服务器地址、账号与密码' : '填写服务器地址、账号与应用密码';
  }
  const connected = isConnected() && !switching;
  const connectBtn = $('#syncConnectBtn');
  const uploadBtn = $('#syncUploadBtn');
  const restoreBtn = $('#syncRestoreBtn');
  const disconnectBtn = $('#syncDisconnectBtn');
  if (connectBtn) connectBtn.disabled = cloudBusy;
  if (uploadBtn) uploadBtn.disabled = cloudBusy || !connected;
  if (restoreBtn) restoreBtn.disabled = cloudBusy || !connected;
  if (disconnectBtn) {
    disconnectBtn.hidden = !connected;
    disconnectBtn.disabled = cloudBusy;
  }
}

function renderSyncMode() {
  $$('#syncModeSeg .seg-btn').forEach((btn) => {
    const on = btn.dataset.mode === (syncDraft ? syncDraft.mode : cloud.mode);
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  const draftMode = syncDraft ? syncDraft.mode : cloud.mode;
  const serverFields = $('#serverFields');
  const davFields = $('#webdavFields');
  if (serverFields) serverFields.hidden = draftMode !== 'server';
  if (davFields) davFields.hidden = draftMode !== 'webdav';
  const autoDesc = $('#autoDesc');
  if (autoDesc) autoDesc.textContent = draftMode === 'server' ? '每次修改后自动上传到云服务器' : '每次修改后自动上传到 WebDAV';
  const help = $('#syncHelp');
  if (help) help.hidden = draftMode !== 'webdav';
}

function renderSyncSheet(fillInputs) {
  if (!syncDraft) syncDraft = cloneSync(cloud);
  if (fillInputs) {
    $('#srvBase').value = syncDraft.server.base || '';
    $('#srvUser').value = syncDraft.server.user || '';
    $('#srvPass').value = syncDraft.server.password || '';
    $('#srvPass').type = 'password';
    $('#srvPassToggle').textContent = '显示';
    $('#davBase').value = syncDraft.webdav.base || '';
    $('#davUser').value = syncDraft.webdav.email || '';
    $('#davPass').value = syncDraft.webdav.password || '';
    $('#davPath').value = syncDraft.webdav.path || DAV_DEFAULT_PATH;
    $('#davPass').type = 'password';
    $('#passToggle').textContent = '显示';
  }
  renderSyncMode();
  const auto = syncDraft ? syncDraft.auto : cloud.auto;
  $('#autoRow').setAttribute('aria-checked', String(auto));
  $('#autoRow').querySelector('.switch').dataset.on = String(auto);
  renderCloudStatus();
}

function openSyncSheet() {
  syncDraft = cloneSync(cloud);
  setCloudMsg('');
  renderSyncSheet(true);
  openLayer($('#syncLayer'));
  loadCloudVersions();
}

function closeSyncSheet() {
  closeLayer($('#syncLayer'));
  syncDraft = null;
  blurActive();
}

function pickSyncMode(mode) {
  if (!SYNC_MODES.includes(mode)) return;
  if (!syncDraft) syncDraft = cloneSync(cloud);
  readSyncDraft();
  if (syncDraft.mode === mode) return;
  syncDraft.mode = mode;
  cloud.lastError = '';
  lastErrorMode = '';
  setCloudMsg('');
  renderSyncSheet(true);
  loadCloudVersions();
}

/* 表单 → 草稿：服务器和 WebDAV 两套字段都读，只把当前通道写进草稿 */
function readSyncDraft() {
  if (!syncDraft) syncDraft = cloneSync(cloud);
  syncDraft.server.base = $('#srvBase').value.trim().replace(/\/+$/, '');
  syncDraft.server.user = $('#srvUser').value.trim();
  syncDraft.server.password = $('#srvPass').value;
  syncDraft.webdav.base = $('#davBase').value.trim().replace(/\/+$/, '');
  syncDraft.webdav.email = $('#davUser').value.trim();
  syncDraft.webdav.password = $('#davPass').value;
  syncDraft.webdav.path = normalizeDavPath($('#davPath').value);
  return syncDraft;
}

function validateSyncDraft(draft) {
  const mode = draft && draft.mode === 'webdav' ? 'webdav' : 'server';
  if (mode === 'server') {
    const srv = draft.server || {};
    if (srv.base && !/^https?:\/\/[^\s/]+/i.test(srv.base)) return '服务器地址要以 http:// 或 https:// 开头';
    if (!srv.user) return '请填写服务器账号';
    if (!srv.password) return '请填写服务器密码';
    return '';
  }
  const dav = draft.webdav || {};
  if (dav.base && !/^https?:\/\/[^\s/]+/i.test(dav.base)) return '服务器地址要以 http:// 或 https:// 开头';
  if (!dav.email) return dav.base ? '请填写账号' : '请填写默认地址的账号（邮箱）';
  if (!dav.base && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(dav.email)) return '请填写正确的账号（邮箱）';
  if (!dav.password) return '请填写应用密码';
  return '';
}

async function connectCloud() {
  if (cloudBusy) return;
  const draft = readSyncDraft();
  const problem = validateSyncDraft(draft);
  if (problem) {
    setCloudMsg(problem, 'error');
    return;
  }
  cloudBusy = true;
  cloud.lastError = '';
  cloudPending = false;
  setCloudMsg('正在测试连接…', 'info');
  renderSyncSheet(false);
  renderTopbar();
  try {
    if (draft.mode === 'server') {
      await testServer(draft.server);
    } else {
      await testDav(draft.webdav);
    }
    cloud.mode = draft.mode;
    cloud.webdav = { ...draft.webdav };
    cloud.server = { ...draft.server };
    cloud.lastError = '';
    lastErrorMode = '';
    saveSyncConfig();
    const extra = draft.mode === 'server' && cloud.server.revision ? `，云端已有 ${cloud.server.revision} 版备份` : '';
    setCloudMsg(`连接成功${extra}，可以点「立即上传」开始备份`, 'success');
  } catch (err) {
    cloud.lastError = err.message || '连接失败';
    lastErrorMode = draft.mode;
    setCloudMsg(cloud.lastError, 'error');
  } finally {
    cloudBusy = false;
    renderTopbar();
    renderSyncSheet(true);
    loadCloudVersions();
  }
}

async function restoreCloud() {
  if (cloudBusy || !isConnected()) return;
  cloudBusy = true;
  cloud.lastError = '';
  setCloudMsg('正在读取云端备份…', 'info');
  renderCloudStatus();
  renderTopbar();
  let snap;
  try {
    const res = isServerMode()
      ? await serverCall(cloud.server, '/api/snapshot')
      : await davRequest(cloud.webdav, { method: 'GET', path: cloud.webdav.path });
    if (res.status === 404) {
      cloudBusy = false;
      setCloudMsg(isServerMode() ? '云端还没有备份，请先上传一次' : '云端还没有备份文件，请先上传一次', 'error');
      renderTopbar();
      renderCloudStatus();
      return;
    }
    if (res.status !== 200) throw new Error(isServerMode() ? serverErrorText(res.status) : davErrorText(res.status));
    snap = parseCloudSnapshot(res.text);
  } catch (err) {
    cloud.lastError = err.message || '读取失败';
    lastErrorMode = cloud.mode;
    cloudBusy = false;
    setCloudMsg(cloud.lastError, 'error');
    renderTopbar();
    renderCloudStatus();
    return;
  }
  cloudBusy = false;
  renderTopbar();
  renderCloudStatus();

  const when = snap.savedAt ? formatSyncTime(Date.parse(snap.savedAt)) : '';
  const ok = await askConfirm({
    title: '从云端恢复？',
    text: `云端备份有 ${snap.events.length} 个日子、${snap.birthdays.length} 个生日、${snap.todos.length} 条待办${when ? `（${when}）` : ''}，恢复后会覆盖本机现在的 ${state.events.length} 个日子、${state.birthdays.length} 个生日、${state.todos.length} 条待办。`,
    okText: '恢复'
  });
  if (!ok) {
    setCloudMsg('已取消恢复', 'info');
    return;
  }
  applyCloudSnapshot(snap);
  renderCloudStatus();
  setCloudMsg(`已恢复 ${state.events.length} 个日子、${state.birthdays.length} 个生日、${state.todos.length} 条待办`, 'success');
  loadCloudVersions();
}

async function disconnectCloud() {
  if (cloudBusy) return;
  const name = syncChannelName();
  const ok = await askConfirm({
    title: `断开${name}？`,
    text: '本机数据会保留，只清除这条通道的账号、密码和自动备份设置。',
    okText: '断开'
  });
  if (!ok) return;
  window.clearTimeout(cloudAutoTimer);
  if (isServerMode()) {
    cloud.server = defaultServer();
  } else {
    cloud.webdav = defaultWebDav();
  }
  cloud.auto = false;
  cloudBusy = false;
  cloudPending = false;
  cloud.lastError = '';
  lastErrorMode = '';
  cloud.lastSync = 0;
  saveSyncConfig();
  syncDraft = cloneSync(cloud);
  if (isServerMode()) {
    $('#srvBase').value = '';
    $('#srvUser').value = '';
    $('#srvPass').value = '';
  } else {
    $('#davBase').value = '';
    $('#davUser').value = '';
    $('#davPass').value = '';
    $('#davPath').value = DAV_DEFAULT_PATH;
  }
  setCloudMsg('已断开连接', 'info');
  renderSyncSheet(true);
  renderCloudVersions([]);
  renderTopbar();
}

function toggleCloudAuto() {
  if (!syncDraft) syncDraft = cloneSync(cloud);
  readSyncDraft();
  syncDraft.auto = !syncDraft.auto;
  cloud.auto = syncDraft.auto;
  saveSyncConfig();
  if (cloud.auto && isConnected()) queueAutoBackup();
  else {
    window.clearTimeout(cloudAutoTimer);
    cloudPending = false;
  }
  renderSyncSheet(false);
  renderTopbar();
}

function togglePasswordVisible(inputId, btnId) {
  const input = $(`#${inputId}`);
  const btn = $(`#${btnId}`);
  if (!input || !btn) return;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.textContent = show ? '隐藏' : '显示';
}
