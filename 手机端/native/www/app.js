/* 优日 · 交互入口与启动 */

/* ---------------------------- 交互 ---------------------------- */

let suppressTodoClick = false;
let todoPressTimer = 0;
let todoPressPoint = null;
let todoDrag = null;

function renderAll() {
  renderTopbar();
  renderHome();
  renderBirth();
  renderTodo();
  renderCats();
}

function toggleFolder(btn, key) {
  const folder = btn.closest('.folder, .subfolder');
  if (!folder) return;
  const open = folder.dataset.open !== 'true';
  folder.dataset.open = String(open);
  btn.setAttribute('aria-expanded', String(open));
  if (open) delete state.collapsed[key];
  else state.collapsed[key] = true;
  persist({ skipCloud: true, skipNotify: true });
  updateToggleAllLabel();
}

function toggleAll() {
  const groups = buildGroups();
  const anyOpen = groups.some(
    (g) => !isCollapsed(g.key) || g.subs.some((sub) => !isCollapsed(`s:${sub.cat.id}`))
  );
  groups.forEach((group) => {
    if (anyOpen) {
      state.collapsed[group.key] = true;
      group.subs.forEach((sub) => {
        state.collapsed[`s:${sub.cat.id}`] = true;
      });
    } else {
      delete state.collapsed[group.key];
      group.subs.forEach((sub) => {
        delete state.collapsed[`s:${sub.cat.id}`];
      });
    }
  });
  persist({ skipCloud: true, skipNotify: true });
  renderHome();
}

function moveEventOrder(id, dir) {
  const ev = state.events.find((e) => e.id === id);
  if (!ev) return;
  const list = listForEvent(ev);
  const index = list.findIndex((e) => e.id === id);
  const next = index + dir;
  if (index < 0 || next < 0 || next >= list.length) return;
  [list[index], list[next]] = [list[next], list[index]];
  list.forEach((item, i) => {
    item.order = i;
  });
  persist({ skipNotify: true });
  renderHome();
}

function moveCatOrder(id, dir) {
  const cat = state.cats.find((c) => c.id === id);
  if (!cat) return;
  const groups = buildGroups();
  let siblings;
  if (cat.parent) {
    const group = groups.find((g) => g.cat && g.cat.id === cat.parent);
    siblings = group ? group.subs.map((sub) => sub.cat) : [];
  } else {
    siblings = groups.filter((g) => g.cat).map((g) => g.cat);
  }
  const index = siblings.findIndex((c) => c.id === id);
  const next = index + dir;
  if (index < 0 || next < 0 || next >= siblings.length) return;
  const other = siblings[next];
  const a = state.cats.indexOf(cat);
  const b = state.cats.indexOf(other);
  state.cats[a] = other;
  state.cats[b] = cat;
  persist({ skipNotify: true });
  renderCats();
  renderHome();
}

/* 排序模式：长按日子可拖动换位，拖进别的文件夹会同时改 cat1 / cat2（T26） */
let eventPress = null;
let eventPressTimer = 0;
let eventDrag = null;

/* 找鼠标下方的落点容器；落在文件夹标题或空白处就归入该文件夹自己的列表 */
function eventDropBox(x, y) {
  const under = document.elementFromPoint(x, y);
  if (!under || !under.closest('#homeList')) return null;
  const box = under.closest('.events[data-cat1]');
  if (box) return box;
  const place = under.closest('.subfolder, .folder');
  if (!place) return null;
  const scope = place.classList.contains('subfolder')
    ? ':scope > .folder-body > .folder-inner > .events[data-cat1]'
    : ':scope > .folder-body > .folder-inner > .folder-pad > .events[data-cat1]';
  return place.querySelector(scope);
}

function placeEventRow(row, box, y) {
  let before = null;
  for (const el of box.querySelectorAll(':scope > .event')) {
    if (el === row) continue;
    const rect = el.getBoundingClientRect();
    if (y < rect.top + rect.height / 2) {
      before = el;
      break;
    }
  }
  box.insertBefore(row, before);
}

/* 松手后按 DOM 的最终顺序写回分类与 order，跨文件夹移动也一起落库 */
function commitEventLayout() {
  let index = 0;
  document.querySelectorAll('#homeList .events[data-cat1]').forEach((box) => {
    const cat1 = box.dataset.cat1 || null;
    const cat2 = box.dataset.cat2 || null;
    box.querySelectorAll(':scope > .event').forEach((el) => {
      const ev = state.events.find((e) => e.id === el.dataset.id);
      if (!ev) return;
      ev.cat1 = cat1;
      ev.cat2 = cat2;
      ev.order = index;
      index += 1;
    });
  });
}

