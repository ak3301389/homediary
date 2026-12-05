// Версия и дата сборки. Формат намеренно простой и однострочный —
// релиз-скрипт обновляет их регуляркой: const APP_VERSION = "x.y.z";
const APP_VERSION = "1.0.1";
const APP_BUILD_DATE = "05.12.2026";
// Сколько миллисекунд после возврата из шторки/фона глушим клики,
// чтобы первое касание не «провалилось» сквозь восстанавливающийся WebView.
const RESUME_GUARD_MS = 500;

// Среда запуска. Electron-обёртка (main.js) поднимает локальный сервер строго
// на 127.0.0.1:45823, Android — Capacitor WebView. От этого зависит, как
// показывать уведомления (нативный тост /api/notify) и как искать обновления.
const IS_ELECTRON = location.hostname === "127.0.0.1" && location.port === "45823";
const IS_ANDROID = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

// GitHub-репозиторий релизов: из него Android берёт APK последнего релиза.
const RELEASES_REPO = "ak3301389/homediary";

const TZ_OFFSET_HOURS = 10;
const LS_TASKS = "home_tasks_v1";
const LS_LOG = "home_log_v1";
const LS_SETTINGS = "home_settings_v1";
const LS_SNOOZES = "home_snoozes_v1";
const LS_UPDATED = "home_updated_at";

const DEFAULT_SETTINGS = {
  notif_enabled: false,
  repeat_minutes: 5,
  quiet_enabled: true,
  quiet_from: "22:00",
  quiet_to: "08:00",
};

function nowVlad() {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  return new Date(utcMs + TZ_OFFSET_HOURS * 3600000);
}

function vladToIsoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// Дата Владивостока (UTC+10) из абсолютной метки времени (мс).
// Считаем вручную через TZ_OFFSET_HOURS, не доверяя системному поясу браузера.
function vladDateFromMs(ms) {
  const localOffsetMs = new Date().getTimezoneOffset() * 60000;
  return new Date(ms + localOffsetMs + TZ_OFFSET_HOURS * 3600000);
}

// Текст «Отложено до ...» строго по Владивостоку: HH:MM,
// «завтра HH:MM» или «DD.MM.YYYY HH:MM», если дата откладывания не сегодняшняя.
function formatSnoozeUntil(ms) {
  const d = vladDateFromMs(ms);
  const p = n => String(n).padStart(2, "0");
  const hhmm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const todayIso = vladToIsoDate(nowVlad());
  const snoozeIso = vladToIsoDate(d);
  if (snoozeIso === todayIso) return hhmm;
  if (snoozeIso === addInterval(todayIso, 1, "days")) return `завтра ${hhmm}`;
  return `${formatRuDate(snoozeIso)} ${hhmm}`;
}

function parseIsoDate(s) {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function addInterval(isoDate, value, unit) {
  const d = parseIsoDate(isoDate);
  if (unit === "days") {
    d.setDate(d.getDate() + value);
  } else if (unit === "weeks") {
    d.setDate(d.getDate() + value * 7);
  } else if (unit === "months") {
    const day = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + value);
    const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, lastDay));
  }
  return vladToIsoDate(d);
}

function daysBetween(fromIso, toIso) {
  const a = parseIsoDate(fromIso).getTime();
  const b = parseIsoDate(toIso).getTime();
  return Math.round((b - a) / 86400000);
}

function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function save(key, val) {
  localStorage.setItem(key, JSON.stringify(val));
}

let tasks = load(LS_TASKS, []);
let log = load(LS_LOG, []);
let settings = { ...DEFAULT_SETTINGS, ...load(LS_SETTINGS, {}) };
let snoozes = load(LS_SNOOZES, {});

function persistLocal() {
  save(LS_TASKS, tasks);
  save(LS_LOG, log);
  save(LS_SETTINGS, settings);
  save(LS_SNOOZES, snoozes);
  // Метка должна строго возрастать: Date.now() у двух быстрых правок
  // подряд может совпасть, и тогда облако/localStorage выглядят «одной
  // версией», а сравнение при загрузке не увидит более новых данных.
  const prevMs = Date.parse(localStorage.getItem(LS_UPDATED) || "") || 0;
  const nextMs = Math.max(Date.now(), prevMs + 1);
  localStorage.setItem(LS_UPDATED, new Date(nextMs).toISOString());
}

function persistAll() {
  persistLocal();
  if (window.currentUser && window.saveToCloud) {
    window.saveToCloud(window.currentUser.uid);
  }
}

// Синхронизация календаря с GitHub — только по реальным изменениям задач
// и с дебаунсом, чтобы не спамить API (раньше вызывалась из каждого persistAll,
// в том числе каждые несколько минут из tick()).
let calSyncTimer = null;
function scheduleCalendarSync() {
  if (typeof syncCalendarToGitHub !== "function") return;
  if (!localStorage.getItem("gh_token") || !localStorage.getItem("cal_url")) return;
  if (calSyncTimer) clearTimeout(calSyncTimer);
  calSyncTimer = setTimeout(() => {
    calSyncTimer = null;
    syncCalendarToGitHub();
  }, 1500);
}

function taskStatus(task) {
  const today = vladToIsoDate(nowVlad());
  const diff = daysBetween(today, task.next_due);
  // Разовая задача не имеет интервала, поэтому прогресс считаем не по циклу,
  // а по времени от создания (created_at) до срока (next_due): 0% — только
  // создали, 100% — срок наступил. Цвет берётся из того же правила по остатку
  // дней, что и у повторяющихся, — чтобы одинаковый diff давал одинаковый цвет.
  let pct = 0;
  if (task.interval_unit === "once") {
    if (diff <= 0) {
      // Сегодня или просрочена — задача «дозрела» до 100%.
      pct = 100;
    } else if (task.created_at && task.created_at < task.next_due) {
      const totalDays = daysBetween(task.created_at, task.next_due);
      const elapsedDays = Math.max(0, daysBetween(task.created_at, today));
      pct = Math.min(100, Math.round((elapsedDays / totalDays) * 100));
    } else {
      // Старые разовые задачи без created_at: условное окно 7 дней до срока,
      // чтобы прогресс всё равно рос плавно, а не прыгал с 0 сразу на 100.
      pct = Math.max(0, Math.min(100, Math.round(((7 - diff) / 7) * 100)));
    }
  } else {
    const intervalDays = intervalToDays(task.interval_value, task.interval_unit);
    let elapsed;
    if (task.last_done) {
      elapsed = daysBetween(task.last_done, today);
    } else {
      elapsed = intervalDays - diff;
    }
    if (elapsed < 0) elapsed = 0;
    pct = intervalDays > 0
      ? Math.max(0, Math.min(100, Math.round((elapsed / intervalDays) * 100)))
      : 0;
  }
  // Единое правило цвета по остатку дней (не зависит от длины цикла):
  // просрочено → красный; сегодня/завтра → оранжевый; 2-3 дня или пройдено
  // >= 0.5 цикла → жёлтый; иначе → зелёный.
  if (diff < 0) return { status: "overdue", days: diff, pct: 100, leftDays: diff };
  if (diff === 0 || diff === 1) return { status: "soon", days: diff, pct, leftDays: diff };
  const halfCyclePassed = pct / 100 >= 0.5;
  if (diff === 2 || diff === 3 || halfCyclePassed) {
    return { status: "warn", days: diff, pct, leftDays: diff };
  }
  return { status: "ok", days: diff, pct, leftDays: diff };
}

