/* 优日 · 应用更新：检测 GitHub Release、自动下载 APK 并交给原生安装 */

const GITHUB_ACCELERATOR_PREFIXES = [
  'https://gh-proxy.com/',
  'https://gh-proxy.org/',
  'https://ghproxy.icu/',
  'https://xsadwsd.kdns.fr/'
];
const UPDATE_API_PATH = 'https://api.github.com/repos/The-LiYu/YouDays/releases/latest';

function acceleratedGitHubUrl(value, prefix = GITHUB_ACCELERATOR_PREFIXES[0]) {
  const url = new URL(String(value || ''));
  if (url.origin !== 'https://github.com') throw new Error('GitHub 下载地址无效');
  return `${prefix}${url.href}`;
}

async function fetchLatestRelease() {
  let lastError = null;
  for (const prefix of GITHUB_ACCELERATOR_PREFIXES) {
    try {
      const res = await httpRequest(`${prefix}${UPDATE_API_PATH}`, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'YouDays-Android'
        }
      });
      if (res.status !== 200) {
        lastError = new Error(res.status === 403 || res.status === 429 ? '检查太频繁，请稍后再试' : `检查失败（HTTP ${res.status}）`);
        continue;
      }
      let data = null;
      try {
        data = JSON.parse(res.text);
      } catch (err) {
        lastError = new Error('更新信息格式不正确');
        continue;
      }
      if (!parseUpdateVersion(data && data.tag_name)) {
        lastError = new Error('更新信息格式不正确');
        continue;
      }
      return { data, prefix };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('所有加速站都无法访问');
}

let updateInfo = null;
let updateCurrentVersion = '';
let updateCheckState = 'idle'; // idle | checking | latest | available | error
let updateDownloadState = 'idle'; // idle | downloading | done | error
let updateDownloadPercent = 0;
let updateDownloadDone = 0;
let updateDownloadTotal = 0;
let updateInstallMsg = '';
let updateInstallTone = '';
let updatePendingInstall = '';
let updateAutoStarted = false;
let updateDownloadIndex = 0;

function updateBridge() {
  return window.YouriUpdate || null;
}

function updateNativeSupported() {
  return !!updateBridge();
}

function parseUpdateVersion(value) {
  const match = String(value || '').trim().replace(/^v/i, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)];
}

function compareUpdateVersions(a, b) {
  const x = Array.isArray(a) ? a : parseUpdateVersion(a) || [0, 0, 0];
  const y = Array.isArray(b) ? b : parseUpdateVersion(b) || [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    if ((x[i] || 0) > (y[i] || 0)) return 1;
    if ((x[i] || 0) < (y[i] || 0)) return -1;
  }
  return 0;
}

async function currentUpdateVersion() {
  const App = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App;
  if (App && App.getInfo) {
    try {
      const info = await App.getInfo();
      if (info && info.appVersion) return String(info.appVersion);
    } catch (err) {
      /* 原生读不到版本时用网页内置版本 */
    }
  }
  return String(APP_VERSION || '');
}

function formatUpdateBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  if (n > 0) return `${n} B`;
  return '';
}

function updateSettingsHint() {
  if (updateCheckState === 'checking') return '正在检查…';
  if (updateCheckState === 'available' && updateInfo) {
    if (updateDownloadState === 'downloading') {
      return updateDownloadTotal > 0
        ? `正在下载 v${updateInfo.version} ${updateDownloadPercent}%`
        : `正在下载 v${updateInfo.version}…`;
    }
    if (updateDownloadState === 'done') return `新版本 v${updateInfo.version} 已下载`;
    if (updateDownloadState === 'error') return `新版本 v${updateInfo.version} 下载失败，点此重试`;
    return `发现新版本 v${updateInfo.version}`;
  }
  if (updateCheckState === 'latest') return '已是最新版本';
  if (updateCheckState === 'error') return '检查失败，点此重试';
  if (ui.autoCheckUpdate === false) return '自动检查已关闭，可手动检查';
  return '自动通过加速站检查更新';
}

function isUpdateLayerOpen() {
  const el = $('#updateLayer');
  return !!el && !el.hidden && el.classList.contains('open');
}