function endEventPress() {
  window.clearTimeout(eventPressTimer);
  if (eventDrag) {
    const drag = eventDrag;
    eventDrag = null;
    drag.row.classList.remove('dragging');
    document.body.classList.remove('event-dragging');
    document.querySelectorAll('#homeList .events.drop-hot').forEach((el) => el.classList.remove('drop-hot'));
    const box = drag.row.closest('.events[data-cat1]');
    const ev = state.events.find((e) => e.id === drag.id);
    if (ev && box) {
      commitEventLayout();
      if (ev.cat1 !== drag.cat1 || ev.cat2 !== drag.cat2) toast(`已移到 ${catPathOf(ev).text}`);
      persist({ skipNotify: true });
      renderHome();
    }
  }
  eventPress = null;
}

document.addEventListener('pointerdown', (event) => {
  if (!sorting || homeQuery.trim() || homeModeNow() !== 'cat') return;
  const row = event.target.closest('#homeList .event.sorting');
  if (!row || event.button > 0) return;
  if (event.target.closest('.sort-btn')) return;
  const ev = state.events.find((e) => e.id === row.dataset.id);
  eventPress = {
    id: row.dataset.id,
    row,
    x: event.clientX,
    y: event.clientY,
    cat1: ev ? ev.cat1 || null : null,
    cat2: ev ? ev.cat2 || null : null
  };
  window.clearTimeout(eventPressTimer);
  eventPressTimer = window.setTimeout(() => {
    if (!eventPress) return;
    eventDrag = eventPress;
    eventPress = null;
    row.classList.add('dragging');
    document.body.classList.add('event-dragging');
    if (navigator.vibrate) navigator.vibrate(12);
  }, 320);
});

document.addEventListener('pointermove', (event) => {
  if (eventDrag) {
    if (event.cancelable) event.preventDefault();
    const row = eventDrag.row;
    if (event.clientY < 96) window.scrollBy(0, -16);
    else if (event.clientY > window.innerHeight - 140) window.scrollBy(0, 16);
    const box = eventDropBox(event.clientX, event.clientY);
    if (box) placeEventRow(row, box, event.clientY);
    /* 落点高亮：先清掉其他容器，再单独标记当前容器（querySelectorAll 是静态快照，不能直接 toggle） */
    document.querySelectorAll('#homeList .events.drop-hot').forEach((el) => {
      if (el !== box) el.classList.remove('drop-hot');
    });
    if (box) box.classList.add('drop-hot');
    return;
  }
  if (!eventPress) return;
  if (Math.abs(event.clientX - eventPress.x) > 10 || Math.abs(event.clientY - eventPress.y) > 10) {
    window.clearTimeout(eventPressTimer);
    eventPress = null;
  }
});

document.addEventListener('pointerup', endEventPress);
document.addEventListener('pointercancel', endEventPress);

/* 首页日子行：向左滑动露出「编辑 / 删除」。竖向移动仍然滚页面，排序模式不参与 */
const SWIPE_REVEAL_WIDTH = 112;
let swipeRow = null;
let swipeTapGuard = 0;

function swipeWrapOf(node) {
  return node && node.closest ? node.closest('#homeList .event-swipe') : null;
}

function closeEventSwipe(except) {
  document.querySelectorAll('#homeList .event-swipe.open').forEach((wrap) => {
    if (wrap !== except) wrap.classList.remove('open');
  });
}

document.addEventListener('pointerdown', (event) => {
  swipeTapGuard = 0;
  if (sorting || event.button > 0) return;
  const wrap = swipeWrapOf(event.target);
  if (!wrap) {
    closeEventSwipe();
    return;
  }
  /* 操作按钮自己处理点击，不进入滑动流程 */
  if (event.target.closest('.event-act')) return;
  const row = wrap.querySelector('.event');
  if (!row) return;
  closeEventSwipe(wrap);
  swipeRow = {
    wrap,
    row,
    startX: event.clientX,
    startY: event.clientY,
    base: wrap.classList.contains('open') ? -SWIPE_REVEAL_WIDTH : 0,
    axis: '',
    dx: 0
  };
});

document.addEventListener('pointermove', (event) => {
  if (!swipeRow) return;
  const dx = event.clientX - swipeRow.startX;
  const dy = event.clientY - swipeRow.startY;
  if (!swipeRow.axis) {
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
    /* 竖向意图更明显就放弃这次滑动，交还页面滚动 */
    if (Math.abs(dy) >= Math.abs(dx)) {
      swipeRow = null;
      return;
    }
    swipeRow.axis = 'x';
    swipeRow.wrap.classList.add('dragging');
  }
  /* 右滑最多回到原位；左滑允许 16px 的过冲，松手再吸附 */
  const offset = Math.min(0, Math.max(-SWIPE_REVEAL_WIDTH - 16, swipeRow.base + dx));
  swipeRow.dx = offset;
  swipeRow.wrap.style.setProperty('--swipe-x', `${offset}px`);
});