function intervalToDays(value, unit) {
  if (unit === "days") return value;
  if (unit === "weeks") return value * 7;
  if (unit === "months") return value * 30;
  return value;
}

// Разовая задача (unit === "once") не имеет интервала: поле числа прячем
// и снимаем у него required, чтобы оно не мешало и не блокировало submit.
function syncIntervalInputVisibility(input, unit) {
  if (!input) return;
  const isOnce = unit === "once";
  input.style.display = isOnce ? "none" : "";
  input.disabled = isOnce;
  input.required = !isOnce;
}

function renderTasks() {
  const box = document.getElementById("tasks-list");
  box.innerHTML = "";
  if (!tasks.length) {
    box.innerHTML = `<div class="muted">Пока нет задач. Добавь первую выше.</div>`;
    return;
  }
  const sorted = [...tasks].sort((a, b) => a.next_due.localeCompare(b.next_due));
  for (const t of sorted) {
    const st = taskStatus(t);
    const div = document.createElement("div");
    div.className = `task ${st.status}`;
    div.setAttribute("data-id", t.id);
    const dueText = st.days < 0
      ? `просрочено на ${-st.days} дн.`
      : st.days === 0 ? "сегодня" : `через ${st.days} дн.`;
    const periodText = t.interval_unit === "once"
      ? (t.created_at ? `Разовая (от ${formatRuDate(t.created_at)})` : "Разовая")
      : `каждые ${t.interval_value} ${unitRu(t.interval_unit, t.interval_value)}`;
    // Активное откладывание: показываем время по Владивостоку, а не по системе.
    const snoozeUntil = Number(snoozes[t.id]) || 0;
    const snoozeHtml = snoozeUntil > Date.now()
      ? `<span style="color: #dd6b20; font-weight: bold;">⏳ Отложено до ${formatSnoozeUntil(snoozeUntil)} · </span>`
      : "";

    div.innerHTML = `
      <div class="task-info">
        <div class="task-title">
          ${escapeHtml(t.title)}
          <span class="task-pct">${st.pct}%</span>
        </div>
        <div class="task-meta">
          ${snoozeHtml}
          ${t.note ? escapeHtml(t.note) + " · " : ""}
          ${periodText} ·
          ${formatRuDate(t.next_due)} (${dueText})
        </div>
        <div class="task-progress">
          <span style="width: ${st.pct}%"></span>
        </div>
      </div>
      <div class="task-actions">
        <button class="btn-icon btn-done" data-done="${t.id}" title="Выполнено">✔</button>
        <button class="btn-icon btn-postpone" data-postpone="${t.id}" title="Перенести на завтра">+1 д.</button>
        <button class="btn-icon btn-del" data-del="${t.id}" title="Удалить">✕</button>
      </div>
    `;
    box.appendChild(div);
  }
}

function pluralRu(n, one, few, many) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}

