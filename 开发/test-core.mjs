import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

/* 优日 · 纯函数断言
   不引测试框架：把 core / store / notify 三个模块放进一个 vm 上下文里跑，
   用 node:assert 逐条断言，最后打印 JSON 结果，失败时能看到具体用例。
   运行：node 开发/test-core.mjs */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WWW = path.join(ROOT, '手机端', 'native', 'www');
const MODULES = ['js/core.js', 'js/store.js', 'js/notify.js'];

const noop = () => {};

const memory = new Map();
const localStorageStub = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
  clear: () => memory.clear()
};

const classListStub = { add: noop, remove: noop, toggle: noop, contains: () => false };

const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  URLSearchParams,
  navigator: {},
  location: { search: '' },
  localStorage: localStorageStub,
  document: {
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
    createElement: () => ({
      style: {},
      dataset: {},
      classList: classListStub,
      appendChild: noop,
      setAttribute: noop,
      addEventListener: noop
    }),
    body: { classList: classListStub },
    documentElement: { classList: classListStub, dataset: {}, setAttribute: noop }
  },
  window: {
    setTimeout,
    clearTimeout,
    addEventListener: noop,
    Capacitor: null,
    matchMedia: () => ({ matches: false, addEventListener: noop, addListener: noop })
  }
};
sandbox.globalThis = sandbox;
sandbox.self = sandbox;

const context = vm.createContext(sandbox);

const source = `
${MODULES.map((file) => fs.readFileSync(path.join(WWW, file), 'utf8')).join('\n;\n')}
;
globalThis.__youri = {
  nextRepeatDate,
  occurrenceOnOrAfter,
  nextOccurrenceDate,
  dayIndex,
  dayToYmd,
  todayStr,
  ymd,
  safeDate,
  daysInMonth,
  diffFromToday,
  repeatKindOf,
  repeatLabel,
  isRepeating,
  normalizeEvent,
  normalizeTodo,
  normalizeBirthday,
  normalizeReminds,
  remindsOf,
  lunarFromDayIndex,
  lunarToDayIndex,
  lunarInYear,
  lunarLeapMonth,
  lunarMonthDays,
  lunarLabelOf,
  lunarOfDate,
  nextLunarOccurrenceFrom,
  nextLunarMonthlyFrom,
  reminderPlan,
  reminderPlanAll,
  REMIND_LIMIT,
  LUNAR_START,
  LUNAR_END,
  LUNAR_BASE_DAY,
  LUNAR_YEAR_OFFSET,
  getState: () => state,
  setState: (next) => {
    state = next;
  }
};`;

vm.runInContext(source, context, { filename: 'youri-www-bundle.js' });

const Y = sandbox.__youri;
const TODAY = Y.todayStr();
const OFFSET = (days) => Y.dayToYmd(Y.dayIndex(TODAY) + days);

/* ---------------------------- 断言清单 ---------------------------- */

const cases = [];
function test(name, fn) {
  try {
    fn();
    cases.push({ name, ok: true });
  } catch (err) {
    cases.push({ name, ok: false, error: String(err && err.message ? err.message : err).split('\n')[0] });
  }
}

function emptyState(events = [], birthdays = [], todos = []) {
  return { v: 1, cats: [], events, birthdays, todos, collapsed: {}, homeMode: 'cat', updatedAt: 0 };
}

const ev = (data) => Y.normalizeEvent({ createdAt: 1, ...data });
/* vm 上下文里的对象原型与主线程不同，deepEqual 前先转成纯 JSON */
const plain = (value) => JSON.parse(JSON.stringify(value));

/* 日期 / 重复规则 */
test('date: 2 月 29 日在平年落到 2 月 28 日', () => {
  assert.equal(Y.safeDate(2027, 2, 29), '2027-02-28');
  assert.equal(Y.safeDate(2028, 2, 29), '2028-02-29');
  assert.equal(Y.safeDate(2026, 4, 31), '2026-04-30');
});

