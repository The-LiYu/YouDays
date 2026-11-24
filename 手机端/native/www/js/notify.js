/* 优日 · 系统通知与提醒排期 */

/* ---------------------------- 系统通知 ---------------------------- */

function localNotifications() {
  const plugins = window.Capacitor && window.Capacitor.Plugins;
  return (plugins && plugins.LocalNotifications) || null;
}

function notificationSupported() {
  return !!localNotifications();
}

let notifPerm = 'unknown';
let exactPerm = 'unknown';
let notifBusy = false;
let notifTimer = 0;

function saveNotifyConfig() {
  if (DEMO) return;
  try {
    localStorage.setItem(NOTIFY_KEY, JSON.stringify(notify));
  } catch (err) {
    /* 忽略存储失败 */
  }
}

async function checkNotificationPermission() {
  const LN = localNotifications();
  if (!LN) {
    notifPerm = 'unsupported';
    exactPerm = 'unsupported';
    return notifPerm;
  }
  try {
    const res = await LN.checkPermissions();
    notifPerm = (res && res.display) || 'prompt';
  } catch (err) {
    notifPerm = 'unknown';
  }
  if (notifPerm === 'granted') {
    try {
      const ex = await LN.checkExactNotificationSetting();
      exactPerm = (ex && ex.exact_alarm) || 'unknown';
    } catch (err) {
      exactPerm = 'unknown';
    }
  }
  return notifPerm;
}

async function ensureNotificationChannel() {
  const LN = localNotifications();
  if (!LN) return;
  try {
    await LN.createChannel({
      id: REMIND_CHANNEL,
      name: '日子提醒',
      description: '生日与纪念日提醒',
      importance: 4,
      visibility: 1,
      vibration: true
    });
  } catch (err) {
    /* 渠道已存在或系统不支持 */
  }
}

async function requestNotificationPermission() {
  const LN = localNotifications();
  if (!LN) {
    setNotifyMsg('网页预览无法申请系统通知，请在手机 App 中使用。', 'error');
    return false;
  }
  notifBusy = true;
  renderRemindSheet();
  try {
    const res = await LN.requestPermissions();
    notifPerm = (res && res.display) || 'denied';
    if (notifPerm === 'granted') {
      try {
        const ex = await LN.checkExactNotificationSetting();
        exactPerm = (ex && ex.exact_alarm) || 'unknown';
      } catch (err) {
        exactPerm = 'unknown';
      }
      await ensureNotificationChannel();
      setNotifyMsg('通知权限已开启', 'success');
    } else {
      setNotifyMsg('还没有获得通知权限，请在系统设置中允许「优日」发送通知', 'error');
    }
  } catch (err) {
    notifPerm = 'denied';
    setNotifyMsg(err.message || '开启通知权限失败', 'error');
  }
  notifBusy = false;
  renderRemindSheet();
  renderTopbar();
  if (editor) renderRemindChips();
  return notifPerm === 'granted';
}

/* 一条提醒对应的触发时间：天数按当天往前推，分钟数按截止时刻往前推 */
function reminderAt(dateStr, remind, deadline) {
  const { y, m, d } = parseYmd(dateStr);
  if (remind.unit === 'min') {
    if (!isClockTime(deadline)) return NaN;
    const [hh, mm] = deadline.split(':').map(Number);
    return new Date(y, m - 1, d, hh, mm, 0, 0).getTime() - remind.n * 60000;
  }
  const [hh, mm] = remind.time.split(':').map(Number);
  return new Date(y, m - 1, d - remind.n, hh, mm, 0, 0).getTime();
}

function reminderBody(remind, dateStr, deadline) {
  const { m, d } = parseYmd(dateStr);
  if (remind.unit === 'min') {
    if (remind.n === 0) return `到点了 · ${deadline}`;
    return `还有 ${remindSpan(remind.n)} · ${deadline}`;
  }
  return remind.n === 0 ? `就是今天 · ${m}月${d}日` : `还有 ${remind.n} 天 · ${m}月${d}日`;
}

/* 计算接下来要发的提醒（纯函数，方便测试）
   重复日子排接下来两次；单次日子的提醒已经过去就跳过。
   reminderPlanAll 返回完整计划，reminderPlan 只取系统最多能排的前 100 条。 */
const REMIND_LIMIT = 100;