function unitRu(unit, v) {
  if (unit === "days") return pluralRu(v, "день", "дня", "дней");
  if (unit === "weeks") return pluralRu(v, "неделю", "недели", "недель");
  return pluralRu(v, "месяц", "месяца", "месяцев");
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function renderLog() {
  const box = document.getElementById("log-list");
  // Пилюля-счётчик в заголовке спойлера показывает полное число записей
  // журнала, даже если в списке отрисованы только последние 100.
  const badge = document.getElementById("log-count-badge");
  if (badge) badge.textContent = String(log.length);
  box.innerHTML = "";
  if (!log.length) {
    box.innerHTML = `<div class="muted">Журнал пуст.</div>`;
    return;
  }
  for (const e of log.slice(0, 100)) {
    const div = document.createElement("div");
    div.className = "log-item";
    div.textContent = `${formatRuDate(e.done_at_vlad)} — ${e.title}`;
    box.appendChild(div);
  }
}

// Тумблер «Системные уведомления» показывает РЕАЛЬНОЕ разрешение браузера/
// WebView: снять выданное разрешение из JS нельзя, поэтому единственный
// честный источник состояния — Notification.permission.
function updateNotifPermToggleState() {
  const toggle = document.getElementById("notif_perm_toggle");
  if (!toggle) return;
  toggle.checked = ("Notification" in window) && Notification.permission === "granted";
}

// Зависимые поля настроек: пока выключены «Напоминания» / «Тихие часы»,
// соответствующие блоки гасим классом .is-disabled и блокируем контролы.
function syncSettingsDisabledState() {
  const notifEnabled = document.getElementById("notif_enabled");
  const repeatInput = document.getElementById("repeat_minutes");
  const permToggle = document.getElementById("notif_perm_toggle");
  const notifDependent = document.getElementById("notif-dependent");
  const notifOn = !!(notifEnabled && notifEnabled.checked);
  if (repeatInput) repeatInput.disabled = !notifOn;
  if (permToggle) permToggle.disabled = !notifOn;
  if (notifDependent) notifDependent.classList.toggle("is-disabled", !notifOn);

  const quietEnabled = document.getElementById("quiet_enabled");
  const quietDependent = document.getElementById("quiet-dependent");
  const quietOn = !!(quietEnabled && quietEnabled.checked);
  for (const id of ["quiet_from_h", "quiet_from_m", "quiet_to_h", "quiet_to_m"]) {
    const el = document.getElementById(id);
    if (el) el.disabled = !quietOn;
  }
  if (quietDependent) quietDependent.classList.toggle("is-disabled", !quietOn);
}

// "22:00" -> ["22", "00"]. Невалидное значение схлопываем в 00:00,
// чтобы селекторы не оставались в «пустом» состоянии.
function parseTimeParts(value) {
  const parts = String(value || "").split(":");
  const h = Math.min(23, Math.max(0, parseInt(parts[0], 10) || 0));
  const m = Math.min(59, Math.max(0, parseInt(parts[1], 10) || 0));
  return [String(h).padStart(2, "0"), String(m).padStart(2, "0")];
}

// Значение из настроек -> пара листающихся селекторов #quiet_<prefix>_h/_m.
function applyQuietTimeToSelects(prefix, value) {
  const [h, m] = parseTimeParts(value);
  const hours = document.getElementById(`quiet_${prefix}_h`);
  const minutes = document.getElementById(`quiet_${prefix}_m`);
  if (hours) hours.value = h;
  if (minutes) minutes.value = m;
}

// Селекторы -> скрытый input #quiet_from / #quiet_to, который читает submit формы.
function syncQuietTimeToHidden(prefix) {
  const hours = document.getElementById(`quiet_${prefix}_h`);
  const minutes = document.getElementById(`quiet_${prefix}_m`);
  const hidden = document.getElementById(`quiet_${prefix}`);
  if (!hidden) return;
  hidden.value = `${hours ? hours.value : "00"}:${minutes ? minutes.value : "00"}`;
}

function renderSettings() {
  const f = document.getElementById("settings-form");
  if (!f) return;
  f.notif_enabled.checked = !!settings.notif_enabled;
  f.repeat_minutes.value = settings.repeat_minutes;
  f.quiet_enabled.checked = !!settings.quiet_enabled;
  f.quiet_from.value = settings.quiet_from;
  f.quiet_to.value = settings.quiet_to;
  // Капсульные селекторы времени — визуальная часть тех же quiet_from/quiet_to.
  applyQuietTimeToSelects("from", settings.quiet_from);
  applyQuietTimeToSelects("to", settings.quiet_to);
  updateNotifPermToggleState();
  syncSettingsDisabledState();
}

function markDone(id) {
  const t = tasks.find(x => x.id === id);
  if (!t) return;
  const todayIso = vladToIsoDate(nowVlad());
  const isOnce = t.interval_unit === "once";
  // Разовую задачу не переносим: выполнили — убираем из списка.
  if (!isOnce) {
    t.last_done = todayIso;
    t.next_due = addInterval(todayIso, t.interval_value, t.interval_unit);
  }
  delete snoozes[id];
  delete lastNotifiedAt[id];
  log.unshift({
    task_id: id,
    title: t.title,
    done_at_vlad: formatVladDateTime(nowVlad()),
  });
  if (log.length > 500) log = log.slice(0, 500);
  if (isOnce) tasks = tasks.filter(x => x.id !== id);
  persistAll();
  scheduleCalendarSync();
  renderAll();
  hideAlert();
}

function snoozeTask(id, minutes) {
  // «1 день» (1440 мин) — это не откладывание по таймеру, а честный перенос
  // срока на следующий день: задача не должна висеть в статусе «сегодня».
  if (minutes >= 1440) {
    postponeOneDay(id);
    scheduleTick();
    return;
  }
  // Короткие периоды — обычный snooze до абсолютного момента времени.
  snoozes[id] = Date.now() + minutes * 60000;
  persistAll();
  hideAlert();
  renderTasks();
  scheduleTick();
}

function deleteTask(id) {
  if (!confirm("Удалить задачу?")) return;
  tasks = tasks.filter(t => t.id !== id);
  delete snoozes[id];
  delete lastNotifiedAt[id];
  persistAll();
  scheduleCalendarSync();
  renderAll();
}

// Перенос срока задачи на один день вперёд.
// База: просроченная/сегодняшняя задача — от сегодня, будущая — от своего срока.
function postponeOneDay(id) {
  const t = tasks.find(x => x.id === id);
  if (!t) return;
  const todayIso = vladToIsoDate(nowVlad());
  const baseDate = t.next_due && t.next_due > todayIso ? t.next_due : todayIso;
  t.next_due = addInterval(baseDate, 1, "days");
  delete snoozes[id];
  delete lastNotifiedAt[id];
  if (alertTaskId === id) hideAlert();
  persistAll();
  if (typeof scheduleCalendarSync === "function") scheduleCalendarSync();
  renderAll();
}

function formatVladDateTime(d) {
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// Отображение дат в интерфейсе — только DD.MM.YYYY (хранение остаётся ISO YYYY-MM-DD).
// Принимает "YYYY-MM-DD" или строку, начинающуюся с неё ("YYYY-MM-DD HH:mm"):
// время, если оно есть, сохраняется как есть. Неразобранное значение возвращается без изменений.
function formatRuDate(isoStr) {
  if (!isoStr) return "";
  const m = String(isoStr).match(/^(\d{4})-(\d{2})-(\d{2})([\s\S]*)$/);
  if (!m) return String(isoStr);
  return `${m[3]}.${m[2]}.${m[1]}${m[4]}`;
}

let alertTaskId = null;

// Время последнего автоматического напоминания (звук/Notification) по задаче.
// Живёт ТОЛЬКО в памяти вкладки: в snoozes не пишем, иначе карточка показывала бы
// «⏳ Отложено до ...» без единого действия пользователя и задача «залипала» бы
// отложенной после каждой перезагрузки.
const lastNotifiedAt = {};

function showAlertFor(task) {
  alertTaskId = task.id;
  const bar = document.getElementById("alert-bar");
  document.getElementById("alert-text").textContent = `Пора: ${task.title} (срок ${formatRuDate(task.next_due)})`;
  bar.classList.remove("hidden");
  bar.style.display = "flex";
}

function hideAlert() {
  alertTaskId = null;
  const bar = document.getElementById("alert-bar");
  bar.classList.add("hidden");
  bar.style.display = "none";
}

function inQuietHours() {
  if (!settings.quiet_enabled) return false;
  const now = nowVlad();
  const cur = now.getHours() * 60 + now.getMinutes();
  const [fh, fm] = settings.quiet_from.split(":").map(Number);
  const [th, tm] = settings.quiet_to.split(":").map(Number);
  const from = fh * 60 + fm, to = th * 60 + tm;
  if (from === to) return false;
  return from < to ? (cur >= from && cur < to) : (cur >= from || cur < to);
}

function notify(title, body) {
  if (!settings.notif_enabled) return;
  if (inQuietHours()) return;

  // Android: системное уведомление показывает нативный плагин AndroidUpdater
  // (канал IMPORTANCE_HIGH со звуком и вибрацией). Web Notifications в WebView
  // зависят от разрешения POST_NOTIFICATIONS, которое веб-API не отражает,
  // поэтому проверку Notification.permission для Android пропускаем.
  if (IS_ANDROID) {
    const plugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.AndroidUpdater;
    if (plugin && typeof plugin.showNotification === "function") {
      plugin.showNotification({ title, body }).catch(() => { });
      return;
    }
  }

  if (Notification.permission !== "granted") return;

  try {
    const audio = new Audio("notification.mp3");
    audio.volume = 1.0; // Громкость от 0.0 до 1.0
    audio.play().catch(err => {
      console.log("Браузер заблокировал звук. Нужно сначала кликнуть по странице.", err);
    });

    new Notification(title, { body, icon: "icon-192.png", tag: "home-task" });

    // В Electron дополнительно просим main.js показать нативный тост Windows:
    // он привязан к appId, живёт в системном центре уведомлений и не зависит
    // от разрешений WebView. Звук при этом играет сам app.js (notification.mp3),
    // поэтому тост в main.js создаётся с silent: true.
    if (IS_ELECTRON) {
      fetch("/api/notify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, body }),
      }).catch(() => { });
    }
  } catch (e) { }
}
let tickTimer = null;

function scheduleTick() {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = setInterval(tick, 30000);
  tick();
}

function tick() {
  const todayIso = vladToIsoDate(nowVlad());
  const nowMs = Date.now();
  const isQuiet = inQuietHours();

  // Задачи, срок которых наступил (diff <= 0) и которые пользователь НЕ отложил
  // вручную. Именно этот список задаёт видимость баннера #alert-bar: тихие часы и
  // интервалы повторов на него не влияют, поэтому после перезагрузки страницы
  // баннер остаётся на экране, пока не нажато «Выполнено», «Отложить» или «+1 д.».
  const dueTasks = tasks.filter(t => {
    if (daysBetween(todayIso, t.next_due) > 0) return false;
    // Активное откладывание — жёсткий стоп: пока snooze не истёк, задачу не трогаем.
    const snoozeUntil = Number(snoozes[t.id]) || 0;
    return snoozeUntil <= nowMs;
  });

  if (!dueTasks.length) {
    hideAlert();
  } else if (alertTaskId === null || !dueTasks.find(t => t.id === alertTaskId)) {
    showAlertFor(dueTasks[0]);
  }

  // Звук и системные уведомления повторяем не чаще settings.repeat_minutes,
  // но отметку держим в памяти (lastNotifiedAt), а не в snoozes: автоматический
  // повтор не должен выглядеть как ручное откладывание задачи.
  if (!isQuiet && dueTasks.length) {
    for (const t of dueTasks) {
      const lastAt = Number(lastNotifiedAt[t.id]) || 0;
      if (nowMs - lastAt < settings.repeat_minutes * 60000) continue;
      lastNotifiedAt[t.id] = nowMs;
      const title = daysBetween(todayIso, t.next_due) < 0
        ? "Бытовая задача просрочена"
        : "Задача на сегодня";
      notify(title, `${t.title} — срок ${formatRuDate(t.next_due)}`);
    }
  }
  renderTasks();
}

document.getElementById("add-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target;
  const title = f.title.value.trim();
  if (!title) return;
  const firstDue = f.first_due.value || vladToIsoDate(nowVlad());
  const unit = f.interval_unit.value;
  const task = {
    id: Date.now(),
    title,
    note: f.note.value.trim(),
    interval_value: unit === "once" ? 1 : Math.max(1, Number(f.interval_value.value) || 1),
    interval_unit: unit,
    last_done: null,
    next_due: firstDue,
    // Дата создания (по Владивостоку) нужна для плавного прогресса разовой задачи.
    ...(unit === "once" ? { created_at: vladToIsoDate(nowVlad()) } : {}),
  };
  tasks.push(task);
  persistAll();
  scheduleCalendarSync();
  f.reset();
  syncIntervalInputVisibility(f.interval_value, f.interval_unit.value);
  closeAddModal();
  renderAll();
});