test('yearly: 2/29 每年重复，平年按 2/28、闰年按 2/29', () => {
  const leapDay = ev({ name: '闰日', date: '2020-02-29', repeat: 'yearly' });
  assert.equal(Y.dayToYmd(Y.occurrenceOnOrAfter(leapDay, Y.dayIndex('2027-01-01'))), '2027-02-28');
  assert.equal(Y.dayToYmd(Y.occurrenceOnOrAfter(leapDay, Y.dayIndex('2028-01-01'))), '2028-02-29');
});

test('yearly: 已经过去的日子仍然算到下一次', () => {
  const old = ev({ name: '老日子', date: '1996-11-02', repeat: 'yearly' });
  const next = Y.nextOccurrenceDate(old, '2026-11-24');
  assert.equal(next, '2027-11-02');
});

test('nextRepeatDate: 生日保持月日不变且不早于今天', () => {
  const next = Y.nextRepeatDate({ date: '1996-11-02' });
  assert.equal(next.slice(5), '11-02');
  assert.ok(Y.dayIndex(next) >= Y.dayIndex(TODAY));
  const feb = Y.nextRepeatDate({ date: '1996-02-29' });
  assert.ok(['02-28', '02-29'].includes(feb.slice(5)));
});

test('monthly: 31 号在小月按月末，大月回到 31 号', () => {
  const bill = ev({ name: '账单', date: '2026-01-31', repeat: 'monthly' });
  assert.equal(Y.dayToYmd(Y.occurrenceOnOrAfter(bill, Y.dayIndex('2026-02-05'))), '2026-02-28');
  assert.equal(Y.dayToYmd(Y.occurrenceOnOrAfter(bill, Y.dayIndex('2026-03-05'))), '2026-03-31');
  assert.equal(Y.dayToYmd(Y.occurrenceOnOrAfter(bill, Y.dayIndex('2026-04-05'))), '2026-04-30');
});

test('weekly: 每 7 天滚动，结果不早于起点', () => {
  const base = OFFSET(-30);
  const weekly = ev({ name: '每周复盘', date: base, repeat: 'weekly' });
  const next = Y.nextOccurrenceDate(weekly);
  assert.equal((Y.dayIndex(next) - Y.dayIndex(base)) % 7, 0);
  assert.ok(Y.diffFromToday(next) >= 0);
});

test('interval: 每 N 天从选中日期起算', () => {
  const base = OFFSET(-30);
  const days = ev({ name: '头七', date: base, repeat: 'interval', interval: 100 });
  const next = Y.nextOccurrenceDate(days);
  assert.equal(Y.dayIndex(next) - Y.dayIndex(base), 100);
  assert.ok(Y.diffFromToday(next) >= 0);
  const one = ev({ name: '间隔 1 天', date: OFFSET(-2), repeat: 'interval', interval: 1 });
  assert.equal(Y.diffFromToday(Y.nextOccurrenceDate(one)), 0);
});

test('lunarMonthly: 每月农历初几滚动到下一次', () => {
  const base = OFFSET(-60);
  const monthly = ev({ name: '农历十五', date: base, repeat: 'lunarMonthly', lunarDay: 15 });
  const next = Y.nextOccurrenceDate(monthly);
  const lunar = Y.lunarOfDate(next);
  assert.equal(lunar.d, 15);
  assert.ok(!lunar.leap);
});

/* 农历 */
test('lunar: 公历 ↔ 农历 往返一致（1901 正月初一 / 2026 中秋）', () => {
  assert.deepEqual(plain(Y.lunarFromDayIndex(Y.dayIndex('1901-02-19'))), { ly: 1901, m: 1, d: 1, leap: false });
  assert.deepEqual(plain(Y.lunarOfDate('2026-09-25')), { ly: 2026, m: 8, d: 15, leap: false });
  assert.equal(Y.dayToYmd(Y.lunarToDayIndex(2026, 8, 15, false)), '2026-09-25');
  assert.equal(Y.lunarLabelOf('2026-09-25'), '八月十五');
});

