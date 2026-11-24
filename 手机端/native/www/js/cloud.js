/* 优日 · 坚果云 WebDAV 备份与恢复 */

/* ---------------------------- 坚果云 WebDAV 同步 ---------------------------- */

const CLOUD_KEY = 'youri.cloud.v1';
const DAV_BASE = String(window.__YOURI_DAV_BASE__ || 'https://dav.jianguoyun.com/dav').replace(/\/+$/, '');
const DAV_DEFAULT_PATH = '/youri-backup.json';

function defaultCloudConfig() {
  return { email: '', password: '', base: '', path: DAV_DEFAULT_PATH, auto: false, lastSync: 0, lastCount: 0, lastError: '' };
}

function normalizeDavPath(value) {
  let p = String(value || '').trim() || DAV_DEFAULT_PATH;
  if (!p.startsWith('/')) p = `/${p}`;
  p = p.replace(/\/{2,}/g, '/');
  if (p.endsWith('/')) p += 'youri-backup.json';
  if (!/\.json$/i.test(p)) p += '.json';
  return p;
}

function loadCloudConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem(CLOUD_KEY) || 'null');
    if (saved && saved.email && saved.password) {
      return {
        email: String(saved.email),
        password: String(saved.password),
        base: String(saved.base || '').trim().replace(/\/+$/, ''),
        path: normalizeDavPath(saved.path),
        auto: !!saved.auto,
        lastSync: Number(saved.lastSync) || 0,
        lastCount: Number(saved.lastCount) || 0,
        lastError: ''
      };
    }
  } catch (err) {
    /* 本地配置损坏时当作未连接 */
  }
  return defaultCloudConfig();
}

let cloud = loadCloudConfig();
let cloudBusy = false;
let cloudPending = false;
let cloudAutoTimer = 0;
let syncDraft = null;
let skipNextAuto = false;

function saveCloudConfig() {
  if (DEMO) return;
  try {
    localStorage.setItem(CLOUD_KEY, JSON.stringify({
      email: cloud.email,
      password: cloud.password,
      base: cloud.base || '',
      path: cloud.path,
      auto: cloud.auto,
      lastSync: cloud.lastSync,
      lastCount: cloud.lastCount
    }));
  } catch (err) {
    /* 忽略存储失败 */
  }
}

function syncState() {
  if (cloudBusy) return 'busy';
  if (cloud.lastError) return 'error';
  if (!cloud.email) return 'off';
  if (cloudPending) return 'dirty';
  return 'on';
}

function isSyncOpen() {
  const el = $('#syncLayer');
  return !!el && !el.hidden && el.classList.contains('open');
}

function basicAuth(user, pass) {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let binary = '';
  bytes.forEach((b) => {
    binary += String.fromCharCode(b);
  });
  return `Basic ${btoa(binary)}`;
}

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

async function davRequest(draft, { method, path = '/', body = null, headers = {} }) {
  const base = String(draft.base || DAV_BASE).replace(/\/+$/, '');
  const encodedPath = path.split('/').map((part) => encodeURIComponent(part)).join('/');
  const url = `${base}${encodedPath}`;
  const allHeaders = { Authorization: basicAuth(draft.email, draft.password), ...headers };
  const nativeHttp = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorHttp;
  try {
    if (nativeHttp) {
      const res = await nativeHttp.request({
        url,
        method,
        headers: allHeaders,
        data: body,
        responseType: 'text',
        connectTimeout: 15000,
        readTimeout: 25000
      });
      const text = typeof res.data === 'string' ? res.data : res.data == null ? '' : JSON.stringify(res.data);
      return { status: res.status, text };
    }
    const res = await fetch(url, { method, headers: allHeaders, body });
    return { status: res.status, text: await res.text() };
  } catch (err) {
    throw new Error(nativeHttp
      ? '网络连接失败，请检查网络后重试'
      : '浏览器预览无法直连坚果云（跨域限制），请在手机 App 中使用');
  }
}

async function testDavConnection(draft) {
  // 用 GET 探测：文件存在返回 200，尚未备份返回 404，都能证明账号可用。
  // 不使用 PROPFIND，因为 Android 的 HttpURLConnection 不支持自定义方法。
  const file = await davRequest(draft, { method: 'GET', path: draft.path });
  if (file.status === 200 || file.status === 204 || file.status === 404) return;
  throw new Error(davErrorText(file.status));
}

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
    updatedAt: Number(data.updatedAt) || 0
  };
}

/* ---------------- 云端历史版本（按天保留最近 7 份） ---------------- */