document.getElementById("add-form").interval_unit.addEventListener("change", (e) => {
  const f = document.getElementById("add-form");
  syncIntervalInputVisibility(f.interval_value, e.target.value);
});

document.getElementById("settings-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target;
  settings.notif_enabled = f.notif_enabled.checked;
  settings.repeat_minutes = Math.max(1, Number(f.repeat_minutes.value) || 5);
  settings.quiet_enabled = f.quiet_enabled.checked;
  settings.quiet_from = f.quiet_from.value || "22:00";
  settings.quiet_to = f.quiet_to.value || "08:00";
  persistAll();
  document.getElementById("settings-status").textContent = "Сохранено.";
  setTimeout(() => document.getElementById("settings-status").textContent = "", 2000);
  scheduleTick();
});

// ---------------------------------------------------------------------------
//  Модалки «Новая задача» и «Настройки»
//    Открытие/закрытие по кнопкам, клику по оверлею и Escape.
// ---------------------------------------------------------------------------
const addModalEl = document.getElementById("add-modal");
const settingsModalEl = document.getElementById("settings-modal");

function openAddModal() {
  const form = document.getElementById("add-form");
  // Дата первого напоминания по умолчанию — сегодня по Владивостоку.
  if (form && form.first_due && !form.first_due.value) {
    form.first_due.value = vladToIsoDate(nowVlad());
  }
  if (addModalEl) addModalEl.classList.remove("hidden");
}

function closeAddModal() {
  if (addModalEl) addModalEl.classList.add("hidden");
}

function openSettingsModal() {
  // При открытии подтягиваем настройки из памяти, статус разрешения
  // уведомлений и блокировку зависимых полей.
  renderSettings();
  if (settingsModalEl) settingsModalEl.classList.remove("hidden");
}

function closeSettingsModal() {
  if (settingsModalEl) settingsModalEl.classList.add("hidden");
  const status = document.getElementById("settings-status");
  if (status) status.textContent = "";
}

