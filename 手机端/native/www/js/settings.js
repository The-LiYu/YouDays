/* 优日 · 设置页（外观、版本、隐私、备份入口、提醒与同步入口） */

let settingsVersion = '';

const THEME_OPTIONS = [
  { value: 'auto', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' }
];

const FONT_OPTIONS = [
  { value: 'normal', label: '标准' },
  { value: 'large', label: '大号' }
];

function renderAppearance() {
  const themeHost = $('#themeChips');
  if (themeHost) {
    themeHost.innerHTML = THEME_OPTIONS.map(
      (opt) => `<button type="button" class="chip${ui.theme === opt.value ? ' on' : ''}" data-act="pick-theme" data-theme="${opt.value}" aria-pressed="${ui.theme === opt.value}">${opt.label}</button>`
    ).join('');
  }
  const fontHost = $('#fontChips');
  if (fontHost) {
    fontHost.innerHTML = FONT_OPTIONS.map(
      (opt) => `<button type="button" class="chip${ui.font === opt.value ? ' on' : ''}" data-act="pick-font" data-font="${opt.value}" aria-pressed="${ui.font === opt.value}">${opt.label}</button>`
    ).join('');
  }
}

function settingsVersionText() {
  return settingsVersion || APP_VERSION;
}

function renderSettings() {
  const version = settingsVersionText();
  renderAppearance();
  const head = $('#settingsVersion');
  if (head) head.textContent = `优日 ${version}`;
  const value = $('#settingsVersionValue');
  if (value) value.textContent = version;

  const hint = $('#settingsBackupHint');
  if (hint) {
    hint.textContent = `${state.events.length} 个日子 · ${state.birthdays.length} 个生日 · ${state.todos.length} 条待办`;
  }
  const notifyHint = $('#settingsNotifyHint');
  if (notifyHint) {
    if (!notificationSupported()) notifyHint.textContent = '网页预览不会发送通知';
    else if (notify.enabled && notifPerm === 'granted') notifyHint.textContent = `已开启 · 已安排 ${reminderPlan().length} / ${REMIND_LIMIT} 条`;
    else if (notifPerm === 'granted') notifyHint.textContent = '已获得权限，尚未开启';
    else notifyHint.textContent = '未开启';
  }
  const autoUpdateRow = $('#autoUpdateRow');
  if (autoUpdateRow) {
    const on = ui.autoCheckUpdate !== false;
    autoUpdateRow.setAttribute('aria-checked', String(on));
    const sw = autoUpdateRow.querySelector('.switch');
    if (sw) sw.dataset.on = String(on);
  }
  const updateHint = $('#settingsUpdateHint');
  if (updateHint && typeof updateSettingsHint === 'function') updateHint.textContent = updateSettingsHint();
  const syncHint = $('#settingsSyncHint');
  if (syncHint) {
    if (isConnected()) {
      const last = cloud.lastSync ? ` · 最近备份 ${formatSyncTime(cloud.lastSync)}` : ' · 还没有备份';
      syncHint.textContent = `${connectedLabel()} · ${syncAccount()}${last}`;
    } else {
      syncHint.textContent = '未连接（可用自建服务器或 WebDAV）';
    }
  }
}

function openSettingsSheet() {
  settingsVersion = APP_VERSION;
  renderSettings();
  openLayer($('#settingsLayer'));
  const App = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App;
  if (App && App.getInfo) {
    App.getInfo()
      .then((info) => {
        if (info && info.appVersion) {
          settingsVersion = String(info.appVersion);
          renderSettings();
        }
      })
      .catch(() => {
        /* 读不到原生版本号时沿用构建注入的版本 */
      });
  }
}

function closeSettingsSheet() {
  closeLayer($('#settingsLayer'));
}