function endEventSwipe() {
  if (!swipeRow) return;
  const swipe = swipeRow;
  swipeRow = null;
  if (swipe.axis !== 'x') return; /* 只是点按，交给 click */
  swipe.wrap.classList.remove('dragging');
  swipe.wrap.style.removeProperty('--swipe-x');
  swipe.wrap.classList.toggle('open', swipe.dx <= -SWIPE_REVEAL_WIDTH / 2);
  /* 滑动后浏览器还会补一次 click，别让它顺带打开详情 */
  swipeTapGuard = Date.now();
}

document.addEventListener('pointerup', endEventSwipe);
document.addEventListener('pointercancel', endEventSwipe);

document.addEventListener('click', (event) => {
  /* 松手后紧接着的那次 click 是滑动带来的，忽略掉 */
  if (Date.now() - swipeTapGuard < 220) return;
  const tab = event.target.closest('.tab');
  if (tab) {
    switchView(tab.dataset.view);
    return;
  }
  const el = event.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;

  switch (act) {
    case 'new':
      openEditor(null);
      break;
    case 'new-in-cat':
      openEditor(null, { cat1: el.dataset.cat1 || '', cat2: el.dataset.cat2 || '' });
      break;
    case 'new-birthday':
      openBirthdayEditor(null);
      break;
    case 'open-birthday':
      openBirthdayEditor(state.birthdays.find((b) => b.id === el.dataset.id) || null);
      break;
    case 'delete-birthday':
      if (editor && editor.id) deleteBirthday(editor.id);
      break;
    case 'toggle-todo':
      if (suppressTodoClick) {
        suppressTodoClick = false;
        break;
      }
      toggleTodo(el.dataset.id);
      break;
    case 'delete-todo':
      deleteTodo(el.dataset.id);
      break;
    case 'toggle-pin-todo':
      togglePinTodo(el.dataset.id);
      break;
    case 'open-todo-sheet':
      openTodoSheet(el.dataset.id);
      break;
    case 'todo-close':
      closeTodoSheet();
      break;
    case 'todo-toggle-pin':
      if (todoSheetId) togglePinTodo(todoSheetId);
      break;
    case 'todo-toggle-remind':
      toggleTodoRemind();
      break;
    case 'todo-clear-due':
      clearTodoDue();
      break;
    case 'todo-due-toggle':
      toggleTodoDuePicker();
      break;
    case 'todo-cal-prev':
    case 'todo-cal-next':
      shiftTodoCalMonth(act === 'todo-cal-prev' ? -1 : 1);
      break;
    case 'todo-pick-date':
      if (el.dataset.date) setTodoDue(el.dataset.date);
      break;
    case 'todo-delete-sheet':
      deleteTodoSheetItem();
      break;
    case 'toggle-todo-archive':
      toggleTodoArchive();
      break;
    case 'clear-archive':
      clearArchivedTodos();
      break;
    case 'clear-done':
      clearDoneTodos();
      break;
    case 'open-remind':
      openRemindSheet();
      break;
    case 'open-settings':
      openSettingsSheet();
      break;
    case 'settings-close':
      closeSettingsSheet();
      break;
    case 'pick-theme':
      setThemeMode(el.dataset.theme);
      renderAppearance();
      break;
    case 'pick-font':
      setFontSize(el.dataset.font);
      renderAppearance();
      break;
    case 'settings-remind':
      closeSettingsSheet();
      openRemindSheet();
      break;
    case 'settings-sync':
      closeSettingsSheet();
      openSyncSheet();
      break;
    case 'toggle-auto-update':
      setAutoCheckUpdate(!(ui.autoCheckUpdate !== false));
      renderSettings();
      break;
    case 'check-update':
      checkForUpdate({ manual: true });
      break;
    case 'update-close':
      closeUpdateLayer();
      break;
    case 'update-install':
      installUpdate();
      break;
    case 'update-download':
      startUpdateDownload();
      break;
    case 'export-json':
      exportBackupJson();
      break;
    case 'export-ics':
      exportIcsCalendar();
      break;
    case 'import-json':
      openImportPicker();
      break;
    case 'export-close':
      closeExportLayer();
      break;
    case 'export-copy':
      copyExportText();
      break;
    case 'share-event':
      shareEventCard(state.events.find((e) => e.id === el.dataset.id));
      break;
    case 'share-close':
      closeShareLayer();
      break;
    case 'share-save':
      saveShareImage();
      break;
    case 'remind-close':
      closeRemindSheet();
      break;
    case 'request-notif':
      requestNotificationPermission();
      break;
    case 'toggle-notify':
      setNotifyEnabled(!notify.enabled);
      break;
    case 'pick-notify-lead':
      setNotifyDefaultLead(Number(el.dataset.lead));
      break;
    case 'exact-perm':
      openExactAlarmSettings();
      break;
    case 'test-notif':
      sendTestNotification();
      break;
    case 'pick-remind': {
      if (!editor) break;
      const key = el.dataset.key;
      if (!key) {
        editor.reminds = [];
        renderRemindChips();
        break;
      }
      const requestPerm = () => {
        if (notifPerm !== 'granted') requestNotificationPermission();
      };
      if (key === 'day:custom') {
        const isCustom = (r) => r.unit === 'day' && !REMIND_DAY_PRESETS.includes(r.n);
        if (editor.reminds.some(isCustom)) {
          editor.reminds = editor.reminds.filter((r) => !isCustom(r));
        } else {
          const lastDay = editor.reminds.filter((r) => r.unit === 'day').pop();
          editor.reminds.push({
            unit: 'day',
            n: Math.max(1, Number(editor.customDays) || 14),
            time: lastDay ? lastDay.time : notify.defaultTime
          });
          requestPerm();
        }
      } else {
        const [unit, raw] = key.split(':');
        const n = Number(raw);
        const idx = editor.reminds.findIndex((r) => r.unit === unit && r.n === n);
        if (idx > -1) {
          editor.reminds.splice(idx, 1);
        } else {
          if (unit === 'min' && !isClockTime(editor.time)) {
            toast('先在「截止时刻」填一个时间，分钟级提醒按它计算');
            break;
          }
          const lastDay = editor.reminds.filter((r) => r.unit === 'day').pop();
          editor.reminds.push(
            unit === 'min'
              ? { unit: 'min', n, time: '' }
              : { unit: 'day', n, time: lastDay ? lastDay.time : notify.defaultTime }
          );
          requestPerm();
        }
      }
      editor.reminds = normalizeReminds(editor.reminds);
      renderRemindChips();
      break;
    }
    case 'toggle-at-time': {
      if (!editor) break;
      const has = editor.reminds.some((r) => r.unit === 'min' && r.n === 0);
      if (!has && !isClockTime(editor.time || $('#evTime').value)) {
        toast('先在「截止时刻」填一个时间，到点提醒按它计算');
        break;
      }
      if (has) editor.reminds = editor.reminds.filter((r) => !(r.unit === 'min' && r.n === 0));
      else {
        editor.reminds.push({ unit: 'min', n: 0, time: '' });
        if (notifPerm !== 'granted') requestNotificationPermission();
      }
      editor.reminds = normalizeReminds(editor.reminds);
      renderRemindChips();
      break;
    }
    case 'toggle-folder':
    case 'toggle-sub':
      toggleFolder(el, el.dataset.key);
      break;
    case 'toggle-all':
      toggleAll();
      break;
    case 'sort-start':
      sorting = true;
      homeQuery = '';
      renderHome();
      break;
    case 'sort-done':
      sorting = false;
      renderHome();
      break;
    case 'move-cat':
      moveCatOrder(el.dataset.id, Number(el.dataset.dir));
      break;
    case 'move-event':
      moveEventOrder(el.dataset.id, Number(el.dataset.dir));
      break;
    case 'open-today':
      openTodaySheet();
      break;
    case 'today-close':
      closeTodaySheet();
      break;
    case 'home-mode':
      setHomeMode(el.dataset.mode);
      break;
    case 'search-clear':
      clearHomeSearch();
      break;
    case 'open-event': {
      /* 已滑开的行，点一下先收起，不打开详情 */
      const wrap = swipeWrapOf(el);
      if (wrap && wrap.classList.contains('open')) {
        closeEventSwipe();
        break;
      }
      openDetail(el.dataset.id);
      break;
    }
    case 'detail-close':
      closeDetail();
      break;
    case 'edit-event':
      closeEventSwipe();
      closeDetail();
      openEditor(state.events.find((e) => e.id === el.dataset.id) || null);
      break;
    case 'delete-event':
      closeEventSwipe();
      deleteEvent(el.dataset.id);
      break;

    case 'editor-close':
      closeEditor();
      break;
    case 'toggle-more':
      toggleMore();
      break;
    case 'editor-save':
      saveEditor();
      break;
    case 'clear-time':
      if (!editor) break;
      editor.time = '';
      $('#evTime').value = '';
      $('#timeClear').hidden = true;
      editor.reminds = editor.reminds.filter((r) => r.unit !== 'min');
      renderRemindChips();
      break;
    case 'clear-birth-year':
      if (!editor || editor.kind !== 'birthday') break;
      editor.birthYear = null;
      $('#birthYear').value = '';
      $('#birthYearClear').hidden = true;
      renderBirthPreview();
      renderMore();
      break;
    case 'pick-repeat': {
      if (!editor || editor.kind === 'birthday') break;
      const kind = el.dataset.repeat;
      if (!REPEAT_KINDS.includes(kind)) break;
      editor.repeat = kind;
      if (kind === 'lunarMonthly' || kind === 'lunarYearly') {
        if (!editor.lunar) {
          const l = lunarOfDate(editor.date);
          if (!l) {
            toast(`这一天超出农历可换算范围（${LUNAR_RANGE_TEXT}）`);
            editor.repeat = 'once';
            renderEditor();
            break;
          }
          editor.lunar = { m: l.m, d: l.d, leap: l.leap };
        }
        syncLunarDate();
      }
      renderEditor();
      break;
    }
    case 'pick-cat1':
      if (editor.cat1 === el.dataset.id) {
        editor.cat1 = '';
        editor.cat2 = '';
      } else {
        editor.cat1 = el.dataset.id;
        editor.cat2 = '';
      }
      renderChips();
      break;
    case 'pick-cat2':
      editor.cat2 = editor.cat2 === el.dataset.id ? '' : el.dataset.id;
      renderChips();
      break;

    case 'cal-prev':
    case 'cal-next':
      slideToMonth(act === 'cal-prev' ? -1 : 1);
      break;
    case 'cal-jump':
      toggleJump();
      break;
    case 'jump-year': {
      const dir = Number(el.dataset.dir);
      editor.viewY = Math.min(2100, Math.max(1900, editor.viewY + dir));
      renderJump();
      renderCalendar();
      break;
    }
    case 'jump-month':
      editor.viewM = Number(el.dataset.month);
      toggleJump(false);
      renderCalendar();
      break;
    case 'cal-today':
      pickDate(todayStr());
      break;
    case 'toggle-cal':
      toggleCal();
      break;
    case 'pick-date':
      pickDate(el.dataset.date);
      break;
    case 'pick-calendar':
      setCalendarMode(el.dataset.cal);
      break;
    case 'pick-lunar-month':
      if (!editor || !editor.lunar) break;
      editor.lunar = { ...editor.lunar, m: Number(el.dataset.m) };
      syncLunarDate();
      break;
    case 'pick-lunar-day':
      if (!editor || !editor.lunar) break;
      editor.lunar = { ...editor.lunar, d: Number(el.dataset.d) };
      syncLunarDate();
      break;
    case 'toggle-lunar-leap':
      if (!editor || !editor.lunar) break;
      editor.lunar = { ...editor.lunar, leap: !editor.lunar.leap };
      syncLunarDate();
      break;

    case 'add-cat1':
      openCatModal(null, null);
      break;
    case 'add-cat2':
      openCatModal(null, el.dataset.parent);
      break;
    case 'edit-cat':
      openCatModal(el.dataset.id, null);
      break;
    case 'delete-cat':
      removeCategory(el.dataset.id);
      break;
    case 'cat-menu':
      openCatMenu(el.dataset.id);
      break;
    case 'menu-cat-edit':
      editFromCatMenu();
      break;
    case 'menu-cat-delete':
      deleteFromCatMenu();
      break;
    case 'row-menu-close':
      closeCatMenu();
      break;
    case 'cat-cancel':
      closeCatModal();
      break;
    case 'cat-save':
      saveCategory();
      break;
    case 'cat-delete':
      if (catDraft && catDraft.id) removeCategory(catDraft.id);
      break;
    case 'pick-color':
      catDraft.color = el.dataset.color;
      renderSwatches();
      break;

    case 'confirm-ok':
      resolveConfirm(true);
      break;
    case 'confirm-cancel':
      resolveConfirm(false);
      break;

    case 'open-sync':
      openSyncSheet();
      break;
    case 'sync-close':
      closeSyncSheet();
      break;
    case 'pick-sync-mode':
      pickSyncMode(el.dataset.mode);
      break;
    case 'toggle-pass':
      togglePasswordVisible('davPass', 'passToggle');
      break;
    case 'toggle-pass-server':
      togglePasswordVisible('srvPass', 'srvPassToggle');
      break;
    case 'toggle-auto':
      toggleCloudAuto();
      break;
    case 'sync-connect':
      connectCloud();
      break;
    case 'sync-upload':
      uploadCloud(false);
      break;
    case 'sync-restore':
      restoreCloud();
      break;
    case 'restore-version':
      restoreCloudVersion(el.dataset.file);
      break;
    case 'sync-disconnect':
      disconnectCloud();
      break;
    default:
      break;
  }
});

