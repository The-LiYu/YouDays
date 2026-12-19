/* 优日 · 视图、弹层与各页面渲染 */

/* ---------------------------- 视图与弹层 ---------------------------- */

let view = 'home';
let sorting = false;
const layerStack = [];
let currentDetailId = null;
let editor = null;
let catDraft = null;
let confirmResolver = null;
let toastTimer = 0;
let toastHandler = null;

function syncLock() {
  document.body.classList.toggle('locked', layerStack.length > 0);
}

function hideToast() {
  const el = $('#toast');
  if (!el) return;
  window.clearTimeout(toastTimer);
  el.classList.remove('show');
  toastHandler = null;
}

/* 普通提示 1.9 秒；带「撤销」的提示留 5 秒，方便误删后马上恢复 */
function showToast(message, actionLabel, handler, ttl) {
  const el = $('#toast');
  if (!el) return;
  const text = el.querySelector('.toast-text') || el;
  const action = el.querySelector('.toast-act');
  text.textContent = message;
  toastHandler = typeof handler === 'function' ? handler : null;
  if (action) {
    action.hidden = !toastHandler;
    action.onclick = null;
    if (toastHandler) {
      action.textContent = actionLabel || '撤销';
      action.onclick = (event) => {
        event.stopPropagation();
        const fn = toastHandler;
        hideToast();
        if (fn) fn();
      };
    }
  }
  el.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(hideToast, ttl || 1900);
}

function toast(message) {
  showToast(message, '', null, 1900);
}

function toastUndo(message, handler) {
  showToast(message, '撤销', handler, 5000);
}

function openLayer(el) {
  el.hidden = false;
  void el.offsetWidth;
  el.classList.add('open');
  const i = layerStack.indexOf(el);
  if (i > -1) layerStack.splice(i, 1);
  layerStack.push(el);
  syncLock();
}

function closeLayer(el) {
  el.classList.remove('open');
  const i = layerStack.indexOf(el);
  if (i > -1) layerStack.splice(i, 1);
  syncLock();
  window.setTimeout(() => {
    if (!el.classList.contains('open') && !layerStack.includes(el)) el.hidden = true;
  }, 280);
}

function blurActive() {
  if (document.activeElement && typeof document.activeElement.blur === 'function') {
    document.activeElement.blur();
  }
}

function switchView(next) {
  if (!VIEW_IDS[next]) next = 'home';
  if (next === view) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  if (sorting && next !== 'home') {
    sorting = false;
    renderHome();
  }
  view = next;
  Object.keys(VIEW_IDS).forEach((key) => {
    $(VIEW_IDS[key]).hidden = key !== next;
  });
  $$('.tab').forEach((btn) => btn.setAttribute('aria-selected', String(btn.dataset.view === next)));
  $('#fabNew').setAttribute(
    'aria-label',
    next === 'birth' ? '新建生日' : next === 'todo' ? '添加待办' : next === 'cats' ? '新建分类' : '新建日子'
  );
  renderTopbar();
  window.scrollTo(0, 0);
}

const VIEW_IDS = { home: '#viewHome', birth: '#viewBirth', todo: '#viewTodo', cats: '#viewCats' };

/* 首页的搜索词只存在本次会话，切换页面保留；分类 / 时间视图共用同一个筛选结果 */
let homeQuery = '';

function homeModeNow() {
  return state.homeMode === 'time' ? 'time' : 'cat';
}

/* ---------------------------- 首页渲染 ---------------------------- */

function isCollapsed(key) {
  return !!state.collapsed[key];
}

function catPathOf(ev) {
  const c1 = state.cats.find((c) => c.id === ev.cat1 && !c.parent);
  if (!c1) return { text: '未分类', color: '#B3A897' };
  const c2 = ev.cat2 ? state.cats.find((c) => c.id === ev.cat2 && c.parent === c1.id) : null;
  return { text: c2 ? `${c1.name} / ${c2.name}` : c1.name, color: c2 ? c2.color : c1.color };
}