const btnOpenAdd = document.getElementById("btn-open-add");
if (btnOpenAdd) btnOpenAdd.addEventListener("click", openAddModal);
const btnCloseAdd = document.getElementById("btn-close-add");
if (btnCloseAdd) btnCloseAdd.addEventListener("click", closeAddModal);
if (addModalEl) {
  addModalEl.addEventListener("click", (e) => {
    if (e.target === addModalEl) closeAddModal();
  });
}

const btnOpenSettings = document.getElementById("btn-open-settings");
if (btnOpenSettings) btnOpenSettings.addEventListener("click", openSettingsModal);
const btnCloseSettings = document.getElementById("btn-close-settings");
if (btnCloseSettings) btnCloseSettings.addEventListener("click", closeSettingsModal);
if (settingsModalEl) {
  settingsModalEl.addEventListener("click", (e) => {
    if (e.target === settingsModalEl) closeSettingsModal();
  });
}

// Escape закрывает верхнюю открытую модалку (сначала «Новую задачу»).
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" && e.key !== "Esc") return;
  if (addModalEl && !addModalEl.classList.contains("hidden")) {
    closeAddModal();
    return;
  }
  if (settingsModalEl && !settingsModalEl.classList.contains("hidden")) closeSettingsModal();
});

// Зависимые блоки настроек переключаются сразу по изменению тумблеров.
const notifEnabledEl = document.getElementById("notif_enabled");
if (notifEnabledEl) notifEnabledEl.addEventListener("change", syncSettingsDisabledState);
const quietEnabledEl = document.getElementById("quiet_enabled");
if (quietEnabledEl) quietEnabledEl.addEventListener("change", syncSettingsDisabledState);

// Листающиеся селекторы времени синхронизируются со скрытыми quiet_from/quiet_to.
for (const prefix of ["from", "to"]) {
  for (const part of ["h", "m"]) {
    const sel = document.getElementById(`quiet_${prefix}_${part}`);
    if (sel) sel.addEventListener("change", () => syncQuietTimeToHidden(prefix));
  }
}

// Тумблер «Системные уведомления»: включение запрашивает разрешение
// (Android — нативный диалог через AndroidUpdater, браузер — Notification API),
// после ответа тумблер отражает фактическое состояние.
const notifPermToggleEl = document.getElementById("notif_perm_toggle");
if (notifPermToggleEl) {
  notifPermToggleEl.addEventListener("change", async (e) => {
    const toggle = e.target;
    const status = document.getElementById("settings-status");
    // Снять выданное разрешение из JS нельзя: тумблер просто вернётся
    // к реальному состоянию при следующем открытии настроек.
    if (!toggle.checked) return;
    toggle.disabled = true;
    let granted = false;
    try {
      if (IS_ANDROID) {
        const plugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.AndroidUpdater;
        if (plugin && typeof plugin.requestNotificationPermission === "function") {
          await plugin.requestNotificationPermission();
          granted = true;
        }
      }
      if (!granted) {
        if (!("Notification" in window)) {
          if (status) status.textContent = "Браузер не поддерживает уведомления.";
          toggle.checked = false;
          return;
        }
        granted = (await Notification.requestPermission()) === "granted";
      }
    } catch (err) {
      if (status) status.textContent = `Не удалось запросить разрешение: ${err.message}`;
      toggle.checked = false;
      return;
    } finally {
      toggle.disabled = false;
      syncSettingsDisabledState();
    }
    toggle.checked = granted;
    if (status) {
      status.textContent = granted
        ? "Системные уведомления разрешены."
        : "Разрешение не выдано.";
    }
  });
}

document.getElementById("tasks-list").addEventListener("click", (e) => {
  const doneId = e.target.getAttribute("data-done");
  const snoozeId = e.target.getAttribute("data-snooze");
  const delId = e.target.getAttribute("data-del");
  const postponeId = e.target.getAttribute("data-postpone");
  if (doneId) markDone(Number(doneId));
  if (delId) deleteTask(Number(delId));
  if (snoozeId) openSnoozeModal(Number(snoozeId));
  if (postponeId) {
    postponeOneDay(Number(postponeId));
    scheduleTick();
  }

  if (!doneId && !snoozeId && !delId && !postponeId) {
    const taskDiv = e.target.closest(".task");
    if (taskDiv) openEditModal(Number(taskDiv.getAttribute("data-id")));
  }
});

window.openEditModal = function (id) {
  const t = tasks.find(x => x.id === id);
  if (!t) return;
  const f = document.getElementById("edit-form");
  f.edit_id.value = id;
  f.edit_title.value = t.title;
  f.edit_note.value = t.note || "";
  f.edit_interval_value.value = t.interval_value;
  f.edit_interval_unit.value = t.interval_unit;
  f.edit_next_due.value = t.next_due;
  syncIntervalInputVisibility(f.edit_interval_value, t.interval_unit);
  document.getElementById("edit-modal").classList.remove("hidden");
};

window.closeEditModal = function () {
  document.getElementById("edit-modal").classList.add("hidden");
};

document.getElementById("edit-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target;
  const id = Number(f.edit_id.value);
  const t = tasks.find(x => x.id === id);
  if (!t) return;
  const unit = f.edit_interval_unit.value;
  t.title = f.edit_title.value.trim();
  t.note = f.edit_note.value.trim();
  t.interval_value = unit === "once" ? 1 : Math.max(1, Number(f.edit_interval_value.value) || 1);
  t.interval_unit = unit;
  t.next_due = f.edit_next_due.value || t.next_due || vladToIsoDate(nowVlad());
  // Прогресс разовой задачи отсчитывается от даты создания: у старой задачи
  // сохраняем уже записанный created_at, иначе ставим сегодняшнюю дату.
  if (unit === "once") {
    t.created_at = t.created_at || vladToIsoDate(nowVlad());
  }
  // Ручное редактирование сбрасывает старое откладывание.
  delete snoozes[id];
  persistAll();
  scheduleCalendarSync();
  renderAll();
  closeEditModal();
});

document.getElementById("edit-form").edit_interval_unit.addEventListener("change", (e) => {
  const f = document.getElementById("edit-form");
  syncIntervalInputVisibility(f.edit_interval_value, e.target.value);
});

let currentSnoozeTaskId = null;
window.openSnoozeModal = function (id) {
  currentSnoozeTaskId = id;
  const t = tasks.find(x => x.id === id);
  if (!t) return;
  document.getElementById("snooze-task-title").textContent = t.title;
  document.getElementById("snooze-modal").classList.remove("hidden");
};