function reminderPlanAll() {
  const now = Date.now();
  const plan = [];
  const push = (title, dateStr, remind, deadline, extra) => {
    const at = reminderAt(dateStr, remind, deadline);
    if (!Number.isFinite(at) || at <= now + 5000) return;
    plan.push({ title, body: reminderBody(remind, dateStr, deadline), at, date: dateStr, extra });
  };
  const addFor = (item, title, deadline, extra) => {
    const reminds = remindsOf(item);
    if (!reminds.length) return;
    const first = nextOccurrenceDate(item);
    const after = nextOccurrenceDate(item, dayToYmd(dayIndex(first) + 1));
    reminds.forEach((remind) => {
      if (remind.unit === 'min' && !isClockTime(deadline)) return;
      push(title, first, remind, deadline, extra);
      push(title, after, remind, deadline, extra);
    });
  };

  state.events.forEach((ev) => {
    const extra = { kind: 'event', id: ev.id };
    if (!isRepeating(ev)) {
      if (diffFromToday(ev.date) < 0) return;
      remindsOf(ev).forEach((remind) => {
        if (remind.unit === 'min' && !isClockTime(ev.time)) return;
        push(ev.name, ev.date, remind, ev.time, extra);
      });
      return;
    }
    addFor(ev, ev.name, ev.time, extra);
  });

  state.birthdays.forEach((b) => {
    addFor({ ...b, repeat: b.lunar ? 'lunarYearly' : 'yearly' }, birthTitle(b), '', { kind: 'birthday', id: b.id });
  });

  /* 待办：只安排还没完成、且打开了「当天提醒」的截止日 */
  state.todos.forEach((t) => {
    if (t.done || !t.due || !t.remind) return;
    push(t.text, t.due, { unit: 'day', n: 0, time: notify.time || '09:00' }, '', { kind: 'todo', id: t.id });
  });

  return plan.sort((a, b) => a.at - b.at);
}

function reminderPlan() {
  return reminderPlanAll().slice(0, REMIND_LIMIT);
}

async function cancelScheduledReminders() {
  const LN = localNotifications();
  if (!LN) return;
  try {
    const pending = await LN.getPending();
    const list = (pending.notifications || []).map((n) => ({ id: n.id }));
    if (list.length) await LN.cancel({ notifications: list });
  } catch (err) {
    /* 取消失败时忽略 */
  }
}

async function refreshReminders() {
  const LN = localNotifications();
  if (!LN) return;
  if (notifPerm === 'unknown') await checkNotificationPermission();
  if (!notify.enabled) {
    await cancelScheduledReminders();
    return;
  }
  if (notifPerm !== 'granted') return;

  notifBusy = true;
  renderRemindSheet();
  try {
    await ensureNotificationChannel();
    const plan = reminderPlan();
    await cancelScheduledReminders();
    if (plan.length) {
      const exact = exactPerm !== 'denied';
      await LN.schedule({
        notifications: plan.map((p, i) => ({
          id: i + 1,
          title: p.title,
          body: p.body,
          extra: p.extra || {},
          channelId: REMIND_CHANNEL,
          schedule: { at: new Date(p.at), allowWhileIdle: true, isExactNotification: exact }
        }))
      });
    }
    const dropped = reminderPlanAll().length - plan.length;
    setNotifyMsg(
      plan.length
        ? `已安排 ${plan.length} / ${REMIND_LIMIT} 条提醒${dropped > 0 ? `，${dropped} 条超出上限` : ''}`
        : '暂时没有需要提醒的日子',
      dropped > 0 ? 'error' : 'info'
    );
  } catch (err) {
    setNotifyMsg(err.message || '安排提醒失败', 'error');
  }
  notifBusy = false;
  renderRemindSheet();
  renderTopbar();
}

function queueReminderSync() {
  if (DEMO) return;
  window.clearTimeout(notifTimer);
  notifTimer = window.setTimeout(() => {
    if (notify.enabled) refreshReminders();
  }, 1400);
}

async function setNotifyEnabled(next) {
  if (notifBusy) return;
  if (next) {
    if (notifPerm !== 'granted') {
      const ok = await requestNotificationPermission();
      if (!ok) {
        renderRemindSheet();
        return;
      }
    }
    notify.enabled = true;
    saveNotifyConfig();
    await refreshReminders();
    setNotifyMsg('提醒已开启', 'success');
  } else {
    notify.enabled = false;
    saveNotifyConfig();
    await cancelScheduledReminders();
    setNotifyMsg('已关闭所有提醒', 'info');
  }
  renderRemindSheet();
  renderTopbar();
}

function setNotifyDefaultTime(value) {
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value || '')) ? String(value) : '09:00';
  notify.defaultTime = time;
  saveNotifyConfig();
}

function setNotifyDefaultLead(lead) {
  if (!REMIND_LEADS.includes(lead)) return;
  notify.defaultLead = lead;
  saveNotifyConfig();
  renderNotifyLeads();
}

async function sendTestNotification() {
  const LN = localNotifications();
  if (!LN) {
    setNotifyMsg('网页预览无法发送系统通知，请安装 APK 后测试。', 'error');
    return;
  }
  if (notifPerm !== 'granted') {
    const ok = await requestNotificationPermission();
    if (!ok) return;
  }
  notifBusy = true;
  renderRemindSheet();
  try {
    await ensureNotificationChannel();
    await LN.schedule({
      notifications: [{
        id: 9999,
        title: '优日提醒测试',
        body: '看到这条通知，说明提醒已经生效。',
        channelId: REMIND_CHANNEL,
        schedule: {
          at: new Date(Date.now() + 5000),
          allowWhileIdle: true,
          isExactNotification: exactPerm !== 'denied'
        }
      }]
    });
    setNotifyMsg('测试通知会在 5 秒后出现，可以回到桌面查看。', 'success');
  } catch (err) {
    setNotifyMsg(err.message || '发送测试通知失败', 'error');
  }
  notifBusy = false;
  renderRemindSheet();
}