test('lunar: 闰月缺失的年份按同月普通月计算', () => {
  const year = [2026, 2027, 2028, 2029, 2030].find((y) => Y.lunarLeapMonth(y) !== 1);
  assert.ok(year, '示例年份里应当存在没有闰正月的年份');
  const normal = Y.lunarInYear({ m: 1, d: 1, leap: false }, year);
  const leap = Y.lunarInYear({ m: 1, d: 1, leap: true }, year);
  assert.equal(leap.date, normal.date);
  const leapMonth = Y.lunarLeapMonth(year);
  if (leapMonth) {
    const real = Y.lunarInYear({ m: leapMonth, d: 1, leap: true }, year);
    const plain = Y.lunarInYear({ m: leapMonth, d: 1, leap: false }, year);
    assert.notEqual(real.date, plain.date, '有闰月的年份，闰月与普通月应该是不同的两天');
  }
});

test('lunar: 范围边界外返回 null / NaN，不伪造日期', () => {
  const total = Y.LUNAR_YEAR_OFFSET[Y.LUNAR_YEAR_OFFSET.length - 1];
  const last = Y.LUNAR_BASE_DAY + total;
  assert.equal(Y.lunarFromDayIndex(Y.LUNAR_BASE_DAY - 1), null);
  assert.equal(Y.lunarFromDayIndex(last), null);
  const inside = Y.lunarFromDayIndex(last - 1);
  assert.ok(inside && inside.ly === Y.LUNAR_END, '最后一天应该落在农历 2100 年');
  assert.ok(Number.isNaN(Y.lunarToDayIndex(Y.LUNAR_START - 1, 1, 1)));
  assert.ok(Number.isNaN(Y.lunarToDayIndex(Y.LUNAR_END + 1, 1, 1)));
  assert.equal(Y.lunarLabelOf('1901-02-18'), '');
});

test('lunar: 每年农历超出 2100 时返回 null（调用方需退回公历）', () => {
  const total = Y.LUNAR_YEAR_OFFSET[Y.LUNAR_YEAR_OFFSET.length - 1];
  const lastIdx = Y.LUNAR_BASE_DAY + total - 1;
  assert.equal(Y.nextLunarOccurrenceFrom({ m: 1, d: 1, leap: false }, lastIdx), null);
  const ok = Y.nextLunarOccurrenceFrom({ m: 12, d: 1, leap: false }, Y.dayIndex('2026-06-01'));
  assert.ok(ok && ok.date, '范围内应该能算出下一次腊月初一');
  const lunar = Y.lunarOfDate(ok.date);
  assert.equal(lunar.m, 12);
  assert.equal(lunar.d, 1);
});

/* 提醒计划 */
test('remind: 过去的一次性事件不再安排提醒', () => {
  Y.setState(emptyState([
    ev({ id: 'e_past', name: '过去', date: '2020-01-01', reminds: [{ unit: 'day', n: 0, time: '09:00' }] })
  ]));
  assert.equal(Y.reminderPlanAll().length, 0);
});

test('remind: 重复事件排接下来两次', () => {
  Y.setState(emptyState([
    ev({ id: 'e_weekly', name: '每周', date: OFFSET(-3), repeat: 'weekly', reminds: [{ unit: 'day', n: 0, time: '09:00' }] })
  ]));
  const plan = Y.reminderPlanAll().filter((p) => p.title === '每周');
  assert.equal(plan.length, 2);
  assert.ok(plan.every((p) => p.at > Date.now()));
});