$$('.layer').forEach((layer) => {
  layer.addEventListener('click', (event) => {
    if (event.target !== layer) return;
    if (layer.id === 'detailLayer') closeDetail();
    else if (layer.id === 'catLayer') closeCatModal();
    else if (layer.id === 'rowMenuLayer') closeCatMenu();
    else if (layer.id === 'syncLayer') closeSyncSheet();
    else if (layer.id === 'settingsLayer') closeSettingsSheet();
    else if (layer.id === 'updateLayer') closeUpdateLayer();
    else if (layer.id === 'exportLayer') closeExportLayer();
    else if (layer.id === 'shareLayer') closeShareLayer();
    else if (layer.id === 'todoSheetLayer') closeTodoSheet();
    else if (layer.id === 'remindLayer') closeRemindSheet();
    else if (layer.id === 'todayLayer') closeTodaySheet();
    else if (layer.id === 'confirmLayer') resolveConfirm(false);
  });
});

/* 详情 / 同步 / 提醒弹层：从 grabber 或标题栏往下拖可以关闭。
   拖动距离超过 96px，或者快速下滑（40px 内 220ms）都算关闭；否则回弹。 */
function bindSheetDrag(layerId, closeFn) {
  const layer = document.getElementById(layerId);
  if (!layer) return;
  const sheet = layer.querySelector('.sheet');
  if (!sheet) return;
  const zones = [layer.querySelector('.grabber'), layer.querySelector('.sheet-head')].filter(Boolean);
  let startY = 0;
  let dy = 0;
  let dragging = false;
  let startAt = 0;

  const reset = () => {
    sheet.classList.remove('dragging');
    sheet.style.transform = '';
  };

  const onDown = (event) => {
    if (event.button > 0) return;
    if (event.target.closest('button, input, textarea, select, a')) return;
    dragging = true;
    startY = event.clientY;
    startAt = Date.now();
    dy = 0;
    sheet.classList.add('dragging');
    sheet.style.transform = '';
  };

  const onMove = (event) => {
    if (!dragging) return;
    dy = Math.max(0, event.clientY - startY);
    sheet.style.transform = `translateY(${dy}px)`;
  };

  const onEnd = () => {
    if (!dragging) return;
    dragging = false;
    sheet.classList.remove('dragging');
    const fast = dy > 40 && Date.now() - startAt < 220;
    if (dy > 96 || fast) {
      sheet.style.transform = 'translateY(100%)';
      closeFn();
      window.setTimeout(() => {
        sheet.style.transform = '';
      }, 320);
    } else {
      reset();
    }
  };

  zones.forEach((zone) => zone.addEventListener('pointerdown', onDown));
  layer.addEventListener('pointermove', onMove);
  layer.addEventListener('pointerup', onEnd);
  layer.addEventListener('pointercancel', onEnd);
}