async function openExactAlarmSettings() {
  const LN = localNotifications();
  if (!LN) return;
  try {
    await LN.changeExactNotificationSetting();
  } catch (err) {
    setNotifyMsg('无法打开系统设置，请手动到「设置 → 应用 → 优日」中允许闹钟与提醒。', 'error');
  }
}

function isRemindOpen() {
  const el = $('#remindLayer');
  return !!el && !el.hidden && el.classList.contains('open');
}

function setNotifyMsg(text, tone = 'info') {
  const el = $('#notifyMsg');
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

function notifyStatusInfo() {
  if (!notificationSupported()) {
    return { state: 'off', title: '网页预览', sub: '系统通知只在手机 App 中生效' };
  }
  if (notifBusy) return { state: 'busy', title: '正在设置…', sub: '请稍候' };
  if (notifPerm === 'granted') {
    if (notify.enabled) {
      const count = reminderPlan().length;
      const total = reminderPlanAll().length;
      return {
        state: 'on',
        title: '提醒已开启',
        sub: count
          ? `已安排 ${count} / ${REMIND_LIMIT} 条提醒${total > count ? `，${total - count} 条超出上限` : ''}`
          : '暂时没有需要提醒的日子'
      };
    }
    return { state: 'off', title: '通知权限已开启', sub: '打开下面的开关开始提醒' };
  }
  if (notifPerm === 'denied') {
    return { state: 'error', title: '通知权限未开启', sub: '请在系统设置中允许优日发送通知' };
  }
  return { state: 'off', title: '未开启通知权限', sub: '点上面的按钮授权即可' };
}

/* 提醒页的计划摘要：已安排多少条、100 条上限之外被丢掉的是哪些 */
function renderPlanSummary() {
  const el = $('#notifPlan');
  if (!el) return;
  const all = reminderPlanAll();
  if (!all.length) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.hidden = false;
  const shown = Math.min(all.length, REMIND_LIMIT);
  const dropped = all.length - shown;
  let html = `<div class="plan-line"><b>已安排 ${shown} / ${REMIND_LIMIT} 条</b><span>计划共 ${all.length} 条</span></div>`;
  if (dropped > 0) {
    const list = all.slice(REMIND_LIMIT, REMIND_LIMIT + 6);
    html += `<p class="plan-warn">系统最多只排 ${REMIND_LIMIT} 条，下面这些不会被提醒，可以精简它们的提醒或先关掉一些日子：</p>
      <div class="plan-list">${list.map((p) => `<span>${esc(p.title)} · ${shortDate(p.date)}</span>`).join('')}</div>`;
  }
  el.innerHTML = html;
}

function renderNotifyLeads() {  const host = $('#notifyLeads');
  if (!host) return;
  host.innerHTML = REMIND_LEADS.map(
    (lead) => `<button class="chip${lead === notify.defaultLead ? ' on' : ''}" style="--c:#C8553D" data-act="pick-notify-lead" data-lead="${lead}" aria-pressed="${lead === notify.defaultLead}">${leadLabel(lead)}</button>`
  ).join('');
}

function renderRemindSheet(fillInputs) {
  const host = $('#remindLayer');
  if (!host) return;
  const status = notifyStatusInfo();
  $('#notifStatus').dataset.state = status.state;
  $('#notifStatusTitle').textContent = status.title;
  $('#notifStatusSub').textContent = status.sub;

  const supported = notificationSupported();
  $('#notifPermBtn').hidden = !supported || notifPerm === 'granted';
  $('#notifPermBtn').disabled = notifBusy;
  $('#notifyRow').setAttribute('aria-checked', String(!!notify.enabled));
  $('#notifyRow').querySelector('.switch').dataset.on = String(!!notify.enabled);
  $('#notifyRow').classList.toggle('locked', !supported);
  if (fillInputs) $('#notifyTime').value = notify.defaultTime;
  $('#notifyTime').disabled = !supported || notifBusy;
  renderNotifyLeads();
  $('#notifyLeads').querySelectorAll('.chip').forEach((chip) => {
    chip.disabled = !supported || notifBusy;
  });
  $('#exactWarn').hidden = !(supported && notifPerm === 'granted' && exactPerm === 'denied');
  $('#testNotifBtn').disabled = notifBusy || !supported;
  renderPlanSummary();
}

function openRemindSheet() {
  setNotifyMsg('');
  renderRemindSheet(true);
  openLayer($('#remindLayer'));
  checkNotificationPermission().then(() => renderRemindSheet(false));
}

function closeRemindSheet() {
  closeLayer($('#remindLayer'));
  blurActive();
}

/* 启动时检查权限并恢复提醒；由 app.js 在所有模块加载完成后调用 */
async function initNotify() {
  await checkNotificationPermission();
  if (notify.enabled && notifPerm === 'granted') {
    await ensureNotificationChannel();
    await refreshReminders();
  }
  renderTopbar();
}