function paintUpdateLayer() {
  const layer = $('#updateLayer');
  if (!layer || !updateInfo) return;
  const native = updateNativeSupported();
  const title = $('#updateTitle');
  const sub = $('#updateSub');
  const meta = $('#updateMeta');
  const notes = $('#updateNotes');
  const progress = $('#updateProgress');
  const bar = $('#updateBar');
  const progressText = $('#updateProgressText');
  const msg = $('#updateMsg');
  const installBtn = $('#updateInstallBtn');
  const downloadBtn = $('#updateDownloadBtn');

  if (title) title.textContent = `发现新版本 v${updateInfo.version}`;
  if (sub) sub.textContent = `当前版本 v${updateCurrentVersion || APP_VERSION}`;
  if (meta) {
    const parts = [
      `<span>当前 v${esc(updateCurrentVersion || APP_VERSION)}</span>`,
      `<span>最新 v${esc(updateInfo.version)}</span>`
    ];
    if (updateInfo.size) parts.push(`<span>${esc(formatUpdateBytes(updateInfo.size))}</span>`);
    meta.innerHTML = parts.join('');
  }
  if (notes) notes.textContent = updateInfo.body || '本次更新包含一些改进。';

  if (progress && bar && progressText) {
    if (updateDownloadState === 'idle') {
      progress.hidden = true;
    } else {
      progress.hidden = false;
      const pct = updateDownloadState === 'done' ? 100 : Math.max(0, Math.min(100, updateDownloadPercent));
      bar.style.width = `${pct}%`;
      if (updateDownloadState === 'downloading') {
        const total = updateDownloadTotal || updateInfo.size || 0;
        progressText.textContent =
          total > 0
            ? `正在下载 ${pct}%（${formatUpdateBytes(updateDownloadDone)} / ${formatUpdateBytes(total)}）`
            : `正在下载… ${formatUpdateBytes(updateDownloadDone)}`;
      } else if (updateDownloadState === 'done') {
        const size = updateDownloadDone || updateInfo.size || 0;
        progressText.textContent = size ? `下载完成（${formatUpdateBytes(size)}），点击下方按钮安装` : '下载完成，点击下方按钮安装';
      } else {
        progressText.textContent = '下载未完成，可以重试';
      }
    }
  }

  if (msg) {
    if (updateInstallMsg) {
      msg.hidden = false;
      msg.textContent = updateInstallMsg;
      msg.dataset.tone = updateInstallTone || 'error';
    } else {
      msg.hidden = true;
      msg.textContent = '';
      msg.dataset.tone = '';
    }
  }

  if (installBtn && downloadBtn) {
    if (!native) {
      installBtn.hidden = true;
      downloadBtn.hidden = false;
      downloadBtn.textContent = '前往加速站下载';
    } else {
      installBtn.hidden = updateDownloadState !== 'done';
      installBtn.disabled = false;
      downloadBtn.hidden = updateDownloadState !== 'error';
      downloadBtn.textContent = '重新下载';
    }
  }
}

function openUpdateLayer() {
  const layer = $('#updateLayer');
  if (!layer || !updateInfo) return;
  paintUpdateLayer();
  openLayer(layer);
  if (updateDownloadState === 'idle' && updateNativeSupported()) startUpdateDownload();
}

function closeUpdateLayer() {
  const layer = $('#updateLayer');
  if (layer) closeLayer(layer);
}

function onUpdateAutoOpen() {
  if (!updateNativeSupported() || updateAutoStarted || ui.autoCheckUpdate === false) return;
  updateAutoStarted = true;
  window.setTimeout(() => {
    if (layerStack.length) return;
    checkForUpdate({ manual: false });
  }, 1200);
}