window.closeSnoozeModal = function () {
  currentSnoozeTaskId = null;
  document.getElementById("snooze-modal").classList.add("hidden");
};

window.confirmSnooze = function (minutes) {
  if (currentSnoozeTaskId !== null) {
    snoozeTask(currentSnoozeTaskId, minutes);
    closeSnoozeModal();
  }
};

document.getElementById("btn-done").addEventListener("click", () => {
  if (alertTaskId !== null) markDone(alertTaskId);
});

document.getElementById("btn-snooze").addEventListener("click", () => {
  if (alertTaskId === null) return;
  openSnoozeModal(alertTaskId);
});

// «+1 д.» прямо в баннере: переносим срок на завтра и сразу пересчитываем,
// какой активный баннер показывать следующим.
document.getElementById("btn-postpone").addEventListener("click", () => {
  if (alertTaskId === null) return;
  postponeOneDay(alertTaskId);
  scheduleTick();
});

function updateLocalClock() {
  const el = document.getElementById("local-clock");
  if (!el) return;
  // Время в шапке — строго по Владивостоку (UTC+10), через тот же nowVlad(),
  // что и даты задач. Иначе часы показывали бы пояс устройства и расходились
  // с «сегодня / через N дн.» в списке задач.
  const now = nowVlad();
  const days = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
  const months = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
  const p = n => String(n).padStart(2, "0");
  el.textContent = `Владивосток (UTC+10) · ${days[now.getDay()]}, ${now.getDate()} ${months[now.getMonth()]} ${now.getFullYear()} · ${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`;
}

function renderAll() {
  renderTasks();
  renderLog();
  renderSettings();
  updateLocalClock();
}

function registerSW() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => { });
  }
}

// Платформа: внутри Capacitor (Android WebView) включаем «нативный» режим.
// Класс is-android даёт шапке и баннеру отступ под системную шторку.
function initPlatformClass() {
  const cap = window.Capacitor;
  const isNative = !!(cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform());
  if (isNative) document.body.classList.add("is-android");
}

// Версия сборки в самом низу карточки «Настройки».
function renderAppVersion() {
  const el = document.getElementById("app-version-info");
  if (el) el.textContent = `Версия ${APP_VERSION} (${APP_BUILD_DATE})`;
}

// ---------------------------------------------------------------------------
//  Проверка обновлений
//    Electron — main.js уже содержит electron-updater, поэтому фронт только
//    дёргает /api/update/check, читает прогресс из /api/update/status и
//    запускает /api/update/download; установку (quitAndInstall) делает main.js.
//    Android  — последний релиз GitHub + нативный мост AndroidUpdater.
// ---------------------------------------------------------------------------
let updatePollTimer = null;

function setUpdateStatusText(text, tone) {
  const el = document.getElementById("update-status");
  if (!el) return;
  el.textContent = text || "";
  el.style.color = tone === "error" ? "#c53030" : tone === "ok" ? "#2f855a" : "";
}

// Числовые части версии: "v1.2.3-beta" -> [1, 2, 3, 0].
function versionParts(value) {
  return String(value || "")
    .replace(/^v/i, "")
    .split(/[.\-+]/)
    .map(part => parseInt(part, 10) || 0);
}

function isNewerVersion(candidate, current) {
  const a = versionParts(candidate);
  const b = versionParts(current);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const left = a[i] || 0;
    const right = b[i] || 0;
    if (left !== right) return left > right;
  }
  return false;
}

function stopUpdatePolling() {
  if (updatePollTimer) {
    clearInterval(updatePollTimer);
    updatePollTimer = null;
  }
}

async function readUpdateStatus() {
  const res = await fetch("/api/update/status", { cache: "no-store" });
  const data = await res.json();
  return data && data.update ? data.update : null;
}

async function postUpdateAction(action) {
  const res = await fetch(`/api/update/${action}`, { method: "POST" });
  return await res.json();
}

// Опрос /api/update/status, пока идёт скачивание: проценты → успех/ошибка.
function startUpdatePolling() {
  stopUpdatePolling();
  updatePollTimer = setInterval(async () => {
    let st;
    try {
      st = await readUpdateStatus();
    } catch {
      return; // локальный сервер не ответил — ждём следующий тик
    }
    if (!st) return;
    if (st.status === "downloading") {
      const percent = Math.round(Number(st.progress && st.progress.percent) || 0);
      setUpdateStatusText(`Скачивание ${st.version || ""}: ${percent}%`);
      return;
    }
    if (st.status === "downloaded") {
      stopUpdatePolling();
      setUpdateStatusText(`Версия ${st.version || ""} скачана — приложение перезапустится для установки.`, "ok");
      return;
    }
    if (st.status === "error") {
      stopUpdatePolling();
      setUpdateStatusText(`Ошибка обновления: ${st.error || "неизвестная"}`, "error");
    }
  }, 1000);
}

async function checkUpdatesElectron() {
  setUpdateStatusText("Проверка обновлений...");
  const check = await postUpdateAction("check");
  const st = check && check.update;
  if (!check || !check.ok || !st) {
    setUpdateStatusText(`Не удалось проверить: ${(check && check.error) || "нет ответа"}`, "error");
    return;
  }
  if (st.status === "unsupported") {
    setUpdateStatusText(`Автообновление недоступно: ${st.error || "electron-updater не загружен"}`, "error");
    return;
  }
  if (st.status === "error") {
    setUpdateStatusText(`Ошибка проверки: ${st.error || "неизвестная"}`, "error");
    return;
  }
  const hasUpdate = st.status === "available" || st.status === "downloading" || st.status === "downloaded";
  if (!hasUpdate) {
    setUpdateStatusText(`Установлена последняя версия (${APP_VERSION}).`, "ok");
    return;
  }
  const version = st.version || "новее текущей";
  if (st.status === "downloaded") {
    setUpdateStatusText(`Версия ${version} уже скачана — установка при следующем запуске.`, "ok");
    return;
  }
  if (!confirm(`Доступна версия ${version}. Скачать и установить сейчас?`)) {
    setUpdateStatusText(`Доступна версия ${version}. Скачивание отложено.`);
    return;
  }
  setUpdateStatusText(`Скачивание ${version}...`);
  // main.js сам вызовет quitAndInstall после события update-downloaded.
  await postUpdateAction("download");
  startUpdatePolling();
}

