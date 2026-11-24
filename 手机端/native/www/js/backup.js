/* 优日 · 备份：JSON 导出 / 导入与日历（.ics）导出
   导出优先走系统分享或保存；没有可用入口时，把内容放进弹层让用户复制。 */

const BACKUP_APP = 'youri';
const BACKUP_VERSION = 2;
const BACKUP_MIME = 'application/json';
const ICS_MIME = 'text/calendar';

function backupStamp(date = new Date()) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`;
}

function backupFileName(ext) {
  return `youri-backup-${backupStamp()}.${ext}`;
}

function backupCountsOf(data) {
  const counts = (list) => (Array.isArray(list) ? list.length : 0);
  return {
    events: counts(data.events),
    cats: counts(data.cats),
    birthdays: counts(data.birthdays),
    todos: counts(data.todos)
  };
}

function backupCountText(counts) {
  return `${counts.events} 个日子、${counts.birthdays} 个生日、${counts.todos} 条待办`;
}

/* 与云端快照同一套结构：app / version / 四类数据 + 导出时间 */
function makeBackupPayload() {
  return {
    app: BACKUP_APP,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    counts: backupCountsOf(state),
    events: state.events,
    cats: state.cats,
    birthdays: state.birthdays,
    todos: state.todos
  };
}

/* ---------------- 保存文件 ---------------- */

async function saveTextFile(filename, text, mime) {
  const plugins = (window.Capacitor && window.Capacitor.Plugins) || {};

  /* 手机 App：写入 Documents 再交给系统分享面板 */
  if (plugins.Filesystem && plugins.Filesystem.writeFile) {
    try {
      const res = await plugins.Filesystem.writeFile({
        path: filename,
        data: text,
        directory: 'DOCUMENTS',
        encoding: 'utf8',
        recursive: true
      });
      if (plugins.Share && plugins.Share.share) {
        await plugins.Share.share({ title: filename, url: res.uri, dialogTitle: '保存或分享备份' });
        return 'shared';
      }
      toast(`已保存到 Documents/${filename}`);
      return 'saved';
    } catch (err) {
      /* 插件不可用或没有写权限时，继续尝试其他方式 */
    }
  }

  /* 系统分享（WebView / 浏览器支持 File 分享时） */
  if (navigator.canShare && typeof File === 'function') {
    try {
      const file = new File([text], filename, { type: mime });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: filename });
        return 'shared';
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return 'shared';
    }
  }

  /* 浏览器 / 支持下载的 WebView：直接触发下载 */
  try {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (err) {
    /* 交给下面的复制弹层兜底 */
  }

  if (window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform()) {
    /* 原生 WebView 没有下载入口时，至少把内容交给用户 */
    openExportLayer(filename, text, mime);
    return 'manual';
  }
  return 'download';
}

function exportBackupJson() {
  const text = JSON.stringify(makeBackupPayload(), null, 2);
  saveTextFile(backupFileName('json'), text, BACKUP_MIME).then((mode) => {
    if (mode === 'download') toast('备份文件已生成');
    if (mode === 'shared') toast('备份已交给系统保存');
  });
}

/* ---------------- 日历 .ics ---------------- */

function icsEscape(value) {
  return String(value == null ? '' : value)
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

function icsDate(dateStr) {
  const { y, m, d } = parseYmd(dateStr);
  return `${y}${pad2(m)}${pad2(d)}`;
}

function icsStamp(date = new Date()) {
  const iso = date.toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
}

/* 按 RFC 5545 折行：每行不超过 75 字节，续行以空格开头 */
function icsFold(line) {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= 75) return line;
  let out = '';
  let current = '';
  let bytes = 0;
  for (const ch of line) {
    const size = encoder.encode(ch).length;
    if (bytes + size > 73) {
      out += `${current}\r\n `;
      current = '';
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  return out + current;
}

function icsEventLine(lines, name, value) {
  lines.push(icsFold(`${name}:${value}`));
}

function icsRuleFor(ev) {
  const kind = repeatKindOf(ev);
  if (kind === 'yearly' || kind === 'lunarYearly') return 'RRULE:FREQ=YEARLY';
  if (kind === 'monthly' || kind === 'lunarMonthly') return 'RRULE:FREQ=MONTHLY';
  if (kind === 'weekly') return 'RRULE:FREQ=WEEKLY';
  if (kind === 'interval') return `RRULE:FREQ=DAILY;INTERVAL=${Math.max(1, Math.round(Number(ev.interval) || 1))}`;
  return '';
}

function icsForEvent(ev) {
  const shown = isRepeating(ev) ? eventWhen(ev) : ev.date;
  const next = dayToYmd(dayIndex(shown) + 1);
  const lines = ['BEGIN:VEVENT'];
  icsEventLine(lines, 'UID', `youri-${ev.id}@youri.app`);
  icsEventLine(lines, 'DTSTAMP', icsStamp());
  icsEventLine(lines, 'DTSTART;VALUE=DATE', icsDate(shown));
  icsEventLine(lines, 'DTEND;VALUE=DATE', icsDate(next));
  icsEventLine(lines, 'SUMMARY', icsEscape(ev.name));
  const details = [];
  if (ev.note) details.push(ev.note);
  if (isRepeating(ev)) details.push(`重复：${repeatLabel(ev)}`);
  if (repeatKindOf(ev) === 'lunarYearly') details.push('农历日期已换算为公历');
  if (ev.time) details.push(`截止时刻 ${ev.time}`);
  if (details.length) icsEventLine(lines, 'DESCRIPTION', icsEscape(details.join('\n')));
  const rule = icsRuleFor(ev);
  if (rule) lines.push(rule);
  lines.push('END:VEVENT');
  return lines;
}

function icsForBirthday(b) {
  const info = birthdayInfo(b);
  const shown = info && info.next ? info.next : b.date;
  const next = dayToYmd(dayIndex(shown) + 1);
  const age = parseYmd(shown).y - parseYmd(b.date).y;
  const lines = ['BEGIN:VEVENT'];
  icsEventLine(lines, 'UID', `youri-birthday-${b.id}@youri.app`);
  icsEventLine(lines, 'DTSTAMP', icsStamp());
  icsEventLine(lines, 'DTSTART;VALUE=DATE', icsDate(shown));
  icsEventLine(lines, 'DTEND;VALUE=DATE', icsDate(next));
  icsEventLine(lines, 'SUMMARY', icsEscape(birthTitle(b)));
  const details = [`每年重复`];
  if (age >= 1) details.push(`满 ${age} 岁`);
  if (age < 1) details.push('未满 1 岁');
  if (b.lunar) details.push('农历生日，已换算为公历日期');
  icsEventLine(lines, 'DESCRIPTION', icsEscape(details.join('\n')));
  lines.push('RRULE:FREQ=YEARLY');
  lines.push('END:VEVENT');
  return lines;
}

function makeIcsCalendar() {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//YouRi//优日//CN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:优日',
    'X-WR-TIMEZONE:Asia/Shanghai'
  ];
  state.events.forEach((ev) => {
    lines.push(...icsForEvent(ev));
  });
  state.birthdays.forEach((b) => {
    lines.push(...icsForBirthday(b));
  });
  lines.push('END:VCALENDAR');
  return `${lines.join('\r\n')}\r\n`;
}

function exportIcsCalendar() {
  if (!state.events.length && !state.birthdays.length) {
    toast('还没有可以导出的日子或生日');
    return;
  }
  const text = makeIcsCalendar();
  saveTextFile(backupFileName('ics'), text, ICS_MIME).then((mode) => {
    if (mode === 'download') toast('日历文件已生成');
    if (mode === 'shared') toast('日历文件已交给系统保存');
  });
}

/* ---------------- 复制兜底 ---------------- */

function openExportLayer(filename, text, mime) {
  const host = $('#exportLayer');
  if (!host) return;
  $('#exportTitle').textContent = filename;
  $('#exportText').value = text;
  $('#exportLayer').dataset.mime = mime || '';
  openLayer(host);
}

function closeExportLayer() {
  closeLayer($('#exportLayer'));
}

async function copyExportText() {
  const text = $('#exportText').value;
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制，可粘贴到文件或聊天里保存');
  } catch (err) {
    const area = $('#exportText');
    area.focus();
    area.select();
    try {
      document.execCommand('copy');
      toast('已复制');
    } catch (err2) {
      toast('复制失败，请长按文本手动选择');
    }
  }
}

/* ---------------- 导入 ---------------- */

function openImportPicker() {
  const input = $('#importFile');
  if (!input) return;
  input.value = '';
  input.click();
}

function parseBackupText(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error('这个文件不是有效的 JSON');
  }
  if (!data || typeof data !== 'object' || data.app !== BACKUP_APP) {
    throw new Error('这不是「优日」的备份文件');
  }
  const version = Number(data.version);
  if (!Number.isFinite(version) || version < 1 || version > BACKUP_VERSION) {
    throw new Error(`备份版本 ${data.version == null ? '未知' : data.version} 无法识别`);
  }
  if (!Array.isArray(data.events) || !Array.isArray(data.cats)) {
    throw new Error('备份文件缺少日子或分类数据');
  }
  return {
    cats: sanitizeCats(data.cats),
    events: sanitizeEvents(data.events),
    birthdays: sanitizeBirthdays(data.birthdays),
    todos: sanitizeTodos(data.todos)
  };
}

async function importBackupFile(file) {
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) {
    toast('备份文件太大了，无法导入');
    return;
  }
  let text;
  try {
    text = await file.text();
  } catch (err) {
    toast('读取文件失败');
    return;
  }
  let snap;
  try {
    snap = parseBackupText(text);
  } catch (err) {
    toast(err.message || '备份文件无法识别');
    return;
  }
  const incoming = backupCountsOf(snap);
  const local = backupCountsOf(state);
  const ok = await askConfirm({
    title: '导入这份备份？',
    text: `备份有 ${backupCountText(incoming)}。\n本机现有 ${backupCountText(local)}。\n导入会覆盖本机的日子、生日、待办和分类，覆盖后无法还原。`,
    okText: '覆盖导入'
  });
  if (!ok) {
    toast('已取消导入');
    return;
  }
  state.cats = snap.cats;
  state.events = snap.events;
  state.birthdays = snap.birthdays;
  state.todos = snap.todos;
  state.collapsed = {};
  skipNextAuto = true;
  window.clearTimeout(cloudAutoTimer);
  cloudPending = false;
  persist();
  renderAll();
  if (isSettingsOpen()) renderSettings();
  toast(`已导入 ${backupCountText(incoming)}`);
}

function isSettingsOpen() {
  const el = $('#settingsLayer');
  return !!el && !el.hidden && el.classList.contains('open');
}

/* 文件选择（WebView 的 <input type="file"> 由 Capacitor 接管，无需额外插件） */
if ($('#importFile')) {
  $('#importFile').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (file) importBackupFile(file);
  });
}