async function checkForUpdate(options = {}) {
  const manual = !!options.manual;
  if (updateCheckState === 'checking') {
    if (manual) toast('正在检查更新…');
    return null;
  }
  updateCheckState = 'checking';
  if (manual) renderSettings();
  try {
    const release = await fetchLatestRelease();
    const data = release.data;
    const latest = parseUpdateVersion(data && data.tag_name);
    if (!latest) throw new Error('更新信息格式不正确');
    const currentRaw = await currentUpdateVersion();
    const current = parseUpdateVersion(currentRaw) || [0, 0, 0];
    updateCurrentVersion = currentRaw;
    const latestVersion = `${latest[0]}.${latest[1]}.${latest[2]}`;
    if (compareUpdateVersions(latest, current) <= 0) {
      updateInfo = null;
      updateCheckState = 'latest';
      updateDownloadState = 'idle';
      updateInstallMsg = '';
      renderSettings();
      if (manual) toast(`当前已是最新版本 v${currentRaw}`);
      return null;
    }
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const targetName = `YouDays-${latestVersion}.apk`;
    const asset =
      assets.find((item) => item && item.name === targetName) ||
      assets.find((item) => item && /\.apk$/i.test(String(item.name || '')) && /^YouDays-/i.test(String(item.name || ''))) ||
      assets.find((item) => item && /\.apk$/i.test(String(item.name || '')));
    if (!asset || !asset.browser_download_url) throw new Error('新版本还没有上传安装包');
    const fileName = /^[A-Za-z0-9._-]+\.apk$/.test(String(asset.name || '')) ? String(asset.name) : targetName;
    updateInfo = {
      version: latestVersion,
      tag: String(data.tag_name || ''),
      body: String(data.body || ''),
      htmlUrl: acceleratedGitHubUrl(data.html_url || 'https://github.com/The-LiYu/YouDays/releases/latest', release.prefix),
      apkUrls: [release.prefix, ...GITHUB_ACCELERATOR_PREFIXES.filter((prefix) => prefix !== release.prefix)]
        .map((prefix) => acceleratedGitHubUrl(asset.browser_download_url, prefix)),
      size: Number(asset.size) || 0,
      fileName
    };
    updateCheckState = 'available';
    updateDownloadState = 'idle';
    updateDownloadPercent = 0;
    updateDownloadDone = 0;
    updateDownloadTotal = updateInfo.size;
    updateDownloadIndex = 0;
    updateInstallMsg = '';
    updateInstallTone = '';
    const native = updateBridge();
    if (native && native.isDownloaded && native.isDownloaded(fileName)) {
      updateDownloadState = 'done';
      updateDownloadPercent = 100;
      updateDownloadDone = updateInfo.size;
    }
    renderSettings();
    openUpdateLayer();
    return updateInfo;
  } catch (err) {
    const message = err && err.message ? err.message : '检查更新失败';
    if (manual) {
      updateCheckState = 'error';
      renderSettings();
      toast(`检查更新失败：${message}`);
    } else {
      updateCheckState = 'idle';
    }
    return null;
  }
}

function startUpdateDownload() {
  if (!updateInfo || updateDownloadState === 'downloading') return;
  const native = updateBridge();
  if (!native) {
    window.open(updateInfo.htmlUrl, '_blank', 'noopener');
    return;
  }
  startUpdateDownloadFrom(0);
}

function startUpdateDownloadFrom(index) {
  const native = updateBridge();
  if (!native || !updateInfo) return;
  updateDownloadIndex = index;
  updateDownloadState = 'downloading';
  updateDownloadPercent = 0;
  updateDownloadDone = 0;
  updateDownloadTotal = updateInfo.size || 0;
  updateInstallMsg = '';
  if (index > 0) updateInstallMsg = `正在切换备用加速站（${index + 1}/${updateInfo.apkUrls.length}）`;
  updateInstallTone = '';
  updatePendingInstall = '';
  paintUpdateLayer();
  if ($('#settingsLayer') && !$('#settingsLayer').hidden) {
    const hint = $('#settingsUpdateHint');
    if (hint && typeof updateSettingsHint === 'function') hint.textContent = updateSettingsHint();
  }
  try {
    native.download(updateInfo.apkUrls[index], updateInfo.fileName);
  } catch (err) {
    retryUpdateDownload(err && err.message ? err.message : '无法开始下载');
  }
}

function retryUpdateDownload(message) {
  const nextIndex = updateDownloadIndex + 1;
  if (updateInfo && nextIndex < updateInfo.apkUrls.length) {
    startUpdateDownloadFrom(nextIndex);
    return;
  }
  updateDownloadState = 'error';
  updateInstallMsg = `下载失败：${message || '无法开始下载'}`;
  updateInstallTone = 'error';
  paintUpdateLayer();
  if ($('#settingsLayer') && !$('#settingsLayer').hidden) {
    const hint = $('#settingsUpdateHint');
    if (hint && typeof updateSettingsHint === 'function') hint.textContent = updateSettingsHint();
  }
}