// Подписка на прогресс скачивания APK (нативный плагин AndroidUpdater).
// Слушатель создаётся один раз: Capacitor держит его до removeListener,
// повторная подписка дала бы дублирующиеся обновления #update-status.
let androidUpdateListener = null;

async function ensureAndroidUpdateListener() {
  if (!IS_ANDROID) return null;
  if (androidUpdateListener) return androidUpdateListener;

  const plugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.AndroidUpdater;
  if (!plugin || typeof plugin.addListener !== "function") return null;

  androidUpdateListener = await plugin.addListener("updateProgress", (data) => {
    const rawPercent = Number(data && data.percent);
    const bytes = Number(data && data.bytes) || 0;
    const total = Number(data && data.total) || 0;

    // percent = -1 — сервер не отдал Content-Length, показываем объём.
    if (!(rawPercent >= 0)) {
      setUpdateStatusText(`Скачивание: ${(bytes / 1048576).toFixed(1)} МБ`);
      return;
    }

    const percent = Math.round(rawPercent);
    if (percent >= 100) {
      setUpdateStatusText("Загрузка завершена — открываю установщик...", "ok");
      return;
    }

    const size = total > 0 ? ` из ${(total / 1048576).toFixed(1)} МБ` : "";
    setUpdateStatusText(`Скачивание обновления: ${percent}%${size}`);
  });

  return androidUpdateListener;
}

async function checkUpdatesAndroid() {
  setUpdateStatusText("Проверка обновлений...");
  const res = await fetch(`https://api.github.com/repos/${RELEASES_REPO}/releases/latest`, {
    cache: "no-store",
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!res.ok) {
    setUpdateStatusText(`GitHub ответил ${res.status}`, "error");
    return;
  }
  const release = await res.json();
  const tag = release && release.tag_name;
  if (!tag) {
    setUpdateStatusText("Не удалось определить версию релиза.", "error");
    return;
  }
  if (!isNewerVersion(tag, APP_VERSION)) {
    setUpdateStatusText(`Установлена последняя версия (${APP_VERSION}).`, "ok");
    return;
  }
  const apk = (Array.isArray(release.assets) ? release.assets : [])
    .find(asset => typeof asset.name === "string" && asset.name.toLowerCase().endsWith(".apk"));
  if (!apk || !apk.browser_download_url) {
    setUpdateStatusText(`Версия ${tag} опубликована, но APK в релизе не найден.`, "error");
    return;
  }
  const plugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.AndroidUpdater;
  if (!plugin || typeof plugin.downloadAndInstall !== "function") {
    setUpdateStatusText("Плагин AndroidUpdater не подключён к сборке.", "error");
    return;
  }
  setUpdateStatusText(`Скачивание версии ${tag}...`);
  // Прогресс приходит событиями updateProgress от нативного плагина.
  await ensureAndroidUpdateListener();
  await plugin.downloadAndInstall({ url: apk.browser_download_url });
  setUpdateStatusText(`Версия ${tag}: подтвердите установку APK.`, "ok");
}

// Браузер (обычная вкладка): механизма автоустановки нет, поэтому просто
// сверяем версию с последним релизом GitHub и предлагаем скачать новую.
async function checkUpdatesBrowser() {
  setUpdateStatusText("Проверка обновлений...");
  const res = await fetch(`https://api.github.com/repos/${RELEASES_REPO}/releases/latest`, {
    cache: "no-store",
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!res.ok) {
    setUpdateStatusText(`GitHub ответил ${res.status}`, "error");
    return;
  }
  const release = await res.json();
  const tag = release && release.tag_name;
  if (!tag) {
    setUpdateStatusText("Не удалось определить версию релиза.", "error");
    return;
  }
  if (!isNewerVersion(tag, APP_VERSION)) {
    setUpdateStatusText(`Установлена последняя версия (${APP_VERSION}).`, "ok");
    return;
  }

  const assets = Array.isArray(release.assets) ? release.assets : [];
  const asset = assets.find(a => typeof a.name === "string" && /\.(exe|apk)$/i.test(a.name));
  const url = (asset && asset.browser_download_url)
    || release.html_url
    || `https://github.com/${RELEASES_REPO}/releases/latest`;

  setUpdateStatusText(`Доступна версия ${tag} (у вас ${APP_VERSION}).`);
  // Кнопка установки в браузере превращается в «скачать с GitHub».
  const installBtn = document.getElementById("btn-install-update");
  if (installBtn) {
    installBtn.textContent = asset ? `Скачать ${asset.name}` : "Скачать с GitHub";
    installBtn.setAttribute("data-url", url);
    installBtn.classList.remove("hidden");
  }
  // Дублирующая ссылка в строке статуса — на случай, если кнопку не видно.
  const statusEl = document.getElementById("update-status");
  if (statusEl) {
    const link = document.createElement("a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.className = "update-link";
    link.textContent = "Открыть страницу релиза";
    statusEl.appendChild(document.createTextNode(" "));
    statusEl.appendChild(link);
  }
}

// Кнопка «Проверить обновления» видна всегда: в Electron и Android она
// запускает нативный механизм обновления, в браузере — сверку с GitHub.
function initUpdateChecker() {
  const btn = document.getElementById("btn-check-update");
  if (!btn) return;
  btn.classList.remove("hidden");

  const installBtn = document.getElementById("btn-install-update");
  if (installBtn) {
    installBtn.addEventListener("click", () => {
      const url = installBtn.getAttribute("data-url");
      if (url) window.open(url, "_blank", "noopener");
    });
  }

  btn.addEventListener("click", async () => {
    // Сбрасываем результат прошлой проверки: ссылка «скачать» из браузера
    // не должна висеть, если обновление уже установлено.
    if (installBtn) {
      installBtn.classList.add("hidden");
      installBtn.textContent = "Скачать и установить";
      installBtn.removeAttribute("data-url");
    }
    btn.disabled = true;
    try {
      if (IS_ELECTRON) {
        await checkUpdatesElectron();
      } else if (IS_ANDROID) {
        await checkUpdatesAndroid();
      } else {
        await checkUpdatesBrowser();
      }
    } catch (e) {
      setUpdateStatusText(`Ошибка: ${e.message}`, "error");
    } finally {
      btn.disabled = false;
    }
  });
}

// Защита от сквозного клика при возврате из шторки: пока WebView
// восстанавливается, первый тап может попасть в кнопку, которую
// пользователь не выбирал. Первые RESUME_GUARD_MS после резюма глушим
// click/pointerdown/touchstart в capture-фазе на document.
const RESUME_GUARD_EVENTS = ["click", "pointerdown", "touchstart"];
let resumeGuardUntil = 0;
let resumeGuardBound = false;
let resumeGuardTimer = null;

function resumeGuardBlocker(e) {
  if (Date.now() >= resumeGuardUntil) return;
  e.preventDefault();
  e.stopPropagation();
}

function disarmResumeGuard() {
  if (!resumeGuardBound) return;
  resumeGuardBound = false;
  resumeGuardUntil = 0;
  resumeGuardTimer = null;
  for (const type of RESUME_GUARD_EVENTS) {
    document.removeEventListener(type, resumeGuardBlocker, { capture: true });
  }
}

function armResumeGuard() {
  resumeGuardUntil = Date.now() + RESUME_GUARD_MS;
  if (!resumeGuardBound) {
    resumeGuardBound = true;
    for (const type of RESUME_GUARD_EVENTS) {
      // passive: false обязателен — иначе preventDefault() игнорируется.
      document.addEventListener(type, resumeGuardBlocker, { capture: true, passive: false });
    }
  }
  clearTimeout(resumeGuardTimer);
  resumeGuardTimer = setTimeout(disarmResumeGuard, RESUME_GUARD_MS + 50);
}

// Первичная отрисовка — строго из localStorage, синхронно, без ожидания
// сети: модули firebase (firebase-sync.js, auth-ui.js) подключаются
// отдельно и не блокируют первый экран.
initPlatformClass();
renderAppVersion();
initUpdateChecker();
renderAll();
registerSW();
scheduleTick();
setInterval(updateLocalClock, 1000);

// Возврат на вкладку или разблокировка телефона: в фоне браузер замораживает
// таймеры, поэтому сутки по Владивостоку (UTC+10) могли «перескочить».
// Сразу пересчитываем статусы задач, обновляем список, часы и проверяем
// напоминания, не дожидаясь следующего тика.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    armResumeGuard();
    tick();
    renderAll();
  }
});

