/* 优日 · 状态与本地存储（含云端配置、通知配置） */

/* ---------------------------- 状态 ---------------------------- */

function defaultCats() {
  const lv1 = (name, color) => ({ id: uid('c_'), name, color, parent: null });
  const life = lv1('生活', '#C8553D');
  const family = lv1('家人', '#B8893B');
  const growth = lv1('成长', '#6F8B6A');
  const sub = (name, color, parent) => ({ id: uid('c_'), name, color, parent });
  return [
    life,
    family,
    growth,
    sub('生日', '#C8553D', life.id),
    sub('节日', '#B8893B', life.id),
    sub('旅行', '#4F7396', life.id),
    sub('纪念日', '#A87B93', family.id),
    sub('约定', '#8A6F4E', family.id),
    sub('里程碑', '#6F8B6A', growth.id),
    sub('目标', '#5B6B7C', growth.id)
  ];
}

/* 提醒模型：
   day → { unit:'day', n: 提前天数（0 = 当天）, time: 'HH:MM' }
   min → { unit:'min', n: 提前分钟数（0 = 到点），按截止时刻计算 }
   旧版的 { lead, time } 会在读取时自动转成 day。 */
const REMIND_DAY_MAX = 3650;
const REMIND_MIN_MAX = 10080;

function normalizeRemind(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.unit === 'min') {
    const n = Math.round(Number(value.n));
    if (!Number.isFinite(n) || n < 0 || n > REMIND_MIN_MAX) return null;
    return { unit: 'min', n, time: '' };
  }
  const n = Math.round(Number(value.unit === 'day' ? value.n : value.lead));
  if (!Number.isFinite(n) || n < 0 || n > REMIND_DAY_MAX) return null;
  return { unit: 'day', n, time: isClockTime(value.time) ? String(value.time) : '09:00' };
}

/* 事件的可选「截止时刻」，格式 HH:MM，空字符串表示未填 */
function isClockTime(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value || ''));
}

/* 一天中的分钟数转成人话：120 → 2 小时，90 → 1 小时 30 分钟 */
function remindSpan(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h && m) return `${h} 小时 ${m} 分钟`;
  return h ? `${h} 小时` : `${m} 分钟`;
}

function dayLeadLabel(n) {
  return n === 0 ? '当天' : `提前 ${n} 天`;
}

/* 保留旧名字，默认提前天数仍然只用「当天 / 提前 N 天」 */
function leadLabel(lead) {
  return dayLeadLabel(lead);
}

function remindLabel(remind) {
  if (!remind) return '';
  if (remind.unit === 'min') {
    return remind.n === 0 ? '到点提醒' : `提前 ${remindSpan(remind.n)}`;
  }
  return dayLeadLabel(remind.n);
}

function remindText(remind) {
  if (!remind) return '';
  if (remind.unit === 'min') {
    return remind.n === 0 ? '到点提醒 · 按截止时刻' : `${remindLabel(remind)} · 按截止时刻`;
  }
  return `${remindLabel(remind)} · ${remind.time}`;
}

/* 一天内的提醒按「当天 → 提前 1 → 3 → 7 天 → 自定义天 → 提前小时 → 到点」排 */
function remindOrder(a, b) {
  if (a.unit === 'day' && b.unit === 'day') return a.n - b.n;
  if (a.unit === 'day') return -1;
  if (b.unit === 'day') return 1;
  return b.n - a.n;
}