function cloudStamp(date = new Date()) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`;
}

function versionDir() {
  const i = cloud.path.lastIndexOf('/');
  return i >= 0 ? cloud.path.slice(0, i + 1) : '/';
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

async function readVersionIndex() {
  const res = await davRequest(cloud, { method: 'GET', path: versionIndexPath() });
  if (res.status === 404) return [];
  if (res.status !== 200) throw new Error(davErrorText(res.status));
  return parseVersionIndex(res.text);
}

/* 每次上传顺手写一份当天版本；同一天覆盖同一个文件，只保留最近 7 份 */
async function archiveCloudVersion(body) {
  const file = `youri-backup-${cloudStamp()}.json`;
  const res = await davRequest(cloud, {
    method: 'PUT',
    path: versionPath(file),
    body,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
  if (![200, 201, 204].includes(res.status)) return;
  const items = await readVersionIndex();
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
      await davRequest(cloud, { method: 'DELETE', path: versionPath(item.file) });
    } catch (err) {
      /* 旧版本删不掉就先留着，不影响新备份 */
    }
  }
  await davRequest(cloud, {
    method: 'PUT',
    path: versionIndexPath(),
    body: JSON.stringify({ app: 'youri', kind: 'versions', items: kept }),
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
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
    const counts = `${it.counts.events} 个日子 · ${it.counts.birthdays} 个生日 · ${it.counts.todos} 条待办`;
    return `<button class="version-row" data-act="restore-version" data-file="${esc(it.file)}">
      <span class="version-main"><b>${esc(when)}</b><small>${counts}</small></span>
      <span class="set-arrow" aria-hidden="true">›</span>
    </button>`;
  }).join('');
}

async function loadCloudVersions() {
  const host = $('#cloudVersions');
  if (!host) return;
  if (!cloud.email || cloudBusy) {
    host.hidden = true;
    return;
  }
  try {
    const items = await readVersionIndex();
    renderCloudVersions(items);
  } catch (err) {
    host.hidden = true;
  }
}

async function restoreCloudVersion(file) {
  if (cloudBusy || !cloud.email || !/^youri-backup-\d{8}\.json$/.test(file || '')) return;
  cloudBusy = true;
  cloud.lastError = '';
  renderCloudStatus();
  renderTopbar();
  let snap;
  try {
    const res = await davRequest(cloud, { method: 'GET', path: versionPath(file) });
    if (res.status !== 200) throw new Error(davErrorText(res.status));
    snap = parseCloudSnapshot(res.text);
  } catch (err) {
    cloud.lastError = err.message || '读取历史版本失败';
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
  saveCloudConfig();
  renderAll();
}

function formatSyncTime(ts) {  if (!ts) return '';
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
  if (cloudBusy) {
    title.textContent = '正在同步…';
    sub.textContent = '请稍候，不要关闭页面';
  } else if (cloud.lastError) {
    title.textContent = '同步遇到问题';
    sub.textContent = cloud.lastError;
  } else if (cloud.email) {
    title.textContent = cloud.base ? '已连接 WebDAV' : '已连接坚果云';
    const last = cloud.lastSync ? `最近备份 ${formatSyncTime(cloud.lastSync)}` : '还没有备份';
    sub.textContent = `${cloud.email} · ${last}`;
  } else {
    title.textContent = '未连接';
    sub.textContent = '填写服务器地址、账号与应用密码';
  }
  const connected = !!cloud.email;
  $('#davConnectBtn').disabled = cloudBusy;
  $('#davUploadBtn').disabled = cloudBusy || !connected;
  $('#davRestoreBtn').disabled = cloudBusy || !connected;
  $('#davDisconnectBtn').hidden = !connected;
  $('#davDisconnectBtn').disabled = cloudBusy;
}

function renderSyncSheet(fillInputs) {
  if (!syncDraft) syncDraft = { ...cloud };
  if (fillInputs) {
    $('#davBase').value = syncDraft.base || '';
    $('#davUser').value = syncDraft.email;
    $('#davPass').value = syncDraft.password;
    $('#davPath').value = syncDraft.path;
    $('#davPass').type = 'password';
    $('#passToggle').textContent = '显示';
  }
  const auto = syncDraft ? syncDraft.auto : cloud.auto;
  $('#autoRow').setAttribute('aria-checked', String(auto));
  $('#autoRow').querySelector('.switch').dataset.on = String(auto);
  renderCloudStatus();
}

function openSyncSheet() {
  syncDraft = { ...cloud };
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

function readSyncDraft() {
  if (!syncDraft) syncDraft = { ...cloud };
  syncDraft.base = $('#davBase').value.trim().replace(/\/+$/, '');
  syncDraft.email = $('#davUser').value.trim();
  syncDraft.password = $('#davPass').value;
  syncDraft.path = normalizeDavPath($('#davPath').value);
  return syncDraft;
}

function validateSyncDraft(draft) {
  if (draft.base && !/^https?:\/\/[^\s/]+/i.test(draft.base)) return '服务器地址要以 http:// 或 https:// 开头';
  if (!draft.email) return draft.base ? '请填写账号' : '请填写坚果云账号（邮箱）';
  if (!draft.base && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draft.email)) return '请填写正确的坚果云账号（邮箱）';
  if (!draft.password) return '请填写应用密码';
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
    await testDavConnection(draft);
    cloud = { ...draft, lastSync: cloud.lastSync, lastCount: cloud.lastCount, lastError: '' };
    saveCloudConfig();
    $('#davPath').value = cloud.path;
    setCloudMsg('连接成功，可以点「立即上传」开始备份', 'success');
  } catch (err) {
    cloud.lastError = err.message || '连接失败';
    setCloudMsg(cloud.lastError, 'error');
  } finally {
    cloudBusy = false;
    renderTopbar();
    renderSyncSheet(false);
  }
}

async function uploadCloud(silent = false) {
  if (cloudBusy || !cloud.email) {
    if (!silent) setCloudMsg('请先保存并测试连接', 'error');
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

    /* 覆盖前先看一眼云端：别的设备在我们上次同步后改过，就停下来问一句 */
    if (cloud.lastSync) {
      try {
        const remote = await davRequest(cloud, { method: 'GET', path: cloud.path });
        if (remote.status === 200) {
          let snap = null;
          try {
            snap = parseCloudSnapshot(remote.text);
          } catch (err) {
            snap = null;
          }
          const remoteAt = snap && snap.savedAt ? Date.parse(snap.savedAt) : 0;
          if (remoteAt && remoteAt > cloud.lastSync + 1500) {
            const when = formatSyncTime(remoteAt);
            const counts = `${snap.events.length} 个日子、${snap.birthdays.length} 个生日、${snap.todos.length} 条待办`;
            const ok = await askConfirm({
              title: '云端备份更新了',
              text: `云端有一份 ${when} 的备份（${counts}），比本机上次同步更新。\n继续上传会用本机数据覆盖它。`,
              okText: '仍然覆盖'
            });
            if (!ok) {
              cloud.lastError = '';
              setCloudMsg('已保留云端备份，本次没有上传', 'info');
              if (silent) toast('云端有更新的备份，自动上传已暂停');
              return;
            }
          }
        }
      } catch (err) {
        /* 检查失败时按正常上传走，不阻断用户 */
      }
    }

    const res = await davRequest(cloud, {
      method: 'PUT',
      path: cloud.path,
      body,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
    if (![200, 201, 204].includes(res.status)) throw new Error(davErrorText(res.status));
    cloud.lastSync = Date.now();
    cloud.lastCount = state.events.length;
    saveCloudConfig();
    try {
      await archiveCloudVersion(body);
    } catch (err) {
      /* 历史版本写失败不影响主备份 */
    }
    if (silent) {
      if (isSyncOpen()) renderCloudStatus();
    } else {
      setCloudMsg(`已备份 ${state.events.length} 个日子、${state.birthdays.length} 个生日、${state.todos.length} 条待办`, 'success');
      loadCloudVersions();
    }
  } catch (err) {
    cloud.lastError = err.message || '上传失败';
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
  if (!cloud.auto || !cloud.email) return;
  cloudPending = true;
  renderTopbar();
  if (isSyncOpen()) renderCloudStatus();
  window.clearTimeout(cloudAutoTimer);
  cloudAutoTimer = window.setTimeout(() => {
    if (!cloud.auto || !cloud.email) {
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

async function restoreCloud() {
  if (cloudBusy || !cloud.email) return;
  cloudBusy = true;
  cloud.lastError = '';
  setCloudMsg('正在读取云端备份…', 'info');
  renderCloudStatus();
  renderTopbar();
  let snap;
  try {
    const res = await davRequest(cloud, { method: 'GET', path: cloud.path });
    if (res.status === 404) {
      cloudBusy = false;
      setCloudMsg('云端还没有备份文件，请先上传一次', 'error');
      renderTopbar();
      renderCloudStatus();
      return;
    }
    if (res.status !== 200) throw new Error(davErrorText(res.status));
    snap = parseCloudSnapshot(res.text);
  } catch (err) {
    cloud.lastError = err.message || '读取失败';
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
  const ok = await askConfirm({
    title: '断开坚果云？',
    text: '本机数据会保留，只清除同步账号和自动备份设置。',
    okText: '断开'
  });
  if (!ok) return;
  window.clearTimeout(cloudAutoTimer);
  cloud = defaultCloudConfig();
  cloudBusy = false;
  cloudPending = false;
  try {
    localStorage.removeItem(CLOUD_KEY);
  } catch (err) {
    /* 忽略 */
  }
  syncDraft = { ...cloud };
  $('#davBase').value = '';
  $('#davUser').value = '';
  $('#davPass').value = '';
  $('#davPath').value = DAV_DEFAULT_PATH;
  setCloudMsg('已断开连接', 'info');
  renderSyncSheet(true);
  renderCloudVersions([]);
  renderTopbar();
}

function toggleCloudAuto() {
  if (!syncDraft) syncDraft = { ...cloud };
  syncDraft.auto = !syncDraft.auto;
  if (cloud.email) {
    cloud.auto = syncDraft.auto;
    saveCloudConfig();
    if (cloud.auto) queueAutoBackup();
    else {
      window.clearTimeout(cloudAutoTimer);
      cloudPending = false;
    }
  }
  renderSyncSheet(false);
  renderTopbar();
}

function togglePasswordVisible() {
  const input = $('#davPass');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  $('#passToggle').textContent = show ? '隐藏' : '显示';
}