window.addEventListener("focus", armResumeGuard);
window.addEventListener("pageshow", armResumeGuard);

window.renderAll = renderAll;

// Перечитать состояние из localStorage в память и перерисовать.
// Вызывается после загрузки данных из облака, чтобы UI и последующие
// сохранения работали с актуальными (облачными) данными, а не со старыми.
function reloadFromStorage() {
  tasks = load(LS_TASKS, []);
  log = load(LS_LOG, []);
  settings = { ...DEFAULT_SETTINGS, ...load(LS_SETTINGS, {}) };
  snoozes = load(LS_SNOOZES, {});
  renderAll();
  scheduleTick();
}
window.reloadFromStorage = reloadFromStorage;

// Экранирование текста по RFC 5545: обратный слэш, ; , и переводы строк.
function escapeIcsText(s) {
  return String(s)
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

function generateICS() {
  let ics = "BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//Home Diary//RU\n";
  const now = new Date().toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";

  for (const t of tasks) {
    ics += "BEGIN:VEVENT\n";
    ics += `UID:${t.id}@homediary\n`;
    ics += `DTSTAMP:${now}\n`;
    ics += `DTSTART;VALUE=DATE:${t.next_due.replace(/-/g, "")}\n`;
    ics += `SUMMARY:${escapeIcsText(t.title)}\n`;
    if (t.note) ics += `DESCRIPTION:${escapeIcsText(t.note)}\n`;
    ics += "END:VEVENT\n";
  }
  ics += "END:VCALENDAR";
  return ics;
}

async function syncCalendarToGitHub() {
  const token = document.getElementById("gh-token").value.trim();
  const url = document.getElementById("cal-url").value.trim();
  const statusEl = document.getElementById("sync-status") || { textContent: "" };

  if (!token) { statusEl.textContent = "Укажите GitHub Token"; return; }
  if (!url) { statusEl.textContent = "Укажите ссылку на календарь"; return; }

  const match = url.match(/github\.io\/([^\/]+)/);
  if (!match) { statusEl.textContent = "Неверный формат ссылки (нужно ...github.io/repo)"; return; }
  const repo = match[1];
  const owner = "ak3301389";

  statusEl.textContent = "Обновление...";

  try {
    const icsContent = generateICS();
    const base64Content = btoa(unescape(encodeURIComponent(icsContent)));

    const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/calendar.ics`;

    const authHeaders = { "Authorization": `token ${token}` };

    // Получаем актуальный sha файла. cache: "no-store" — на случай,
    // если запрос всё же проходит через какой-либо кэш.
    async function fetchFreshSha() {
      const res = await fetch(apiUrl, { headers: authHeaders, cache: "no-store" });
      if (!res.ok) return null;
      const data = await res.json();
      return data.sha || null;
    }

    async function tryUpdate(shaValue) {
      const body = {
        message: "Автообновление календаря",
        content: base64Content
      };
      if (shaValue) body.sha = shaValue;
      return await fetch(apiUrl, {
        method: "PUT",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
    }

    let sha = await fetchFreshSha();
    let putRes = await tryUpdate(sha);

    // При конфликте (устаревший sha) GitHub отвечает 409 или 422 —
    // повторно берём актуальный sha и пробуем ещё раз.
    for (let attempt = 0; attempt < 2 && (putRes.status === 409 || putRes.status === 422); attempt++) {
      sha = await fetchFreshSha();
      putRes = await tryUpdate(sha);
    }

    if (putRes.ok) {
      statusEl.textContent = "Успешно обновлено!";
      statusEl.style.color = "#38a169";
    } else {
      const err = await putRes.json();
      statusEl.textContent = "Ошибка: " + (err.message || "неизвестная");
      statusEl.style.color = "#e53e3e";
    }
  } catch (e) {
    statusEl.textContent = "Ошибка сети: " + e.message;
    statusEl.style.color = "#e53e3e";
  }
}

document.getElementById("btn-sync-cal").addEventListener("click", syncCalendarToGitHub);

if (localStorage.getItem("gh_token")) document.getElementById("gh-token").value = localStorage.getItem("gh_token");
if (localStorage.getItem("cal_url")) document.getElementById("cal-url").value = localStorage.getItem("cal_url");

document.getElementById("gh-token").addEventListener("change", (e) => localStorage.setItem("gh_token", e.target.value));
document.getElementById("cal-url").addEventListener("change", (e) => localStorage.setItem("cal_url", e.target.value));