bindSheetDrag('detailLayer', closeDetail);
bindSheetDrag('syncLayer', closeSyncSheet);
bindSheetDrag('remindLayer', closeRemindSheet);

document.addEventListener('keydown', (event) => {
  if ((event.key === 'Enter' || event.key === ' ') && event.target.classList && event.target.classList.contains('hero')) {
    event.preventDefault();
    event.target.click();
  }
});

$('#evName').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    $('#evName').blur();
  }
});

$('#evName').addEventListener('input', () => {
  renderBirthPreview();
});

$('#birthYear').addEventListener('input', () => {
  if (!editor || editor.kind !== 'birthday') return;
  const raw = $('#birthYear').value.trim();
  editor.birthYear = raw ? Number(raw) : null;
  $('#birthYearClear').hidden = !raw;
  renderBirthPreview();
  renderMore();
});

$('#evNote').addEventListener('input', () => {
  if (!editor) return;
  editor.note = $('#evNote').value;
  renderMore();
});

$('#catName').addEventListener('input', () => {
  if (catDraft) catDraft.name = $('#catName').value;
});

$('#fabNew').addEventListener('click', () => {
  if (view === 'birth') openBirthdayEditor(null);
  else if (view === 'todo') {
    switchView('todo');
    $('#todoInput').focus();
  } else if (view === 'cats') openCatModal(null, null);
  else openEditor(null);
});