/* 首页筛选：搜索时只保留匹配的日子，分类 / 时间两种视图共用 */
function matchesHomeQuery(ev, query) {
  if (!query) return true;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const when = eventWhen(ev);
  const hay = [
    ev.name,
    ev.note || '',
    catPathOf(ev).text,
    ev.date,
    shortDate(ev.date),
    shortDate(when),
    lunarMarkOf(ev, when),
    repeatLabel(ev)
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

function homeSource() {
  const query = homeQuery.trim();
  return query ? state.events.filter((ev) => matchesHomeQuery(ev, query)) : state.events;
}

function buildGroups() {
  const source = homeSource();
  /* 排序模式按手动 order，普通浏览一律按天数升序 */
  const sorter = sorting ? sortManual : sortByDays;
  const lv1 = state.cats.filter((c) => !c.parent);
  const groups = [];
  lv1.forEach((cat) => {
    const all = source.filter((e) => e.cat1 === cat.id);
    if (!all.length) return;
    const own = all.filter((e) => !state.cats.some((c) => c.id === e.cat2 && c.parent === cat.id)).sort(sorter);
    const subs = state.cats
      .filter((c) => c.parent === cat.id)
      .map((sub) => ({ cat: sub, events: all.filter((e) => e.cat2 === sub.id).sort(sorter) }))
      .filter((sub) => sub.events.length);
    groups.push({ cat, key: `g:${cat.id}`, own, subs, events: all });
  });
  const validLv1 = new Set(lv1.map((c) => c.id));
  const uncat = source.filter((e) => !validLv1.has(e.cat1)).sort(sorter);
  if (uncat.length) groups.push({ cat: null, key: 'g:uncat', own: uncat, subs: [], events: uncat });
  return groups;
}

function heroPick() {
  const items = state.events.map((ev) => ({ ev, info: infoOf(ev) }));
  if (!items.length) return null;
  const todays = items.filter((it) => it.info.kind === 'today');
  if (todays.length) return { ...todays[0], todayCount: todays.length };
  const upcoming = items.filter((it) => it.info.kind === 'count').sort((a, b) => a.info.days - b.info.days);
  if (upcoming.length) return upcoming[0];
  const past = items.filter((it) => it.info.kind === 'past').sort((a, b) => a.info.days - b.info.days);
  return past[0] || null;
}

function heroHTML() {
  const pick = heroPick();
  if (!pick) return '';
  const { ev, info } = pick;
  const path = catPathOf(ev);
  const isToday = info.kind === 'today';
  const multiToday = pick.todayCount > 1;
  const eyebrow = isToday
    ? multiToday
      ? `今天 · ${pick.todayCount} 个日子`
      : '就是今天'
    : info.kind === 'count'
      ? '下一个日子'
      : '最近的纪念';
  const chip = isRepeating(ev) ? repeatLabel(ev) : path.text;
  const numHTML = isToday
    ? '<div class="hero-count is-today"><b>今天</b></div>'
    : `<div class="hero-count"><b>${info.days}</b><span>${info.kind === 'count' ? '天后' : '天前'}</span></div>`;
  const when = eventWhen(ev);
  const lunarMark = lunarMarkOf(ev, when);
  const meta = lunarMark
    ? `${lunarMark} · ${shortDate(when)} · ${path.text}`
    : isRepeating(ev) ? `${repeatLabel(ev)} · ${shortDate(when)} · ${path.text}` : `${shortDate(ev.date)} · ${path.text}`;
  const act = multiToday ? 'open-today' : 'open-event';
  return `<div class="hero" role="button" tabindex="0" data-act="${act}" data-id="${ev.id}">
    <div class="hero-top">
      <span class="hero-eyebrow">${eyebrow}</span>
      <span class="hero-chip">${esc(chip)}</span>
    </div>
    <div class="hero-body">
      <div class="hero-info">
        <h2 class="hero-name">${esc(ev.name)}</h2>
        <p class="hero-meta">${esc(meta)}</p>
      </div>
      ${numHTML}
    </div>
    <div class="hero-foot">
      <span>${fullDateWeek(when)}${isRepeating(ev) ? ` · ${repeatLabel(ev)}重复` : ''}</span>
      <span class="arrow">${multiToday ? `查看这 ${pick.todayCount} 个 ›` : '查看 ›'}</span>
    </div>
  </div>`;
}

function sortArrowsHTML(kind, id, first, last) {
  const arrow = (dir, path, label, disabled) => `<button class="sort-btn" data-act="move-${kind}" data-id="${id}" data-dir="${dir}" aria-label="${label}"${disabled ? ' disabled' : ''}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>
    </button>`;
  return `<span class="sort-btns">${arrow(-1, 'm6 14.5 6-6 6 6', '上移', first)}${arrow(1, 'm6 9.5 6 6 6-6', '下移', last)}</span>`;
}

function eventMetaText(ev) {
  const when = eventWhen(ev);
  const lunarMark = lunarMarkOf(ev, when);
  if (isRepeating(ev)) {
    return lunarMark
      ? `${lunarMark} · ${shortDate(when)} · ${repeatLabel(ev)}`
      : `${shortDate(when)} · ${repeatLabel(ev)}`;
  }
  if (lunarMark) return `${lunarMark} · ${fullDate(when)} · 周${WEEK_CN[weekdayOf(when)]}`;
  return `${fullDate(ev.date)} · 周${WEEK_CN[weekdayOf(ev.date)]}`;
}

function eventHTML(ev, sortMeta, extraMeta) {
  const info = infoOf(ev);
  const meta = eventMetaText(ev);
  const metaText = extraMeta ? `${meta} · ${esc(extraMeta)}` : meta;
  let countHTML;
  if (info.kind === 'today') {
    countHTML = '<div class="event-count today"><span class="n">今天</span></div>';
  } else if (info.kind === 'count') {
    countHTML = `<div class="event-count"><span class="n">${info.days}</span><span class="u">天后</span></div>`;
  } else {
    countHTML = `<div class="event-count past"><span class="n">${info.days}</span><span class="u">天前</span></div>`;
  }
  const rule = isRepeating(ev) ? `<span class="tag">${repeatLabel(ev)}</span>` : '';
  const body = `<div class="event-main">
      <div class="event-name"><span>${esc(ev.name)}</span>${rule}${remindsOf(ev).length ? ICONS.bellMini : ''}</div>
      <div class="event-meta">${metaText}</div>
    </div>
    ${countHTML}`;
  if (sortMeta) {
    return `<div class="event sorting" data-id="${ev.id}">${body}${sortArrowsHTML('event', ev.id, sortMeta.first, sortMeta.last)}</div>`;
  }
  /* 行本身向左平移，右侧垫着「编辑 / 删除」；sorting 行不参与左滑，免得和长按拖拽抢手势 */
  return `<div class="event-swipe" data-id="${ev.id}">
    <div class="event-actions">
      <button class="event-act edit" data-act="edit-event" data-id="${ev.id}" aria-label="编辑「${esc(ev.name)}」">${ICONS.edit}<span>编辑</span></button>
      <button class="event-act delete" data-act="delete-event" data-id="${ev.id}" aria-label="删除「${esc(ev.name)}」">${ICONS.trash}<span>删除</span></button>
    </div>
    <button class="event" data-act="open-event" data-id="${ev.id}">${body}</button>
  </div>`;
}

function subfolderHTML(sub, sortMeta) {
  const key = `s:${sub.cat.id}`;
  const open = !!sortMeta || !isCollapsed(key);
  const head = sortMeta
    ? `<div class="sub-head sorting">
        <span class="sub-dash"></span>
        <span class="sub-name">${esc(sub.cat.name)}</span>
        <span class="sub-count">${sub.events.length}</span>
        ${sortArrowsHTML('cat', sub.cat.id, sortMeta.first, sortMeta.last)}
      </div>`
    : `<div class="sub-top">
        <button class="sub-head" data-act="toggle-sub" data-key="${key}" aria-expanded="${open}">
          <span class="sub-dash"></span>
          <span class="sub-name">${esc(sub.cat.name)}</span>
          <span class="sub-count">${sub.events.length}</span>
          ${ICONS.chevron}
        </button>
        <button class="head-add small" data-act="new-in-cat" data-cat1="${sub.cat.parent}" data-cat2="${sub.cat.id}" aria-label="在${esc(sub.cat.name)}下新建日子">${ICONS.plus}</button>
      </div>`;
  const events = sub.events
    .map((ev, i) => eventHTML(ev, sortMeta ? { first: i === 0, last: i === sub.events.length - 1 } : null))
    .join('');
  /* 拖拽落点：容器自己记住它对应的 cat1 / cat2，松手后按这里写回 */
  return `<div class="subfolder" data-open="${open}">${head}
    <div class="folder-body"><div class="folder-inner"><div class="events" data-cat1="${sub.cat.parent || ''}" data-cat2="${sub.cat.id}">${events}</div></div></div>
  </div>`;
}

function groupHTML(group, sortMeta) {
  const open = !!sortMeta || !isCollapsed(group.key);
  const name = group.cat ? group.cat.name : '未分类';
  const color = group.cat ? group.cat.color : '#B3A897';
  let inner = '';
  /* 排序模式下即使没有直属日子也留出空列表，作为拖拽落点 */
  if (group.own.length || sortMeta) {
    const events = group.own
      .map((ev, i) => eventHTML(ev, sortMeta ? { first: i === 0, last: i === group.own.length - 1 } : null))
      .join('');
    inner += `<div class="events" data-cat1="${group.cat ? group.cat.id : ''}" data-cat2="">${events}</div>`;
  }
  inner += group.subs
    .map((sub, i) => subfolderHTML(sub, sortMeta ? { first: i === 0, last: i === group.subs.length - 1 } : null))
    .join('');
  const head = sortMeta
    ? `<div class="folder-head sorting">
        <span class="folder-swatch" style="--c:${color}"></span>
        <span class="folder-name">${esc(name)}</span>
        <span class="folder-count">${group.events.length} 个</span>
        ${group.cat ? sortArrowsHTML('cat', group.cat.id, sortMeta.first, sortMeta.last) : ''}
      </div>`
    : `<div class="folder-top">
        <button class="folder-head" data-act="toggle-folder" data-key="${group.key}" aria-expanded="${open}">
          <span class="folder-swatch" style="--c:${color}"></span>
          <span class="folder-name">${esc(name)}</span>
          <span class="folder-count">${group.events.length} 个</span>
          ${ICONS.chevron}
        </button>
        ${group.cat ? `<button class="head-add" data-act="new-in-cat" data-cat1="${group.cat.id}" aria-label="在${esc(name)}下新建日子">${ICONS.plus}</button>` : ''}
      </div>`;
  return `<section class="folder" data-open="${open}" data-key="${group.key}">
    ${head}
    <div class="folder-body"><div class="folder-inner"><div class="folder-pad">${inner}</div></div></div>
  </section>`;
}

function emptyHomeHTML() {
  return `<div class="empty" style="margin-top:18px">
    <div class="empty-mark">日</div>
    <h3>还没有记录的日子</h3>
    <p>选一个日期，给值得记住的日子起个名字。<br>未来的会倒数，过去的会纪念。</p>
    <button class="primary" data-act="new">添加第一个日子</button>
  </div>`;
}

function homeStats() {
  let up = 0;
  let past = 0;
  let today = 0;
  state.events.forEach((ev) => {
    const info = infoOf(ev);
    if (info.kind === 'count') up += 1;
    else if (info.kind === 'past') past += 1;
    else today += 1;
  });
  return { up, past, today };
}

function renderTopbar() {
  const title = $('#pageTitle');
  const sub = $('#pageSub');
  const actions = $('#topActions');
  const settingsButton = `<button class="round-btn sync-btn settings-btn" data-act="open-settings" data-sync="${syncState()}" aria-label="设置、备份与提醒">
    ${ICONS.gear}
    <i class="sync-dot" aria-hidden="true"></i>
  </button>`;
  if (view === 'home') {
    title.textContent = '优日';
    sub.textContent = longToday();
    if (state.events.length) {
      const stats = homeStats();
      actions.innerHTML = `<div class="stat-pill" aria-label="今天、倒数与纪念数量">
        ${stats.today ? `<span><i class="today"></i><b>${stats.today}</b>今天</span>` : ''}
        <span><i class="up"></i><b>${stats.up}</b>倒数</span>
        <span><i class="past"></i><b>${stats.past}</b>纪念</span>
      </div>${settingsButton}`;
    } else {
      actions.innerHTML = `${settingsButton}`;
    }
  } else if (view === 'birth') {
    title.textContent = '生日';
    sub.textContent = state.birthdays.length ? `记着 ${state.birthdays.length} 个人的生日` : '记住每个人的生日';
    actions.innerHTML = `<button class="round-btn" data-act="new-birthday" aria-label="新建生日">${ICONS.plus}</button>${settingsButton}`;
  } else if (view === 'todo') {
    const stats = todoStats();
    title.textContent = '待办';
    sub.textContent = stats.open ? `${stats.open} 件待办 · ${stats.done} 件已完成` : '小事也值得记下来';
    actions.innerHTML = `${settingsButton}`;
  } else {
    title.textContent = '分类';
    sub.textContent = '用文件夹整理你的日子';
    actions.innerHTML = `<button class="round-btn" data-act="add-cat1" aria-label="新建一级分类">${ICONS.plus}</button>${settingsButton}`;
  }
}

function homeCountText() {
  if (homeQuery.trim()) return `找到 ${homeSource().length} 个`;
  return `共 ${state.events.length} 个`;
}

function homeToolsHTML() {
  const mode = homeModeNow();
  return `<div class="home-tools">
    <div class="search-box">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="5.6"/><path d="m14.6 14.6 4.2 4.2"/></svg>
      <input id="homeSearch" type="search" value="${esc(homeQuery)}" placeholder="搜索名字、备注或分类" autocomplete="off" enterkeyhint="search" aria-label="搜索日子">
      <button type="button" class="search-clear" data-act="search-clear" aria-label="清除搜索"${homeQuery ? '' : ' hidden'}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m7 7 10 10M17 7 7 17"/></svg>
      </button>
    </div>
    <div class="home-modes" role="group" aria-label="浏览方式">
      <button type="button" class="mode${mode === 'cat' ? ' on' : ''}" data-act="home-mode" data-mode="cat" aria-pressed="${mode === 'cat'}">分类</button>
      <button type="button" class="mode${mode === 'time' ? ' on' : ''}" data-act="home-mode" data-mode="time" aria-pressed="${mode === 'time'}">时间</button>
    </div>
  </div>`;
}

function homeActionsHTML() {
  if (sorting) return '<button class="link-btn sort-done" data-act="sort-done">完成</button>';
  if (homeQuery.trim() || homeModeNow() === 'time') return '';
  const groups = buildGroups();
  const anyOpen = groups.some(
    (g) => !isCollapsed(g.key) || g.subs.some((sub) => !isCollapsed(`s:${sub.cat.id}`))
  );
  return `<button class="link-btn" data-act="sort-start">排序</button>
      <span class="action-sep" aria-hidden="true">·</span>
      <button class="link-btn" data-act="toggle-all">${anyOpen ? '全部收起' : '全部展开'}</button>`;
}

function homeGroupsHTML() {
  const groups = buildGroups();
  const rootGroups = groups.filter((group) => group.cat);
  return groups
    .map((group) => {
      if (!sorting) return groupHTML(group, null);
      if (!group.cat) return groupHTML(group, {});
      const index = rootGroups.indexOf(group);
      return groupHTML(group, { first: index === 0, last: index === rootGroups.length - 1 });
    })
    .join('');
}

/* 时间视图：按「今天 / 未来 7 天 / 未来 30 天 / 更远 / 已经过去」分桶 */
function timeHTML() {
  const items = homeSource().map((ev) => ({ ev, info: infoOf(ev) }));
  if (!items.length) return emptySearchHTML();
  const buckets = [
    { key: 'today', title: '今天', color: 'var(--accent)', items: [] },
    { key: 'soon', title: '未来 7 天', color: 'var(--accent)', items: [] },
    { key: 'month', title: '未来 30 天', color: 'var(--gold)', items: [] },
    { key: 'later', title: '更远', color: 'var(--sage)', items: [] },
    { key: 'past', title: '已经过去', color: 'var(--muted)', items: [] }
  ];
  items.forEach((it) => {
    const kind = it.info.kind;
    if (kind === 'today') buckets[0].items.push(it);
    else if (kind === 'past') buckets[4].items.push(it);
    else if (it.info.days <= 7) buckets[1].items.push(it);
    else if (it.info.days <= 30) buckets[2].items.push(it);
    else buckets[3].items.push(it);
  });
  const byDays = (a, b) => a.info.days - b.info.days || a.ev.name.localeCompare(b.ev.name, 'zh-Hans-CN');
  buckets[0].items.sort((a, b) => sortEvents(a.ev, b.ev));
  buckets.slice(1).forEach((bucket) => bucket.items.sort(byDays));
  return buckets
    .filter((bucket) => bucket.items.length)
    .map(
      (bucket) => `<section class="time-group">
        <div class="time-head"><i style="--c:${bucket.color}"></i><b>${bucket.title}</b><span class="count">${bucket.items.length} 个</span></div>
        <div class="events">${bucket.items
          .map((it) => eventHTML(it.ev, null, catPathOf(it.ev).text))
          .join('')}</div>
      </section>`
    )
    .join('');
}

function emptySearchHTML() {
  return `<div class="empty search-empty">
    <div class="empty-mark">找</div>
    <h3>没有找到</h3>
    <p>换个名字、备注或分类试试。</p>
    <button class="ghost" data-act="search-clear">清除搜索</button>
  </div>`;
}

function renderHomeList() {
  if (sorting) return homeGroupsHTML();
  if (homeQuery.trim() && !homeSource().length) return emptySearchHTML();
  if (homeModeNow() === 'time') return timeHTML();
  return homeGroupsHTML();
}

/* 只替换结果区：搜索输入、分段切换时保持输入框和滚动位置 */
function paintHomeList() {
  const list = $('#homeList');
  if (list) list.innerHTML = renderHomeList();
  const hero = $('#homeContent .hero');
  if (hero) hero.hidden = !!homeQuery.trim();
}

function updateHomeMeta() {
  const count = $('#homeCount');
  if (count) count.textContent = homeCountText();
  const actions = $('#homeActions');
  if (actions) actions.innerHTML = homeActionsHTML();
}

function setHomeMode(mode) {
  const next = mode === 'time' ? 'time' : 'cat';
  if (homeModeNow() === next) return;
  state.homeMode = next;
  persist({ skipCloud: true, skipNotify: true });
  document.querySelectorAll('.home-modes .mode').forEach((btn) => {
    const on = btn.dataset.mode === next;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  paintHomeList();
  updateHomeMeta();
}

function clearHomeSearch() {
  homeQuery = '';
  renderHome();
}

function renderHome() {
  const host = $('#homeContent');
  if (!state.events.length) {
    sorting = false;
    host.innerHTML = emptyHomeHTML();
    return;
  }
  host.innerHTML = `${sorting || homeQuery.trim() ? '' : heroHTML()}
    <div class="section-head${sorting ? ' sorting' : ''}">
      <h2>我的日子<span class="sub" id="homeCount">${homeCountText()}</span></h2>
      <div class="section-actions" id="homeActions">${homeActionsHTML()}</div>
    </div>
    ${sorting ? '<p class="sort-note">长按日子拖到想要的位置；拖进别的文件夹会同时改分类。↑ ↓ 可微调，完成后自动保存。</p>' : homeToolsHTML()}
    <div id="homeList"${sorting ? ' class="sort-mode"' : ''}>${renderHomeList()}</div>`;
}

function updateToggleAllLabel() {
  const btn = $('[data-act="toggle-all"]');
  if (!btn) return;
  const groups = buildGroups();
  const anyOpen = groups.some(
    (g) => !isCollapsed(g.key) || g.subs.some((sub) => !isCollapsed(`s:${sub.cat.id}`))
  );
  btn.textContent = anyOpen ? '全部收起' : '全部展开';
}

/* ---------------------------- 分类页 ---------------------------- */

function countEvents(cat) {
  if (cat.parent) return state.events.filter((e) => e.cat2 === cat.id).length;
  return state.events.filter((e) => e.cat1 === cat.id).length;
}

function catRowHTML(cat, isSub) {
  const subs = state.cats.filter((c) => c.parent === cat.id);
  const detail = isSub ? `${countEvents(cat)} 个日子` : `${countEvents(cat)} 个日子 · ${subs.length} 个二级`;
  return `<div class="cat-row ${isSub ? 'sub' : ''}">
    <span class="cat-swatch ${isSub ? 'tiny' : ''}" style="--c:${cat.color}"></span>
    <div class="cat-info">
      <b>${esc(cat.name)}</b>
      <small>${detail}</small>
    </div>
    <button class="mini-btn add" data-act="new-in-cat" data-cat1="${isSub ? cat.parent : cat.id}" data-cat2="${isSub ? cat.id : ''}" aria-label="在${esc(cat.name)}下新建日子">${ICONS.plus}</button>
    <button class="mini-btn more" data-act="cat-menu" data-id="${cat.id}" aria-label="${esc(cat.name)}的更多操作" aria-haspopup="dialog">⋯</button>
  </div>`;
}

function renderCats() {
  const host = $('#catsContent');
  const lv1 = state.cats.filter((c) => !c.parent);
  if (!lv1.length) {
    host.innerHTML = `<p class="cat-intro">两级分类：一级分类是首页的文件夹，二级分类是文件夹里的小分组。首页点「排序」可以调整顺序。</p>
      <div class="empty">
        <div class="empty-mark">目</div>
        <h3>还没有分类</h3>
        <p>建一个文件夹，把日子分门别类收好。</p>
        <button class="primary" data-act="add-cat1">新建一级分类</button>
      </div>`;
    return;
  }
  const cards = lv1
    .map((cat) => {
      const subs = state.cats.filter((c) => c.parent === cat.id);
      const subHTML = subs.map((sub) => catRowHTML(sub, true)).join('');
      return `<div class="cat-card">
        ${catRowHTML(cat, false)}
        <div class="cat-subs">
          ${subHTML}
          <button class="cat-add-sub" data-act="add-cat2" data-parent="${cat.id}">＋ 新建二级分类</button>
        </div>
      </div>`;
    })
    .join('');
  host.innerHTML = `<p class="cat-intro">两级分类：一级分类是首页的文件夹，二级分类是文件夹里的小分组。点文件夹可以展开或收起；文件夹和日子的顺序在首页点「排序」调整。</p>
    ${cards}
    <button class="cat-add" data-act="add-cat1">${ICONS.plus} 新建一级分类</button>`;
}

/* 分类行的「⋯」菜单：编辑 / 删除收进弹层，列表不再每行挂三个图标 */
let rowMenuCatId = null;

function openCatMenu(id) {
  const cat = state.cats.find((c) => c.id === id);
  if (!cat) return;
  rowMenuCatId = cat.id;
  const subs = state.cats.filter((c) => c.parent === cat.id);
  $('#rowMenuTitle').textContent = cat.name;
  $('#rowMenuSub').textContent = cat.parent
    ? `二级分类 · ${countEvents(cat)} 个日子`
    : `一级分类 · ${countEvents(cat)} 个日子 · ${subs.length} 个二级`;
  $('#rowMenuDelete').textContent = cat.parent ? '删除这个二级分类' : '删除这个分类和它的二级分类';
  openLayer($('#rowMenuLayer'));
}

function closeCatMenu() {
  closeLayer($('#rowMenuLayer'));
  rowMenuCatId = null;
}

function editFromCatMenu() {
  const id = rowMenuCatId;
  closeCatMenu();
  if (id) openCatModal(id, null);
}

function deleteFromCatMenu() {
  const id = rowMenuCatId;
  closeCatMenu();
  if (id) removeCategory(id);
}

/* ---------------------------- 生日页 ---------------------------- */

function birthTitle(b) {
  return /的生日$/.test(b.name) ? b.name : `${b.name}的生日`;
}

function birthdayInfo(b) {
  if (b.lunar) {
    const hit = nextLunarOccurrence(b.lunar);
    if (!hit) return { next: b.date, days: null, kind: 'unknown' };
    const days = diffFromToday(hit.date);
    return { next: hit.date, days, kind: days === 0 ? 'today' : 'count' };
  }
  const next = nextRepeatDate({ date: b.date });
  const days = diffFromToday(next);
  return { next, days, kind: days === 0 ? 'today' : 'count' };
}

function birthAgeText(b, info) {
  if (!info || !info.next) return '';
  const birthYear = Number(b.birthYear);
  if (!Number.isInteger(birthYear) || birthYear < 1900) return '';
  const next = parseYmd(info.next);
  /* 农历生日按农历年计算，避免农历新年与公历年错位 */
  const lunarNext = b.lunar ? lunarOfDate(info.next) : null;
  const atYear = b.lunar && lunarNext ? lunarNext.ly : next.y;
  const age = atYear - birthYear;
  if (!Number.isFinite(age) || age < 0) return '';
  if (age < 1) return '未满 1 岁';
  return `满 ${age} 岁`;
}

function birthDateText(b, info) {
  if (b.lunar) {
    const label = lunarLabelOf(info.next);
    if (!label) return `农历日期超出 ${LUNAR_RANGE_TEXT}`;
    return `农历${label} · ${shortDate(info.next)}`;
  }
  const { m, d } = parseYmd(b.date);
  const shown = parseYmd(info.next);
  const base = `${m}月${d}日`;
  return m === 2 && d === 29 && shown.m === 2 && shown.d === 28 ? `${base}（平年按 2 月 28 日）` : base;
}

function sortedBirthdays() {
  return state.birthdays
    .map((b) => ({ b, info: birthdayInfo(b) }))
    .sort((x, y) => {
      if (x.info.days == null || y.info.days == null) {
        if (x.info.days == null && y.info.days == null) return x.b.name.localeCompare(y.b.name, 'zh-Hans-CN');
        return x.info.days == null ? 1 : -1;
      }
      return x.info.days - y.info.days || x.b.name.localeCompare(y.b.name, 'zh-Hans-CN');
    });
}

function birthRowHTML(b, info) {
  const days = info.days;
  const count = days == null
    ? '<span class="n word">—</span>'
    : days === 0
      ? '<span class="n word">今天</span>'
      : `<span class="n">${days}</span><span class="u">天后</span>`;
  const age = birthAgeText(b, info);
  return `<button class="birth-row" data-act="open-birthday" data-id="${b.id}">
    <span class="birth-avatar" aria-hidden="true">${esc(b.name.slice(0, 1))}</span>
    <span class="birth-main">
      <b>${esc(birthTitle(b))}${remindsOf(b).length ? ICONS.bellMini : ''}</b>
      <small>${birthDateText(b, info)}${age ? ` · ${esc(age)}` : ''}</small>
    </span>
    <span class="birth-days${days === 0 ? ' today' : ''}">${count}</span>
  </button>`;
}

function birthHeroHTML(pick) {
  const { b, info } = pick;
  const unknown = info.days == null;
  const today = info.days === 0;
  const countHTML = unknown
    ? '<b>—</b><span>范围外</span>'
    : today
      ? '<b>今天</b>'
      : `<b>${info.days}</b><span>天后</span>`;
  return `<div class="birth-hero">
    <span class="birth-hero-mark" aria-hidden="true">生</span>
    <div class="birth-hero-label">下个生日</div>
    <div class="birth-hero-body">
      <div class="birth-hero-info">
        <h2>${esc(birthTitle(b))}</h2>
        <p>${birthDateText(b, info)} · 每年重复${birthAgeText(b, info) ? ` · ${esc(birthAgeText(b, info))}` : ''}</p>
      </div>
      <div class="birth-hero-count${today ? ' today' : ''}">
        ${countHTML}
      </div>
    </div>
  </div>`;
}

function emptyBirthHTML() {
  return `<div class="empty" style="margin-top:8px">
    <div class="empty-mark">生</div>
    <h3>还没有记录生日</h3>
    <p>填上名字和日子就好，<br>每年都会替你数着。</p>
    <button class="primary" data-act="new-birthday">添加第一个生日</button>
  </div>`;
}

function renderBirth() {
  const host = $('#birthContent');
  const list = sortedBirthdays();
  if (!list.length) {
    host.innerHTML = emptyBirthHTML();
    return;
  }
  const noYear = list.filter(({ b }) => !b.birthYear).length;
  host.innerHTML = `${birthHeroHTML(list[0])}
    <div class="section-head">
      <h2>全部生日<span class="sub">共 ${list.length} 个</span></h2>
      <div class="section-actions"><button class="link-btn" data-act="new-birthday">添加生日</button></div>
    </div>
    <div class="birth-list">${list.map(({ b, info }) => birthRowHTML(b, info)).join('')}</div>
    <p class="page-note">生日每年自动重复，按还有多少天从近到远排列。${noYear ? `<br>还有 ${noYear} 个生日没填出生年份，点开补上就能显示周岁。` : ''}</p>`;
}

/* ---------------------------- 待办页 ---------------------------- */

const TODO_ARCHIVE_MS = 7 * 24 * 60 * 60 * 1000;
let todoSheetId = null;
let todoDueOpen = false;
let todoCalView = { y: 0, m: 0 };

/* ---------------------------- 截止日翻月动画 ---------------------------- */
/* 与编辑器的月历翻页一致：两层不透明月历并排滑动，旧月滑出、新月滑入 */
const TODO_CAL_SLIDE_MS = 280;
let todoCalTimer = 0;
let todoCalAnimating = false;

function clearTodoCalLayers() {
  const grid = $('#todoCalGrid');
  if (grid) {
    grid.classList.remove('cal-anim', 'dragging');
    grid.style.transform = '';
  }
  $$('#todoCalGridWrap .cal-ghost').forEach((layer) => layer.remove());
  clearTimeout(todoCalTimer);
  todoCalAnimating = false;
}

function makeTodoCalLayer(html) {
  const layer = document.createElement('div');
  layer.className = 'cal-grid cal-ghost';
  layer.setAttribute('aria-hidden', 'true');
  layer.innerHTML = html;
  $('#todoCalGridWrap').appendChild(layer);
  return layer;
}

function todoNeighborMonth(step) {
  let m = todoCalView.m + step;
  let y = todoCalView.y;
  if (m < 1) {
    m = 12;
    y -= 1;
  } else if (m > 12) {
    m = 1;
    y += 1;
  }
  if (y < 1900 || y > 2100) return null;
  return { y, m };
}

function slideTodoMonth(sign, startDx = 0) {
  if (todoCalAnimating) return;
  const grid = $('#todoCalGrid');
  const nb = todoNeighborMonth(sign);
  if (!grid || !nb) return;
  const width = grid.offsetWidth || $('#todoCalGridWrap').clientWidth;
  if (!width) return;
  const todo = state.todos.find((t) => t.id === todoSheetId);
  const due = todo ? todo.due || '' : '';
  const dx = Math.max(-width, Math.min(width, startDx));
  clearTodoCalLayers();
  const layer = makeTodoCalLayer(todoCalCellsHTML(nb.y, nb.m, due));
  grid.style.transform = `translateX(${dx}px)`;
  layer.style.transform = `translateX(${sign * width + dx}px)`;
  void grid.offsetWidth;
  todoCalAnimating = true;
  grid.classList.add('cal-anim');
  layer.classList.add('cal-anim');
  requestAnimationFrame(() => {
    grid.style.transform = `translateX(${-sign * width}px)`;
    layer.style.transform = 'translateX(0)';
  });
  todoCalTimer = setTimeout(() => {
    if (!todoSheetId) {
      clearTodoCalLayers();
      return;
    }
    todoCalView = { y: nb.y, m: nb.m };
    renderTodoDue();
  }, TODO_CAL_SLIDE_MS + 30);
}

/* 位移不够时弹回原月份 */
function snapBackTodoMonth(sign) {
  const grid = $('#todoCalGrid');
  const layer = $('#todoCalGridWrap .cal-ghost');
  if (!grid) return;
  const width = grid.offsetWidth || 0;
  grid.classList.remove('dragging');
  if (layer) layer.classList.remove('dragging');
  grid.classList.add('cal-anim');
  if (layer) layer.classList.add('cal-anim');
  grid.style.transform = 'translateX(0)';
  if (layer) layer.style.transform = `translateX(${sign * width}px)`;
  todoCalAnimating = true;
  todoCalTimer = setTimeout(() => {
    clearTodoCalLayers();
  }, TODO_CAL_SLIDE_MS + 30);
}

let todoCalDrag = null;
let todoCalSwipeGuard = 0;

function bindTodoCalendarSwipe() {
  const wrap = $('#todoCalGridWrap');
  const grid = $('#todoCalGrid');
  if (!wrap || !grid) return;
  wrap.addEventListener(
    'click',
    (event) => {
      // 拖动结束后浏览器仍可能补发 click，吞掉它，避免误选日期
      if (!todoCalSwipeGuard || Date.now() - todoCalSwipeGuard > 500) return;
      todoCalSwipeGuard = 0;
      event.stopPropagation();
      event.preventDefault();
    },
    true
  );
  wrap.addEventListener('pointerdown', (event) => {
    todoCalSwipeGuard = 0;
    if (!todoDueOpen || !todoSheetId || todoCalAnimating) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    todoCalDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, dx: 0, width: 0, sign: 0, layer: null, active: false, locked: false };
  });
  wrap.addEventListener('pointermove', (event) => {
    if (!todoCalDrag || event.pointerId !== todoCalDrag.id) return;
    const dx = event.clientX - todoCalDrag.x;
    const dy = event.clientY - todoCalDrag.y;
    if (!todoCalDrag.active) {
      if (todoCalDrag.locked || (Math.abs(dx) < 8 && Math.abs(dy) < 8)) return;
      if (Math.abs(dy) >= Math.abs(dx)) {
        todoCalDrag.locked = true;
        return;
      }
      const sign = dx < 0 ? 1 : -1;
      const nb = todoNeighborMonth(sign);
      const width = grid.offsetWidth;
      if (!nb || !width) {
        todoCalDrag.locked = true;
        return;
      }
      const todo = state.todos.find((t) => t.id === todoSheetId);
      const due = todo ? todo.due || '' : '';
      todoCalDrag.active = true;
      todoCalDrag.sign = sign;
      todoCalDrag.width = width;
      todoCalDrag.layer = makeTodoCalLayer(todoCalCellsHTML(nb.y, nb.m, due));
      todoCalDrag.layer.style.transform = `translateX(${sign * width}px)`;
      grid.classList.add('dragging');
      todoCalDrag.layer.classList.add('dragging');
      try {
        wrap.setPointerCapture(event.pointerId);
      } catch (err) {
        /* 指针已失效时忽略 */
      }
    }
    const width = todoCalDrag.width;
    const moved = todoCalDrag.sign > 0 ? Math.max(-width, Math.min(0, dx)) : Math.min(width, Math.max(0, dx));
    todoCalDrag.dx = moved;
    grid.style.transform = `translateX(${moved}px)`;
    if (todoCalDrag.layer) todoCalDrag.layer.style.transform = `translateX(${todoCalDrag.sign * width + moved}px)`;
  });
  const finish = (event) => {
    if (!todoCalDrag) return;
    if (event.pointerId !== todoCalDrag.id) return;
    const { dx, sign, active } = todoCalDrag;
    todoCalDrag = null;
    if (!active) return;
    todoCalSwipeGuard = Date.now();
    grid.classList.remove('dragging');
    if (Math.abs(dx) >= 48) {
      slideTodoMonth(sign, dx);
    } else {
      snapBackTodoMonth(sign);
    }
  };
  wrap.addEventListener('pointerup', finish);
  wrap.addEventListener('pointercancel', () => {
    if (!todoCalDrag) return;
    const { sign, active } = todoCalDrag;
    todoCalDrag = null;
    if (active) snapBackTodoMonth(sign);
  });
  wrap.addEventListener('lostpointercapture', (event) => {
    // 触摸按下时浏览器会把指针隐式捕获到某个日期按钮上，我们改为捕获到 wrap 时
    // 该按钮会先抛 lostpointercapture 并冒泡到这里，那不是拖动结束。
    if (event.target !== wrap) return;
    if (!todoCalDrag) return;
    const { sign, active } = todoCalDrag;
    todoCalDrag = null;
    if (active) snapBackTodoMonth(sign);
  });
}

function todoStats() {
  const done = state.todos.filter((t) => t.done).length;
  return { open: state.todos.length - done, done };
}

function todoDueText(t) {
  if (!t.due) return '';
  const diff = diffFromToday(t.due);
  if (diff === 0) return '今天截止';
  if (diff === 1) return '明天截止';
  if (diff < 0) return `已过期 ${-diff} 天`;
  return `${shortDate(t.due)} 截止`;
}

function todoRowHTML(t) {
  const meta = [];
  if (t.pinned && !t.done) meta.push('<span class="todo-tag pin">置顶</span>');
  if (t.due) {
    const late = !t.done && diffFromToday(t.due) < 0;
    meta.push(`<span class="todo-tag${late ? ' late' : ''}">${esc(todoDueText(t))}${t.remind ? ' · 提醒' : ''}</span>`);
  }
  return `<div class="todo-row${t.done ? ' done' : ''}${t.pinned && !t.done ? ' pinned' : ''}" data-id="${t.id}">
    <button class="todo-check" data-act="toggle-todo" data-id="${t.id}" role="checkbox" aria-checked="${t.done}" aria-label="${t.done ? '标记为未完成' : '标记为完成'}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 12.5 4 4 8-8.5"/></svg>
    </button>
    <span class="todo-main">
      <button class="todo-text" data-act="toggle-todo" data-id="${t.id}">${esc(t.text)}</button>
      ${meta.length ? `<span class="todo-meta">${meta.join('')}</span>` : ''}
    </span>
    <button class="mini-btn pin${t.pinned && !t.done ? ' on' : ''}" data-act="toggle-pin-todo" data-id="${t.id}" aria-label="${t.pinned ? '取消置顶' : '置顶'}" ${t.done ? 'hidden' : ''}>${ICONS.pin}</button>
    <button class="mini-btn more" data-act="open-todo-sheet" data-id="${t.id}" aria-label="待办设置">⋯</button>
  </div>`;
}

function todoSort(a, b) {
  return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.order - a.order || b.createdAt - a.createdAt;
}

function updateTodoBadge(openCount) {
  const badge = $('#todoBadge');
  if (!badge) return;
  const count = typeof openCount === 'number' ? openCount : todoStats().open;
  badge.hidden = !count;
  badge.textContent = count > 99 ? '99+' : String(count);
  const tab = badge.closest('.tab');
  if (tab) tab.setAttribute('aria-label', count ? `待办，${count} 件未完成` : '待办');
}

function renderTodo() {
  const host = $('#todoBody');
  const open = state.todos.filter((t) => !t.done).sort(todoSort);
  const done = state.todos.filter((t) => t.done).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
  const now = Date.now();
  const recent = done.filter((t) => now - (t.doneAt || 0) <= TODO_ARCHIVE_MS);
  const archived = done.filter((t) => now - (t.doneAt || 0) > TODO_ARCHIVE_MS);
  const archiveOpen = !!state.collapsed['todo:archive'];
  let html = `<div class="section-head">
      <h2>待办<span class="sub">${open.length} 件</span></h2>
    </div>
    <div class="todo-card${open.length ? '' : ' is-empty'}">
      ${open.length ? open.map(todoRowHTML).join('') : '<p class="todo-empty">暂时没有待办，在上面写一件吧。</p>'}
    </div>`;
  if (recent.length) {
    html += `<div class="section-head">
      <h2>已完成<span class="sub">最近 7 天 · ${recent.length} 件</span></h2>
      <div class="section-actions"><button class="link-btn" data-act="clear-done">清空</button></div>
    </div>
    <div class="todo-card done-card">${recent.map(todoRowHTML).join('')}</div>`;
  }
  if (archived.length) {
    html += `<div class="section-head">
      <h2>归档<span class="sub">${archived.length} 件</span></h2>
      <div class="section-actions"><button class="link-btn" data-act="toggle-todo-archive">${archiveOpen ? '收起' : '展开'}</button></div>
    </div>`;
    if (archiveOpen) {
      html += `<div class="todo-card archive-card">${archived.map(todoRowHTML).join('')}</div>
        <p class="page-note"><button class="link-btn" data-act="clear-archive">清空归档</button> · 归档超过 7 天，清空后无法恢复</p>`;
    }
  }
  host.innerHTML = html;
  updateTodoBadge(open.length);
}

function toggleTodoArchive() {
  state.collapsed['todo:archive'] = !state.collapsed['todo:archive'];
  persist({ skipCloud: true, skipNotify: true });
  renderTodo();
}

function togglePinTodo(id) {
  const todo = state.todos.find((t) => t.id === id);
  if (!todo || todo.done) return;
  todo.pinned = !todo.pinned;
  persist({ skipNotify: true });
  renderTodo();
  renderTopbar();
  if (todoSheetId === id) renderTodoSheet();
  toast(todo.pinned ? '已置顶' : '已取消置顶');
}

function openTodoSheet(id) {
  const todo = state.todos.find((t) => t.id === id);
  if (!todo) return;
  todoSheetId = id;
  todoDueOpen = false;
  clearTodoCalLayers();
  const { y, m } = parseYmd(todo.due || todayStr());
  todoCalView = { y, m };
  renderTodoSheet();
  openLayer($('#todoSheetLayer'));
}

function todoCalCellsHTML(viewY, viewM, selected) {
  const firstWeekday = new Date(Date.UTC(viewY, viewM - 1, 1)).getUTCDay();
  const lead = (firstWeekday + 6) % 7;
  const today = todayStr();
  const cells = [];
  for (let i = 0; i < 42; i += 1) {
    const dt = new Date(Date.UTC(viewY, viewM - 1, 1 - lead + i));
    const ds = ymd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
    const out = dt.getUTCMonth() !== viewM - 1;
    const classes = ['cal-cell'];
    if (out) classes.push('out');
    if (ds === today) classes.push('today');
    if (ds === selected) classes.push('sel');
    cells.push(`<button class="${classes.join(' ')}" type="button" data-act="todo-pick-date" data-date="${ds}" aria-label="${fullDateWeek(ds)}${ds === selected ? '，已选' : ''}">
      <span class="cal-day">${dt.getUTCDate()}</span>
    </button>`);
  }
  return cells.join('');
}

function renderTodoDue() {
  const todo = state.todos.find((t) => t.id === todoSheetId);
  if (!todo) return;
  const due = todo.due || '';
  const diff = due ? diffFromToday(due) : 0;
  $('#todoDue').value = due;
  $('#todoDueCard').dataset.open = String(todoDueOpen);
  $('#todoDueTrigger').setAttribute('aria-expanded', String(todoDueOpen));
  $('#todoCalWrap').dataset.open = String(todoDueOpen);
  $('#todoCalWrap').inert = !todoDueOpen;
  const value = $('#todoDueValue');
  value.textContent = due ? `${shortDate(due)} · 周${WEEK_CN[weekdayOf(due)]}` : '选择日期';
  value.classList.toggle('is-set', !!due);
  const hint = $('#todoDueHint');
  if (!due) hint.textContent = '只用于提醒；不填也能正常使用';
  else if (diff === 0) hint.textContent = '今天截止 · 点此修改';
  else if (diff === 1) hint.textContent = '明天截止 · 点此修改';
  else if (diff < 0) hint.textContent = `已过期 ${-diff} 天 · 点此修改`;
  else hint.textContent = `还有 ${diff} 天 · 点此修改`;
  const today = todayStr();
  const quick = [
    { label: '今天', offset: 0 },
    { label: '明天', offset: 1 },
    { label: '一周后', offset: 7 }
  ];
  $('#todoQuick').innerHTML = quick
    .map(({ label, offset }) => {
      const date = dayToYmd(dayIndex(today) + offset);
      const on = date === due;
      return `<button class="chip${on ? ' on' : ''}" type="button" data-act="todo-pick-date" data-date="${date}" aria-pressed="${on}">${label}</button>`;
    })
    .join('');
  clearTodoCalLayers();
  $('#todoCalTitle').textContent = `${todoCalView.y}年${todoCalView.m}月`;
  $('#todoCalGrid').innerHTML = todoCalCellsHTML(todoCalView.y, todoCalView.m, due);
  $('#todoCalToday').dataset.date = today;
}

function toggleTodoDuePicker() {
  const todo = state.todos.find((t) => t.id === todoSheetId);
  if (!todo) return;
  todoDueOpen = !todoDueOpen;
  if (todoDueOpen) {
    const { y, m } = parseYmd(todo.due || todayStr());
    todoCalView = { y, m };
  }
  renderTodoDue();
}

function shiftTodoCalMonth(step) {
  slideTodoMonth(step);
}

function renderTodoSheet() {
  const todo = state.todos.find((t) => t.id === todoSheetId);
  if (!todo) return;
  $('#todoSheetText').textContent = todo.text;
  renderTodoDue();
  $('#todoPinRow').setAttribute('aria-checked', String(todo.pinned && !todo.done));
  $('#todoPinRow').querySelector('.switch').dataset.on = String(todo.pinned && !todo.done);
  $('#todoRemindRow').setAttribute('aria-checked', String(todo.remind));
  $('#todoRemindRow').querySelector('.switch').dataset.on = String(todo.remind);
  $('#todoRemindRow').disabled = !todo.due;
  $('#todoRemindHint').textContent = todo.due ? '按默认提醒时间发送' : '先选一个截止日期';
  $('#todoSheetDelete').textContent = todo.done ? '删除这条已完成待办' : '删除这条待办';
}

function closeTodoSheet() {
  closeLayer($('#todoSheetLayer'));
  todoCalDrag = null;
  clearTodoCalLayers();
  todoSheetId = null;
  todoDueOpen = false;
}

function setTodoDue(value) {
  const todo = state.todos.find((t) => t.id === todoSheetId);
  if (!todo) return;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value || '') ? value : '';
  todo.due = date;
  if (date) {
    const { y, m } = parseYmd(date);
    todoCalView = { y, m };
  }
  if (!date) todo.remind = false;
  persist();
  renderTodo();
  renderTodoSheet();
  renderTopbar();
  if (date) toast(`截止日：${shortDate(date)}`);
  else toast('已清除截止日');
}

function clearTodoDue() {
  setTodoDue('');
}

function toggleTodoRemind() {
  const todo = state.todos.find((t) => t.id === todoSheetId);
  if (!todo) return;
  if (!todo.due) {
    toast('先选一个截止日期');
    return;
  }
  todo.remind = !todo.remind;
  persist();
  renderTodo();
  renderTodoSheet();
  renderTopbar();
  toast(todo.remind ? '截止日当天会提醒' : '已关闭当天提醒');
}

async function deleteTodoSheetItem() {
  const id = todoSheetId;
  closeTodoSheet();
  if (id) await deleteTodo(id);
}

function addTodo() {
  const input = $('#todoInput');
  const text = input.value.trim();
  if (!text) {
    input.focus();
    return;
  }
  state.todos.push(normalizeTodo({ id: uid('t_'), text: text.slice(0, 80), createdAt: Date.now() }));
  input.value = '';
  persist({ skipNotify: true });
  renderTodo();
  renderTopbar();
  input.focus();
}

function toggleTodo(id) {
  const todo = state.todos.find((t) => t.id === id);
  if (!todo) return;
  todo.done = !todo.done;
  todo.doneAt = todo.done ? Date.now() : 0;
  persist({ skipNotify: true });
  renderTodo();
  renderTopbar();
}

async function deleteTodo(id) {
  const index = state.todos.findIndex((t) => t.id === id);
  if (index < 0) return;
  const todo = state.todos[index];
  const ok = await askConfirm({
    title: '删除这条待办？',
    text: `「${todo.text}」将被删除，5 秒内可以撤销。`,
    okText: '删除'
  });
  if (!ok) return;
  state.todos.splice(index, 1);
  persist({ skipNotify: true });
  renderTodo();
  renderTopbar();
  toastUndo(`已删除「${todo.text}」`, () => {
    state.todos.splice(Math.min(index, state.todos.length), 0, todo);
    persist({ skipNotify: true });
    renderTodo();
    renderTopbar();
    toast('已撤销');
  });
}

async function clearDoneTodos() {
  const now = Date.now();
  const recent = state.todos.filter((t) => t.done && now - (t.doneAt || 0) <= TODO_ARCHIVE_MS);
  if (!recent.length) return;
  const ok = await askConfirm({
    title: '清空最近完成？',
    text: `最近 7 天完成的 ${recent.length} 条待办会被删除，归档里的和未完成的不受影响。`,
    okText: '清空'
  });
  if (!ok) return;
  state.todos = state.todos.filter((t) => !(t.done && now - (t.doneAt || 0) <= TODO_ARCHIVE_MS));
  persist({ skipNotify: true });
  renderTodo();
  renderTopbar();
  toast('已清空');
}

async function clearArchivedTodos() {
  const now = Date.now();
  const archived = state.todos.filter((t) => t.done && now - (t.doneAt || 0) > TODO_ARCHIVE_MS);
  if (!archived.length) return;
  const ok = await askConfirm({
    title: '清空归档？',
    text: `${archived.length} 条超过 7 天的已完成待办会被永久删除，无法恢复。`,
    okText: '清空归档'
  });
  if (!ok) return;
  state.todos = state.todos.filter((t) => !(t.done && now - (t.doneAt || 0) > TODO_ARCHIVE_MS));
  persist({ skipNotify: true });
  renderTodo();
  renderTopbar();
  toast('归档已清空');
}

/* ---------------------------- 详情 ---------------------------- */

function detailHTML(ev) {
  const info = infoOf(ev);
  const path = catPathOf(ev);
  const orig = parseYmd(ev.date);
  const diff = diffFromToday(ev.date);
  const isPast = diff < 0;
  const repeatKind = repeatKindOf(ev);
  const repeating = isRepeating(ev);
  let numHTML;
  let label;
  if (info.kind === 'today') {
    label = '就是今天';
    numHTML = '<div class="detail-num word">今天</div>';
  } else if (info.kind === 'count') {
    label = repeating ? '距离下一次' : '距离这一天';
    numHTML = `<div class="detail-num">${info.days}<span>天</span></div>`;
  } else {
    label = '已经过去';
    numHTML = `<div class="detail-num past">${info.days}<span>天</span></div>`;
  }

  const rows = [];
  const shown = eventWhen(ev);
  const shownYmd = parseYmd(shown);
  const lunarMark = lunarMarkOf(ev, shown);
  if (lunarMark) rows.push(`<div class="d-row"><span>农历</span><b>${esc(lunarMark.replace(/^农历/, ''))}</b></div>`);
  else if (ev.lunar) rows.push(`<div class="d-row"><span>农历</span><b>超出可换算范围（${LUNAR_RANGE_TEXT}），暂按公历显示</b></div>`);
  rows.push(`<div class="d-row"><span>日期</span><b>${fullDateWeek(shown)}</b></div>`);
  if (ev.time) {
    const byMinute = remindsOf(ev).some((r) => r.unit === 'min');
    rows.push(`<div class="d-row"><span>截止时刻</span><b>${esc(ev.time)}${byMinute ? ' · 按此刻提醒' : ''}</b></div>`);
  }
  if (info.kind === 'today') {
    rows.push('<div class="d-row"><span>状态</span><b>今天</b></div>');
  } else if (info.kind === 'count') {
    rows.push(`<div class="d-row"><span>状态</span><b>倒数日 · 还有 ${nf(info.days)} 天</b></div>`);
  } else {
    rows.push(`<div class="d-row"><span>状态</span><b>纪念日 · 已经 ${nf(info.days)} 天</b></div>`);
  }
  rows.push(`<div class="d-row"><span>分类</span><b>${esc(path.text)}</b></div>`);
  const reminds = remindsOf(ev);
  if (reminds.length) rows.push(`<div class="d-row"><span>提醒</span><b>${reminds.map((r) => esc(remindText(r))).join('<br>')}</b></div>`);
  if (repeating) {
    rows.push(`<div class="d-row"><span>重复</span><b>${repeatDetailText(ev, shown)}</b></div>`);
    rows.push(`<div class="d-row"><span>下次</span><b>${fullDateWeek(info.next)}（${info.kind === 'today' ? '今天' : `${info.days} 天后`}）</b></div>`);
    if (isPast) rows.push(`<div class="d-row"><span>已过</span><b>${nf(-diff)} 天</b></div>`);
    if (repeatKind === 'yearly' && orig.m === 2 && orig.d === 29 && shownYmd.m !== 2) {
      rows.push('<div class="d-row"><span>说明</span><b>平年没有 2 月 29 日，按 2 月 28 日计算</b></div>');
    }
  }
  if (ev.note) rows.push(`<div class="d-row"><span>备注</span><b>${esc(ev.note)}</b></div>`);

  return `<div class="detail-hero">
      <div class="detail-label">${label}</div>
      ${numHTML}
      <h2 class="detail-name" id="detailName">${esc(ev.name)}</h2>
      <span class="detail-cat" style="--c:${path.color}"><i class="chip-dot"></i>${esc(path.text)}</span>
    </div>
    <div class="detail-rows">${rows.join('')}</div>`;
}

function repeatDetailText(ev, shown) {
  const kind = repeatKindOf(ev);
  const orig = parseYmd(ev.date);
  if (kind === 'yearly') {
    const nth = parseYmd(shown).y - orig.y;
    return `每年重复${nth > 0 ? ` · 第 ${nth} 个` : ' · 首次'}`;
  }
  if (kind === 'monthly') {
    const dim = daysInMonth(orig.y, orig.m);
    return orig.d > dim ? `每月 ${orig.d} 日（小月按月末）` : `每月 ${orig.d} 日`;
  }
  if (kind === 'weekly') return `每周${WEEK_CN[weekdayOf(ev.date)]}`;
  if (kind === 'interval') return `每 ${Math.max(1, Number(ev.interval) || 1)} 天`;
  if (kind === 'lunarYearly') return '每年农历（按农历换算）';
  if (kind === 'lunarMonthly') return `每月农历${LUNAR_DAYS[lunarMonthlyDay(ev) - 1]}`;
  return '';
}

function detailActionsHTML(ev) {
  return `<button class="ghost" data-act="edit-event" data-id="${ev.id}">编辑</button>
    <button class="ghost" data-act="share-event" data-id="${ev.id}">分享</button>
    <button class="ghost danger-text" data-act="delete-event" data-id="${ev.id}">删除</button>`;
}

function openDetail(id) {
  const ev = state.events.find((e) => e.id === id);
  if (!ev) return;
  currentDetailId = id;
  $('#detailBody').innerHTML = detailHTML(ev);
  $('#detailFoot').innerHTML = detailActionsHTML(ev);
  openLayer($('#detailLayer'));
}

function closeDetail() {
  closeLayer($('#detailLayer'));
  currentDetailId = null;
  blurActive();
}

/* ---------------------------- 今日清单 ---------------------------- */

function todayEvents() {
  return state.events.filter((ev) => infoOf(ev).kind === 'today').sort(sortEvents);
}

function openTodaySheet() {
  const list = todayEvents();
  if (!list.length) return;
  $('#todaySub').textContent = `${longToday()} · ${list.length} 个日子`;
  $('#todayList').innerHTML = list
    .map((ev) => eventHTML(ev, null, catPathOf(ev).text))
    .join('');
  openLayer($('#todayLayer'));
}

function closeTodaySheet() {
  closeLayer($('#todayLayer'));
  blurActive();
}