function installUpdate() {
  if (!updateInfo) return;
  const native = updateBridge();
  if (!native) {
    window.open(updateInfo.htmlUrl, '_blank', 'noopener');
    return;
  }
  if (updateDownloadState !== 'done') {
    toast('更新还没有下载完成');
    return;
  }
  if (native.canInstall && !native.canInstall()) {
    updatePendingInstall = updateInfo.fileName;
    updateInstallMsg = '请在系统设置里允许「优日」安装未知来源应用，返回后会自动继续安装';
    updateInstallTone = 'error';
    paintUpdateLayer();
    if (native.requestInstallPermission) native.requestInstallPermission();
    return;
  }
  const result = native.installApk ? native.installApk(updateInfo.fileName) : 'unavailable';
  if (result === 'permission') {
    updatePendingInstall = updateInfo.fileName;
    updateInstallMsg = '请在系统设置里允许「优日」安装未知来源应用，返回后会自动继续安装';
    updateInstallTone = 'error';
    paintUpdateLayer();
    if (native.requestInstallPermission) native.requestInstallPermission();
    return;
  }
  if (result === 'missing') {
    updateDownloadState = 'idle';
    updateInstallMsg = '安装包已不存在，正在重新下载';
    updateInstallTone = 'error';
    paintUpdateLayer();
    startUpdateDownload();
    return;
  }
  if (result !== 'ok') {
    updateInstallMsg = `无法打开安装界面（${result}）`;
    updateInstallTone = 'error';
    paintUpdateLayer();
    return;
  }
  updateInstallMsg = '';
  updateInstallTone = '';
  paintUpdateLayer();
}

function onUpdateResume() {
  if (!updatePendingInstall || !updateInfo || updateDownloadState !== 'done') {
    if (isUpdateLayerOpen()) paintUpdateLayer();
    return;
  }
  const native = updateBridge();
  if (!native) return;
  if (native.canInstall && !native.canInstall()) return;
  const fileName = updatePendingInstall;
  updatePendingInstall = '';
  const result = native.installApk ? native.installApk(fileName) : 'unavailable';
  if (result !== 'ok') {
    updateInstallMsg = result === 'missing' ? '安装包已不存在，请重新下载' : `无法打开安装界面（${result}）`;
    updateInstallTone = 'error';
    paintUpdateLayer();
    return;
  }
  updateInstallMsg = '';
  updateInstallTone = '';
  paintUpdateLayer();
}

window.YouriUpdateEvent = function YouriUpdateEvent(type, payload) {
  if (!updateInfo || !payload || payload.fileName !== updateInfo.fileName) return;
  if (type === 'progress') {
    const done = Number(payload.downloaded) || 0;
    const total = Number(payload.total) || updateDownloadTotal || updateInfo.size || 0;
    updateDownloadState = 'downloading';
    updateDownloadDone = done;
    updateDownloadTotal = total;
    updateDownloadPercent = total > 0 ? Math.round(Math.min(100, (done * 100) / total)) : 0;
    paintUpdateLayer();
    const hint = $('#settingsUpdateHint');
    if (hint && $('#settingsLayer') && !$('#settingsLayer').hidden) hint.textContent = updateSettingsHint();
    return;
  }
  if (type === 'complete') {
    updateDownloadState = 'done';
    updateDownloadPercent = 100;
    updateDownloadDone = Number(payload.size) || updateDownloadTotal || updateInfo.size || 0;
    if (updateDownloadDone) updateInfo.size = updateDownloadDone;
    updateInstallMsg = '';
    updateInstallTone = '';
    updatePendingInstall = '';
    paintUpdateLayer();
    if ($('#settingsLayer') && !$('#settingsLayer').hidden) {
      const hint = $('#settingsUpdateHint');
      if (hint) hint.textContent = updateSettingsHint();
    }
    if (!isUpdateLayerOpen()) toast('更新已下载，可在设置里安装');
    return;
  }
  if (type === 'error') {
    retryUpdateDownload(String(payload.message || '下载更新失败'));
    return;
  }
  if (type === 'install_error') {
    updateInstallMsg = `无法打开安装界面：${payload.message || '请重试'}`;
    updateInstallTone = 'error';
    paintUpdateLayer();
  }
};