$('#todoCompose').addEventListener('submit', (event) => {
  event.preventDefault();
  addTodo();
});

/* 首页搜索：只重绘结果区，输入框和光标保持不动 */
document.addEventListener('input', (event) => {
  if (event.target.id !== 'homeSearch') return;
  homeQuery = event.target.value;
  const clear = $('.search-clear');
  if (clear) clear.hidden = !homeQuery;
  paintHomeList();
  updateHomeMeta();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && event.target.id === 'homeSearch') {
    event.preventDefault();
    event.target.blur();
  }
});

$('#notifyTime').addEventListener('change', () => {
  setNotifyDefaultTime($('#notifyTime').value);
});

$('#evTime').addEventListener('change', () => {
  if (!editor) return;
  const value = $('#evTime').value;
  editor.time = isClockTime(value) ? value : '';
  $('#timeClear').hidden = !editor.time;
  if (!editor.time && editor.reminds.some((r) => r.unit === 'min')) {
    editor.reminds = editor.reminds.filter((r) => r.unit !== 'min');
    toast('已清除截止时刻，按时刻的提醒也一并移除');
  }
  renderRemindChips();
  renderMore();
});

$('#intervalInput').addEventListener('input', () => {
  if (!editor || editor.repeat !== 'interval') return;
  const input = $('#intervalInput');
  const n = Math.round(Number(input.value));
  if (!Number.isFinite(n) || n < 1) return;
  editor.interval = Math.min(3650, n);
  renderRepeat();
  renderPicked();
});