test('remind: 100 条上限，按时间取最早的 100 条', () => {
  const base = Y.dayIndex(TODAY) + 40;
  const events = [];
  for (let i = 0; i < 60; i += 1) {
    events.push(ev({
      id: `e_${i}`,
      name: `日子 ${i}`,
      date: Y.dayToYmd(base + i),
      reminds: [
        { unit: 'day', n: 0, time: '09:00' },
        { unit: 'day', n: 1, time: '09:00' }
      ]
    }));
  }
  Y.setState(emptyState(events));
  const all = Y.reminderPlanAll();
  const shown = Y.reminderPlan();
  assert.equal(all.length, 120);
  assert.equal(shown.length, Y.REMIND_LIMIT);
  assert.equal(Y.REMIND_LIMIT, 100);
  assert.deepEqual(shown.map((p) => p.at), all.slice(0, 100).map((p) => p.at));
  assert.ok(all.every((p, i) => i === 0 || p.at >= all[i - 1].at), '计划应按时间升序');
});

test('remind: 待办只安排未完成且有截止日的当天提醒', () => {
  const due = OFFSET(3);
  Y.setState(emptyState([], [], [
    Y.normalizeTodo({ id: 't1', text: '买牛奶', due, remind: true, createdAt: 1 }),
    Y.normalizeTodo({ id: 't2', text: '已完成', due, remind: true, done: true, doneAt: 1, createdAt: 1 }),
    Y.normalizeTodo({ id: 't3', text: '没开提醒', due, remind: false, createdAt: 1 })
  ]));
  const plan = Y.reminderPlanAll().filter((p) => p.extra && p.extra.kind === 'todo');
  assert.equal(plan.length, 1);
  assert.equal(plan[0].extra.id, 't1');
  assert.equal(plan[0].date, due);
});

/* 数据兼容 */
test('normalize: 分钟级提醒缺少截止时刻时被丢弃', () => {
  const withTime = ev({ name: '有时刻', date: TODAY, time: '18:00', reminds: [{ unit: 'min', n: 30 }] });
  assert.equal(withTime.reminds.length, 1);
  assert.equal(withTime.reminds[0].unit, 'min');
  const noTime = ev({ name: '没时刻', date: TODAY, time: '', reminds: [{ unit: 'min', n: 30 }] });
  assert.deepEqual(plain(noTime.reminds), []);
});

test('normalize: 旧字段 repeatYearly / lunar 换算成 repeat', () => {
  const legacy = ev({ name: '旧日子', date: '2020-05-01', repeatYearly: true });
  assert.equal(legacy.repeat, 'yearly');
  assert.equal(Y.repeatKindOf(legacy), 'yearly');
  assert.equal(Y.repeatLabel(legacy), '每年');
  const lunarLegacy = ev({ name: '旧农历', date: '2020-05-01', repeatYearly: true, lunar: { m: 5, d: 5 } });
  assert.equal(lunarLegacy.repeat, 'lunarYearly');
  assert.equal(Y.repeatLabel(lunarLegacy), '每年农历');
});

test('normalize: 生日出生年份只接受 1900–今年', () => {
  assert.equal(Y.normalizeBirthday({ name: '妈妈', date: '1971-12-18', birthYear: 1971 }).birthYear, 1971);
  assert.equal(Y.normalizeBirthday({ name: '妈妈', date: '1971-12-18', birthYear: 1800 }).birthYear, null);
  const thisYear = Number(TODAY.slice(0, 4));
  assert.equal(Y.normalizeBirthday({ name: '今年', date: `${thisYear}-01-01`, birthYear: thisYear + 1 }).birthYear, null);
});

/* ---------------------------- 结果输出 ---------------------------- */

const failed = cases.filter((c) => !c.ok);
console.log(JSON.stringify({
  total: cases.length,
  passed: cases.length - failed.length,
  failed: failed.length,
  failures: failed,
  today: TODAY,
  cases: cases.map((c) => (c.ok ? `✓ ${c.name}` : `✗ ${c.name} → ${c.error}`))
}, null, 2));

if (failed.length) process.exitCode = 1;