/* 一个日子 / 生日可有多条提醒，重复的「单位 + 数量」只保留一条 */
function normalizeReminds(value, legacy) {
  const list = Array.isArray(value) ? value : [];
  const out = [];
  const seen = new Set();
  list.forEach((item) => {
    const one = normalizeRemind(item);
    if (!one) return;
    const key = `${one.unit}:${one.n}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(one);
  });
  const old = normalizeRemind(legacy);
  if (!out.length && old) out.push(old);
  return out.sort(remindOrder);
}

/* 读取时兼容旧版单条提醒（remind 对象） */
function remindsOf(item) {
  if (!item) return [];
  if (Array.isArray(item.reminds)) return item.reminds;
  return item.remind ? [item.remind] : [];
}

/* 重复规则：旧数据只有 repeatYearly，读取时换算成具体规则 */
function normalizeRepeatKind(ev) {
  const kind = REPEAT_KINDS.includes(ev.repeat)
    ? ev.repeat
    : ev.repeatYearly
      ? (ev.lunar ? 'lunarYearly' : 'yearly')
      : 'once';
  if (kind === 'lunarYearly' && !normalizeLunar(ev.lunar)) return 'once';
  if (kind === 'lunarMonthly' && !lunarMonthlyDay(ev)) return 'once';
  return kind;
}

function normalizeEvent(ev) {
  const order = ev.order == null ? null : Number(ev.order);
  const time = isClockTime(ev.time) ? String(ev.time) : '';
  /* 分钟级提醒要按截止时刻计算，没有时刻的旧数据直接丢弃，避免存下永远不会响的提醒 */
  const reminds = normalizeReminds(ev.reminds, ev.remind).filter((r) => r.unit !== 'min' || time);
  const repeat = normalizeRepeatKind(ev);
  const lunar = normalizeLunar(ev.lunar);
  const interval = Math.min(REMIND_DAY_MAX, Math.max(1, Math.round(Number(ev.interval)) || 30));
  const lunarDay = repeat === 'lunarMonthly' ? lunarMonthlyDay(ev) : null;
  return {
    id: ev.id || uid('e_'),
    name: String(ev.name || '').slice(0, 24),
    date: ev.date,
    time,
    lunar: repeat === 'lunarMonthly' ? null : lunar,
    lunarDay,
    cat1: ev.cat1 || null,
    cat2: ev.cat2 || null,
    repeat,
    /* 兼容旧字段与旧云端快照；重复规则以 repeat 为准 */
    repeatYearly: repeat === 'yearly' || repeat === 'lunarYearly',
    interval,
    note: String(ev.note || '').slice(0, 140),
    remind: reminds[0] || null,
    reminds,
    order: Number.isFinite(order) ? order : null,
    createdAt: ev.createdAt || Date.now()
  };
}

function normalizeBirthday(b) {
  const reminds = normalizeReminds(b.reminds, b.remind);
  const thisYear = Number(todayStr().slice(0, 4));
  const birthYear = Number(b.birthYear);
  return {
    id: b.id || uid('b_'),
    name: String(b.name || '').slice(0, 20),
    date: b.date,
    lunar: normalizeLunar(b.lunar),
    birthYear: Number.isInteger(birthYear) && birthYear >= 1900 && birthYear <= thisYear ? birthYear : null,
    remind: reminds[0] || null,
    reminds,
    createdAt: b.createdAt || Date.now()
  };
}

function normalizeTodo(t) {
  const done = !!t.done;
  const due = /^\d{4}-\d{2}-\d{2}$/.test(t.due || '') ? t.due : '';
  return {
    id: t.id || uid('t_'),
    text: String(t.text || '').slice(0, 80),
    done,
    pinned: !done && !!t.pinned,
    due,
    remind: !!due && !!t.remind,
    order: Number.isFinite(Number(t.order)) ? Number(t.order) : Number(t.createdAt) || 0,
    createdAt: t.createdAt || Date.now(),
    doneAt: done ? Number(t.doneAt) || Date.now() : 0
  };
}

function sanitizeCats(list) {
  const cats = (Array.isArray(list) ? list : [])
    .filter((c) => c && c.id && c.name)
    .map((c) => ({
      id: c.id,
      name: String(c.name).slice(0, 8),
      color: /^#[0-9a-fA-F]{6}$/.test(c.color || '') ? c.color : PALETTE[0],
      parent: c.parent || null
    }));
  const roots = new Set(cats.filter((c) => !c.parent).map((c) => c.id));
  return cats.filter((c) => !c.parent || roots.has(c.parent));
}

function sanitizeEvents(list) {
  return (Array.isArray(list) ? list : [])
    .filter((e) => e && e.name && /^\d{4}-\d{2}-\d{2}$/.test(e.date || ''))
    .map(normalizeEvent);
}

function sanitizeBirthdays(list) {
  return (Array.isArray(list) ? list : [])
    .filter((b) => b && b.name && /^\d{4}-\d{2}-\d{2}$/.test(b.date || ''))
    .map(normalizeBirthday);
}

function sanitizeTodos(list) {
  return (Array.isArray(list) ? list : [])
    .filter((t) => t && t.text)
    .map(normalizeTodo);
}

function loadState() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
  } catch (err) {
    saved = null;
  }
  if (!saved || !Array.isArray(saved.events) || !Array.isArray(saved.cats)) {
    return { v: 1, cats: defaultCats(), events: [], birthdays: [], todos: [], collapsed: {}, homeMode: 'cat', updatedAt: 0 };
  }
  return {
    v: 1,
    cats: sanitizeCats(saved.cats),
    events: sanitizeEvents(saved.events),
    birthdays: sanitizeBirthdays(saved.birthdays),
    todos: sanitizeTodos(saved.todos),
    collapsed: saved.collapsed && typeof saved.collapsed === 'object' ? saved.collapsed : {},
    homeMode: saved.homeMode === 'time' ? 'time' : 'cat',
    updatedAt: Number(saved.updatedAt) || 0
  };
}

const params = new URLSearchParams(location.search);
const DEMO = params.has('demo');

function defaultNotifyConfig() {
  return { enabled: false, defaultLead: 1, defaultTime: '09:00' };
}

function loadNotifyConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem(NOTIFY_KEY) || 'null');
    if (saved) {
      return {
        enabled: !!saved.enabled,
        defaultLead: REMIND_LEADS.includes(Number(saved.defaultLead)) ? Number(saved.defaultLead) : 1,
        defaultTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(saved.defaultTime || '')) ? String(saved.defaultTime) : '09:00'
      };
    }
  } catch (err) {
    /* 配置损坏时回退默认值 */
  }
  return defaultNotifyConfig();
}

let notify = loadNotifyConfig();

/* 外观与更新偏好：主题、字号、自动检查更新。
   theme：auto（跟随系统）/ light / dark；font：normal / large。
   单独存一个键，不进快照——换机时跟随新机器的习惯更自然。 */
const UI_KEY = 'youri.ui.v1';
const THEME_MODES = ['auto', 'light', 'dark'];
const FONT_SIZES = ['normal', 'large'];

function loadUiConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem(UI_KEY) || 'null');
    if (saved) {
      return {
        theme: THEME_MODES.includes(saved.theme) ? saved.theme : 'auto',
        font: FONT_SIZES.includes(saved.font) ? saved.font : 'normal',
        autoCheckUpdate: saved.autoCheckUpdate !== false
      };
    }
  } catch (err) {
    /* 配置损坏时用默认值 */
  }
  return { theme: 'auto', font: 'normal', autoCheckUpdate: true };
}

let ui = loadUiConfig();

function saveUiConfig() {
  if (DEMO) return;
  try {
    localStorage.setItem(UI_KEY, JSON.stringify(ui));
  } catch (err) {
    /* 存储写不进去时只在本次会话生效 */
  }
}

/* 原生侧（Android）上报的系统深色状态；null 表示还没拿到，退回媒体查询 */
let nativeDark = null;

function systemPrefersDark() {
  if (nativeDark !== null) return nativeDark;
  if (window.YouriTheme && typeof window.YouriTheme.isDark === 'function') {
    try {
      const value = window.YouriTheme.isDark();
      if (typeof value === 'boolean') {
        nativeDark = value;
        return value;
      }
    } catch (err) {
      /* 原生接口异常时退回媒体查询 */
    }
  }
  try {
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  } catch (err) {
    return false;
  }
}

/* 原生在系统深浅色切换时回调：Activity 声明了 uiMode 的 configChanges 不会重建，
   WebView 的 prefers-color-scheme 不会自己刷新，只能由原生推过来 */
function setSystemDark(dark) {
  nativeDark = !!dark;
  applyUi();
}

if (typeof window !== 'undefined') window.YouriSystemTheme = setSystemDark;

function resolvedTheme() {
  if (ui.theme === 'dark' || ui.theme === 'light') return ui.theme;
  return systemPrefersDark() ? 'dark' : 'light';
}

/* 把主题与字号写到 <html>，同时同步 theme-color 和原生状态栏（Android 提供 JS 接口时） */
function applyUi() {
  const theme = resolvedTheme();
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.dataset.font = ui.font;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#15120E' : '#F6F2EB');
  if (window.YouriTheme && typeof window.YouriTheme.setDark === 'function') {
    try {
      window.YouriTheme.setDark(theme === 'dark');
    } catch (err) {
      /* 原生接口异常时界面仍然按网页主题显示 */
    }
  }
}

function setThemeMode(mode) {
  if (!THEME_MODES.includes(mode)) return;
  ui.theme = mode;
  saveUiConfig();
  applyUi();
}

function setFontSize(size) {
  if (!FONT_SIZES.includes(size)) return;
  ui.font = size;
  saveUiConfig();
  applyUi();
}

function setAutoCheckUpdate(on) {
  ui.autoCheckUpdate = !!on;
  saveUiConfig();
}

applyUi();

if (window.matchMedia) {
  const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const onSchemeChange = () => {
    if (ui.theme === 'auto') applyUi();
  };
  if (darkQuery.addEventListener) darkQuery.addEventListener('change', onSchemeChange);
  else if (darkQuery.addListener) darkQuery.addListener(onSchemeChange);
}

function demoState() {
  const s = { v: 1, cats: defaultCats(), events: [], birthdays: [], todos: [], collapsed: {}, homeMode: 'cat' };
  const catId = (name) => {
    const hit = s.cats.find((c) => c.name === name);
    return hit ? hit.id : null;
  };
  const offsetDate = (n) => {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() + n);
    return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
  };
  const lunarDate = (lunar, fallback) => {
    const hit = nextLunarOccurrence(lunar);
    return hit ? hit.date : fallback;
  };
  const add = (name, offset, c1, c2, opt = {}) => {
    const repeat = opt.repeat || 'once';
    s.events.push({
      id: uid('e_'),
      name,
      date: opt.lunar ? lunarDate(opt.lunar, offsetDate(offset)) : offsetDate(offset),
      time: opt.time || '',
      lunar: opt.lunar || null,
      lunarDay: repeat === 'lunarMonthly' ? opt.lunarDay || null : null,
      cat1: catId(c1),
      cat2: c2 ? catId(c2) : null,
      repeat,
      interval: opt.interval || 30,
      note: opt.note || '',
      remind: opt.remind || null,
      reminds: opt.remind ? [opt.remind] : opt.reminds || [],
      createdAt: Date.now()
    });
  };
  add('小满的生日', 12, '生活', '生日', { repeat: 'yearly', note: '记得提前订花，晚上回家吃饭', remind: { unit: 'day', n: 1, time: '09:00' } });
  add('我们的纪念日', 26, '家人', '纪念日', { repeat: 'yearly', note: '第七年', remind: { unit: 'day', n: 3, time: '20:00' } });
  add('去看海', 5, '生活', '旅行', { note: '高铁 09:12，带相机', remind: { unit: 'day', n: 0, time: '07:30' }, time: '09:12' });
  add('中秋团圆', 0, '生活', '节日', { repeat: 'lunarYearly', note: '记得买月饼', lunar: { m: 8, d: 15, leap: false } });
  add('还信用卡', 9, '生活', '', { repeat: 'monthly', note: '每月 10 号前还清', remind: { unit: 'day', n: 1, time: '09:00' } });
  add('每周复盘', 3, '成长', '目标', { repeat: 'weekly', note: '周日晚上十分钟' });
  add('考研初试', 61, '成长', '目标', {});
  add('搬进新家', -40, '生活', '', { note: '那天下了小雨' });
  add('毕业典礼', -380, '成长', '里程碑', {});
  add('第一次看雪山', -800, '生活', '旅行', {});
  const birth = (name, date, remind = null, lunar = null, birthYear = null) =>
    s.birthdays.push({
      id: uid('b_'),
      name,
      date: lunar ? lunarDate(lunar, date) : date,
      lunar,
      birthYear,
      remind,
      reminds: remind ? [remind] : [],
      createdAt: Date.now()
    });
  birth('小满', '1996-11-02', { unit: 'day', n: 1, time: '09:00' }, null, 1996);
  birth('妈妈', '1971-12-18', { unit: 'day', n: 3, time: '20:00' }, { m: 12, d: 8, leap: false }, 1971);
  birth('阿哲', '1998-03-09', null, null, 1998);
  const todo = (text, done = false, ago = 0) =>
    s.todos.push({ id: uid('t_'), text, done, createdAt: Date.now() - (ago + 3600000) * 3, doneAt: done ? Date.now() - ago : 0 });
  todo('给相机充电', false, 1);
  todo('买一束桔梗', false, 0);
  todo('预约体检', false, 0);
  todo('把照片导出来', true, 86400000);
  todo('交电费', true, 86400000 * 2);
  return s;
}

let state = DEMO ? demoState() : loadState();

/* 保存状态。
   skipCloud：折叠、排序等纯展示状态不必上传快照；
   skipNotify：待办、分类等不影响提醒计划的数据不必重排通知。
   两者互不影响，避免原本「跳过云备份」连提醒重排也一起跳过的隐性问题。 */
function persist(options = {}) {
  if (DEMO) return;
  try {
    state.updatedAt = Date.now();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    toast('保存失败，存储空间不足');
  }
  if (!options.skipCloud) queueAutoBackup();
  if (!options.skipNotify) queueReminderSync();
}