$('#remindTimes').addEventListener('change', (event) => {
  const input = event.target.closest('input');
  if (!input || !editor) return;
  const key = input.dataset.key;
  const item = editor.reminds.find((r) => `${r.unit}:${r.n}` === key);
  if (!item) return;
  if (input.classList.contains('remind-days')) {
    const n = Math.round(Number(input.value));
    if (!Number.isFinite(n) || n < 1 || n > 3650) {
      input.value = item.n;
      return;
    }
    if (editor.reminds.some((r) => r !== item && r.unit === 'day' && r.n === n)) {
      toast('已经有一条相同的提前天数');
      input.value = item.n;
      return;
    }
    item.n = n;
    editor.customDays = n;
    editor.reminds = normalizeReminds(editor.reminds);
    renderRemindChips();
    return;
  }
  if (isClockTime(input.value)) item.time = input.value;
  else input.value = item.time;
});

window.addEventListener('scroll', () => {
  $('.topbar').classList.toggle('scrolled', window.scrollY > 4);
}, { passive: true });

function closeTopLayer() {
  if (!layerStack.length) return false;
  const el = layerStack[layerStack.length - 1];
  if (el.id === 'confirmLayer') resolveConfirm(false);
  else if (el.id === 'detailLayer') closeDetail();
  else if (el.id === 'catLayer') closeCatModal();
  else if (el.id === 'syncLayer') closeSyncSheet();
  else if (el.id === 'remindLayer') closeRemindSheet();
  else if (el.id === 'settingsLayer') closeSettingsSheet();
  else if (el.id === 'updateLayer') closeUpdateLayer();
  else if (el.id === 'exportLayer') closeExportLayer();
  else if (el.id === 'shareLayer') closeShareLayer();
  else if (el.id === 'todoSheetLayer') closeTodoSheet();
  else if (el.id === 'editorLayer') closeEditor();
  return true;
}

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (layerStack.length) closeTopLayer();
  else if (!$('#jumpPanel').hidden) toggleJump(false);
});

/* 安卓返回键：有弹层先关弹层，没有则退出 */
if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App) {
  window.Capacitor.Plugins.App.addListener('backButton', () => {
    if (!closeTopLayer()) window.Capacitor.Plugins.App.exitApp();
  });
  window.Capacitor.Plugins.App.addListener('resume', async () => {
    await checkNotificationPermission();
    if (notify.enabled && notifPerm === 'granted') refreshReminders();
    if (isRemindOpen()) renderRemindSheet(false);
    onUpdateResume();
    renderTopbar();
  });
}

/* 点开通知直达对应日子 / 生日：先收掉所有弹层，再打开目标 */
function openReminderTarget(extra) {
  if (!extra) return false;
  while (layerStack.length) {
    if (!closeTopLayer()) break;
  }
  if (extra.kind === 'birthday') {
    const b = state.birthdays.find((item) => item.id === extra.id);
    if (!b) return false;
    openBirthdayEditor(b);
    return true;
  }
  if (extra.kind === 'todo') {
    const todo = state.todos.find((item) => item.id === extra.id);
    if (!todo) return false;
    switchView('todo');
    window.setTimeout(() => {
      const row = document.querySelector(`.todo-row[data-id="${todo.id}"]`);
      if (row) {
        row.scrollIntoView({ block: 'center' });
        row.classList.add('flash');
        window.setTimeout(() => row.classList.remove('flash'), 1800);
      }
    }, 260);
    return true;
  }
  const ev = state.events.find((item) => item.id === extra.id);
  if (!ev) return false;
  openDetail(ev.id);
  return true;
}

const notifPlugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.LocalNotifications;
if (notifPlugin && notifPlugin.addListener) {
  notifPlugin.addListener('localNotificationActionPerformed', (action) => {
    const payload = action && (action.notification || action);
    const extra = payload && payload.extra;
    if (!extra) return;
    openReminderTarget(extra);
  });
}

/* 待办：长按拖拽排序；行尾「⋯」打开设置（置顶 / 截止日 / 当天提醒） */
document.addEventListener('pointerdown', (event) => {
  const row = event.target.closest('#todoBody .todo-row:not(.done)');
  if (!row || event.button > 0) return;
  /* 勾选、图钉和「⋯」各自有自己的操作，不参与拖拽 */
  if (event.target.closest('.todo-check, .mini-btn, [data-act="toggle-todo"]')) return;
  const id = row.dataset.id;
  todoPressPoint = { id, x: event.clientX, y: event.clientY, row, pointerId: event.pointerId };
  window.clearTimeout(todoPressTimer);
  todoPressTimer = window.setTimeout(() => {
    if (!todoPressPoint) return;
    const point = todoPressPoint;
    todoDrag = point;
    row.classList.add('dragging');
    suppressTodoClick = true;
    try {
      row.setPointerCapture(point.pointerId);
    } catch (err) {
      /* 部分 WebView 不支持捕获，文档级 pointermove 仍然可用 */
    }
    if (navigator.vibrate) navigator.vibrate(12);
  }, 420);
});

document.addEventListener('pointermove', (event) => {
  if (todoDrag) {
    event.preventDefault();
    const row = todoDrag.row;
    const list = row.parentElement;
    if (!list) return;
    if (event.clientY < 110) window.scrollBy(0, -14);
    else if (event.clientY > window.innerHeight - 150) window.scrollBy(0, 14);
    const under = document.elementFromPoint(event.clientX, event.clientY);
    const target = under && under.closest('#todoBody .todo-row:not(.done)');
    if (!target || target === row || target.parentElement !== list) return;
    /* 置顶项和非置顶项各自成组，拖拽不跨组，避免与「置顶始终靠前」打架 */
    if (target.classList.contains('pinned') !== row.classList.contains('pinned')) return;
    const rect = target.getBoundingClientRect();
    const after = event.clientY > rect.top + rect.height / 2;
    const next = after ? target.nextElementSibling : target;
    if (next === row || (next && next === row.nextElementSibling && after)) return;
    list.insertBefore(row, after ? target.nextElementSibling : target);
    return;
  }
  if (!todoPressPoint) return;
  if (Math.abs(event.clientX - todoPressPoint.x) > 12 || Math.abs(event.clientY - todoPressPoint.y) > 12) {
    window.clearTimeout(todoPressTimer);
    todoPressPoint = null;
  }
});

function endTodoPress() {
  window.clearTimeout(todoPressTimer);
  if (todoDrag) {
    const { row } = todoDrag;
    const rows = [...row.parentElement.querySelectorAll('.todo-row')];
    /* 视觉顺序写回 order：越靠上 order 越大，重渲染后保持不变 */
    rows.forEach((el, index) => {
      const todo = state.todos.find((t) => t.id === el.dataset.id);
      if (todo) todo.order = rows.length - index;
    });
    row.classList.remove('dragging');
    persist({ skipNotify: true });
    renderTodo();
    renderTopbar();
    todoDrag = null;
    window.setTimeout(() => {
      suppressTodoClick = false;
    }, 380);
  }
  todoPressPoint = null;
}

document.addEventListener('pointerup', endTodoPress);
document.addEventListener('pointercancel', endTodoPress);
document.addEventListener(
  'touchmove',
  (event) => {
    if ((todoDrag || eventDrag) && event.cancelable) event.preventDefault();
  },
  { passive: false }
);

if ($('#todoDue')) {
  $('#todoDue').addEventListener('change', () => {
    if (todoSheetId) setTodoDue($('#todoDue').value);
  });
}

/* ---------------------------- 启动 ---------------------------- */

bindCalendarSwipe();
bindTodoCalendarSwipe();
renderAll();
initNotify();
/* 原生接口是在 WebView 加载过程中注入的，启动末尾再同步一次主题，
   避免首次 applyUi 时还读不到系统深浅色 */
applyUi();
onUpdateAutoOpen();
