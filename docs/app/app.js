/* ============ TeleFamily — клиент ============ */
'use strict';

const $ = id => document.getElementById(id);

const PLAN_LABEL = { free: 'Бесплатный', start: 'Старт', plus: 'Плюс', family: 'Семья', pro: 'Про', yanovers: 'Яноверы' };
const PLAN_SIZE  = { free: 100, start: 1024, plus: 2048, family: 2048, pro: 5120, yanovers: 5120 };
const PLAN_PRICE = { free: 0, start: 99, plus: 199, family: 349, pro: 699, yanovers: 0 };

function luhnValid(num) {
  let sum = 0, alt = false;
  for (let i = num.length - 1; i >= 0; i--) {
    let d = num.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d; alt = !alt;
  }
  return num.length >= 13 && sum % 10 === 0;
}
const state = {
  token: localStorage.getItem('tg_token') || null,
  me: null,
  chats: [],
  chatById: {},
  current: null,       // id открытого чата
  msgs: [],            // сообщения открытого чата
  ws: null,
  replyTo: null,
  typing: {},          // chatId -> [userId]
  users: {},           // id -> user (кэш из чатов)
  recording: null,
  reconnectT: 0,
  stories: [],         // лента историй (все, кому видно)
  myStories: [],       // мои истории
  chatLockSet: false,  // у владельца задан пароль на закрытые чаты
  hasMore: false,      // в открытой истории есть более старые сообщения
  loadOlder: false,    // идёт догрузка старой страницы (защита от спама)
  keepFromBottom: null,// временный маркер: держим позицию чтения при догрузке
  searching: false,    // в чате открыт поиск
  searchResults: [],   // результаты поиска по чату (когда searching=true)
};
/* чаты, открытые паролем в этой сессии (снова спросит после перезагрузки) */
const unlockedChats = new Set();

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = ts => new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
const fmtDur = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const fmtSize = b => b > 1048576 ? (b / 1048576).toFixed(1) + ' МБ' : Math.max(1, Math.round(b / 1024)) + ' КБ';
function fmtDay(ts) {
  const d = new Date(ts), n = new Date();
  const same = d.toDateString() === n.toDateString();
  const y = new Date(n - 864e5).toDateString() === d.toDateString();
  if (same) return 'Сегодня';
  if (y) return 'Вчера';
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
}
function ago(ts) {
  if (!ts) return 'давно';
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'только что';
  if (s < 3600) return Math.floor(s / 60) + ' мин назад';
  if (s < 86400) return Math.floor(s / 3600) + ' ч назад';
  const d = new Date(ts), now = new Date();
  const hm = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  const dayDiff = Math.floor((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5);
  if (dayDiff === 0) return 'сегодня в ' + hm;
  if (dayDiff === 1) return 'вчера в ' + hm;
  if (dayDiff < 7) return d.toLocaleDateString('ru-RU', { weekday: 'long' }) + ' в ' + hm;
  return d.toLocaleDateString('ru-RU') + ' в ' + hm;
}
const initials = name => (String(name || '?').trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('') || '?').toUpperCase();

/* -------------------------------------------------------------- утилиты UI */
/* 🧑‍💻 ошибки — всегда человеческим языком: игроки не должны видеть
 * «Failed to fetch», «Unexpected token» и прочий технотекст */
function humanErr(t) {
  const s = String(t == null ? '' : t);
  if (/failed to fetch|networkerror|network request failed|load failed|err_internet|err_connection|econnrefused|enotfound|etimedout|fetch failed/i.test(s)) return 'Нет связи с сервером — попробуй чуть позже';
  if (/abort|timed out|timeout|aborted/i.test(s)) return 'Сервер слишком долго молчал — попробуй ещё раз';
  if (/^Ошибка 401$/.test(s)) return 'Сессия закончилась — войди заново';
  if (/^Ошибка 403$/.test(s)) return 'Нет доступа к этому действию';
  if (/^Ошибка 404$/.test(s)) return 'Не найдено — возможно, уже удалено';
  if (/^Ошибка 429$/.test(s)) return 'Слишком часто — подожди пару секунд';
  if (/^Ошибка 5\d\d$/.test(s)) return 'Сервер сейчас не отвечает — попробуй через минуту';
  if (/^Ошибка \d+$/.test(s)) return 'Сервер ответил ошибкой — попробуй ещё раз';
  if (/unexpected token|syntaxerror|cannot read propert|undefined is not|is not a function|invalid|boundary|mime|json/i.test(s)) return 'Что-то пошло не так — обнови страницу и попробуй снова';
  return s;
}
function toast(text, err) {
  const el = document.createElement('div');
  el.className = 'toast' + (err ? ' err' : '');
  el.textContent = err ? humanErr(text) : text;
  $('toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = '.4s'; setTimeout(() => el.remove(), 400); }, 2600);
}
/* 🎨 у каждого — свой цвет аватара и имени в группе */
const TG_COLORS = ['#6ec9cb', '#65aadd', '#a695e7', '#7bc862', '#e17076', '#faa774', '#e8a33d'];
function tgColor(id) {
  const s = String(id || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return TG_COLORS[h % TG_COLORS.length];
}
function avatarEl(src, name, cls = 'avatar') {
  if (src) return `<img class="${cls}" src="${esc(src)}" alt="">`;
  return `<div class="${cls}" style="background:${tgColor(name)}">${esc(initials(name))}</div>`;
}
function openModal(html) {
  $('modalBox').innerHTML = html;
  $('modalRoot').hidden = false;
  return $('modalBox');
}
function closeModal() {
  /* 📞 закрыли модалку входящего звонка (Escape/фон) — это отклонение, иначе рингтон висит,
     а статус «Занято» держится 45с. Для принятых звонков (state != 'ringing') — ничего. */
  try {
    if (state.call && state.call.state === 'ringing') {
      if (state.call.group && typeof rejectGroupCall === 'function') rejectGroupCall('отклонено');
      else if (typeof rejectCall === 'function') rejectCall('Звонок отклонён');
    }
  } catch (e) {}
  $('modalRoot').hidden = true; $('modalBox').innerHTML = '';
}
$('modalRoot').addEventListener('click', e => { if (e.target === $('modalRoot')) closeModal(); });

function beep() {
  try {
    const ctx = beep.ctx = beep.ctx || new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'sine'; o.frequency.value = 880;
    g.gain.setValueAtTime(0.001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
    o.connect(g).connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.36);
    setTimeout(() => { o.frequency.value = 1180; }, 120);
  } catch (e) {}
}
function notify(title, body) {
  beep();
  if (document.hidden && window.Notification && Notification.permission === 'granted') {
    try { new Notification(title, { body, icon: 'icon.png' }); } catch (e) {}
  }
}

/* ---- 🔔 Push-уведомления (Web Push): сообщения и звонки приходят,
   даже когда приложение закрыто. Включение: ☰ → 🔔 Уведомления ---- */
function urlB64ToUint8(base64) {
  const pad = '='.repeat((4 - base64.length % 4) % 4);
  const b64 = (base64 + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}
async function notifySetup(silent) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !window.Notification) {
    if (!silent) toast(IS_APP
      ? 'В приложении для Android уведомлениями ведает сам Android — они уже работают. Push есть на сайте: открой TeleFamily в Chrome и включи здесь'
      : 'Этот браузер не умеет push-уведомления', true);
    return null;
  }
  if (Notification.permission === 'denied') {
    if (!silent) toast('Уведомления заблокированы — разреши их в настройках сайта (замочек 🔒 или i у адреса) и нажми ещё раз', true);
    return null;
  }
  try {
    const reg = await navigator.serviceWorker.register('./sw.js');
    let perm = Notification.permission;
    if (perm !== 'granted') perm = await Notification.requestPermission();
    if (perm !== 'granted') { if (!silent) toast('Уведомления не разрешены', true); return null; }
    const d = await api('GET', '/api/push/key');
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8(d.key) });
    await api('POST', '/api/push/subscribe', { subscription: sub.toJSON() });
    state.pushEndpoint = sub.endpoint;
    try { localStorage.setItem('tf_push_endpoint', sub.endpoint); } catch (e) {}   /* переживает перезагрузку — для отписки при выходе */
    if (!silent) toast('🔔 Уведомления включены: сообщения, голосовые и видеозвонки будут приходить, даже когда приложение закрыто');
    return sub;
  } catch (e) {
    if (!silent) toast('Не удалось включить уведомления: ' + e.message, true);
    return null;
  }
}
/* клик по push-уведомлению при открытом приложении — распахнуть нужный чат */
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', e => {
  const d = e.data || {};
  if (d.type === 'notification-click' && d.chatId && state.token) openChat(d.chatId).catch(() => {});
});

/* -------------------------------------------------------------- API */
const IS_APP = !!(window.Capacitor);
/* «скачанное приложение»: APK (Capacitor), Mac-приложение и Windows-ярлык
   открывают адрес с параметром native=1 — им ролик-реклама после авторизации
   НЕ показываем; веб-версия (браузер, github.io) показывает обязательно */
const IS_NATIVE = IS_APP || /[?&]native=1/.test(location.search) || !!window.__TFNATIVE;
function apiBase() {
  if (IS_APP) return localStorage.getItem('tf_server') || window.__TFSERVER__ || '';
  /* HTML живёт на GitHub Pages (вечно, без warning Serveo) — тогда API идём
     по сохранённому/вшитому адресу; если страницу отдал сам сервер — его же origin */
  if (location.hostname.endsWith('.github.io')) return localStorage.getItem('tf_server') || window.__TFSERVER__ || '';
  return '';
}
function wsBase() {
  const b = apiBase();
  if (!b) return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host;
  const u = new URL(b);
  return (u.protocol === 'https:' ? 'wss://' : 'ws://') + u.host;
}

/* ---- авто-восстановление адреса сервера ----
   Адрес туннеля меняется: если текущий умер, спрашиваем актуальный адрес
   у сайта на GitHub (raw-файл обновляется мгновенно, сайт — с задержкой сборки). */
const T_HUB_RAW = 'https://raw.githubusercontent.com/aleksejyanover/telefamily-site/main/docs/index.html';
const T_HUB = 'https://aleksejyanover.github.io/telefamily-site/';
async function tfDiscover() {
  /* адрес-кандидат = origin; запросы вида /?serveo-skip-browser-warning=true&app=1
     приводим к чистому origin (и старый вид /?app=1 тоже) */
  const base = u => {
    try { return new URL(u).origin; } catch (e) { return (u || '').replace(/\/\?.*$/, '').replace(/\/+$/, ''); }
  };
  for (const src of [T_HUB_RAW, T_HUB]) {
    try {
      /* ⏱ таймаут: раньше fetch мог зависнуть без ответа — tfCandidates()/tfRecover()
         зависали вместе с ним, восстановление связи не шло и после8с ложно висело
         «Сервер не отвечает», хотя сам сервер отвечал */
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 5000);
      let html;
      try { html = await (await fetch(src, { cache: 'no-store', signal: ctrl.signal })).text(); }
      finally { clearTimeout(to); }
      const m1 = html.match(/var CHAT = "([^"]+)"/);
      const m2 = html.match(/var CHAT2 = "([^"]+)"/);
      /* PING всегда указывает на живой API-адрес (вечная дверь) — берём его origin */
      const m3 = html.match(/var PING = "([^"]+)"/);
      const out = [base(m1 && m1[1]), base(m2 && m2[1]), base(m3 && m3[1])].filter(Boolean);
      if (out.length) return out;
    } catch (e) {}
  }
  return [];
}
async function tfAlive(url) {
  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 6000);
    try {
      const r = await fetch(url + '/api/ping', { cache: 'no-store', signal: ctrl.signal });
      return r.ok;
    } finally { clearTimeout(to); }
  } catch (e) { return false; }
}
function tfOrigin(u) { try { return new URL(u).origin; } catch (e) { return ''; } }
/* все кандидаты-адреса: сохранённый, вшитые в приложение, свежие с GitHub */
/* 💚 вечная дверь: Cloudflare Worker — всегда в сети (бесплатный always-on).
   Ноутбук может спать, Serveo и lhr.life — мёртвы: клиент всё равно доедет
   до живого сервера и не покажет ложное «Сервер не отвечает». */
const T_ETERNAL = 'https://telefamily.telefamily.workers.dev';
async function tfCandidates() {
  const list = [];
  const push = u => {
    u = String(u || '').replace(/\/+$/, '');
    if (u.indexOf('https://') !== 0 || list.indexOf(u) >= 0) return;
    if (u.indexOf('.github.io') >= 0) return; /* GitHub Pages — статика, не сервер */
    list.push(u);
  };
  push(localStorage.getItem('tf_server'));
  push(window.__TFSERVER__);
  push(window.__TFSERVER2__);
  push(T_ETERNAL);   /* гарантированный шанс: раньше воркер сюда не попадал вовсе */
  for (const u of await tfDiscover()) push(u);
  return list;
}
async function tfRecover() {
  for (const u of await tfCandidates()) {
    if (!(await tfAlive(u))) continue;
    if (IS_APP) {
      /* приложение (APK): запоминаем живой адрес и повторяем запрос */
      try { localStorage.setItem('tf_server', u); } catch (e) {}
      return true;
    }
    /* браузер: если адрес тот же, что ожил — просто повторяем; иначе переезжаем целиком */
    if (tfOrigin(u) === location.origin) return true;
    const q = new URLSearchParams(location.search);
    if (state.token) q.set('token', state.token);
    /* Serveo у вечно двери показывает warning-страницу первому визиту без cookie —
       параметр в ссылке ставит cookie (на год) и открывает приложение сразу */
    if (u.indexOf('serveousercontent.com') >= 0) q.set('serveo-skip-browser-warning', 'true');
    location.replace(u + '/?' + q.toString());
    return false;
  }
  return false;
}
/* токен из ссылки (?token=) — чтобы переезд на новый адрес не разлогинивал */
try {
  const _tk = new URLSearchParams(location.search).get('token');
  if (_tk) {
    state.token = _tk;
    localStorage.setItem('tg_token', _tk);
    const _q = new URLSearchParams(location.search); _q.delete('token');
    history.replaceState(null, '', location.pathname + '?' + _q.toString() + location.hash);
  }
} catch (e) {}

/* предпроверка адреса при запуске (приложение): если адрес мёртв —
   находим живой заранее, чтобы первый запрос (вход/регистрация) уже шёл туда */
async function tfPreflight() {
  if (!IS_APP) return;
  const list = await tfCandidates();
  if (!list.length) return;
  for (const u of list) {
    if (await tfAlive(u)) { try { localStorage.setItem('tf_server', u); } catch (e) {} return; }
  }
}
tfPreflight();

/* кнопка во время запроса: «Подключаюсь…», а не молчание */
async function withBusy(btn, fn) {
  if (!btn) return fn();
  const old = btn.innerHTML;
  btn.disabled = true; btn.innerHTML = 'Подключаюсь…';
  try { return await fn(); } finally { btn.disabled = false; btn.innerHTML = old; }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* относительные ссылки на медиа (/uploads/…, /clips/…) → абсолютные по адресу API:
   чтобы картинки, голосовые и видео грузились и с GitHub Pages, и в APK (своя origin) */
function fixU(o) {
  if (typeof o === 'string') {
    return (o.indexOf('/uploads/') === 0 || o.indexOf('/clips/') === 0) ? apiBase() + o : o;
  }
  if (Array.isArray(o)) { for (let i = 0; i < o.length; i++) o[i] = fixU(o[i]); return o; }
  if (o && typeof o === 'object') { for (const k in o) o[k] = fixU(o[k]); return o; }
  return o;
}

/* ---- потеря связи: баннер и фоновое восстановление (связь возвращается сама) ---- */
let tfOffline = false, tfOfflineT = null;
function tfBanner(on, text) {
  let b = document.getElementById('tfOffline');
  if (!b) {
    if (!on) return;
    b = document.createElement('div');
    b.id = 'tfOffline';
    b.style.cssText = 'position:fixed;left:50%;top:10px;transform:translateX(-50%);z-index:99999;' +
      'background:#1b2436;color:#ffd166;border:1px solid #33415f;border-radius:14px;' +
      'padding:9px 18px;font:600 14px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;' +
      'box-shadow:0 8px 28px rgba(0,0,0,.45);pointer-events:none;max-width:92vw;text-align:center;' +
      'white-space:pre-line';
    (document.body || document.documentElement).appendChild(b);
  }
  b.textContent = text || '🔄 Секунду… ловлю связь';
  b.style.display = on ? 'block' : 'none';
}
function tfGoOffline() {
  if (tfOffline) return;
  tfOffline = true;
  tfBanner(true);
  /* если связь не вернулась быстро — говорим честно: сервер молчит,
   * возможно, компьютер выключен (страница при этом продолжает сама пробовать) */
  const longT = setTimeout(() => {
    if (tfOffline) tfBanner(true,
      '📵 Сервер не отвечает — возможно, компьютер выключен или нет интернета\n' +
      'Не закрывай страницу: проверяю каждые 2.5 секунды, всё подхватится само');
  }, 8000);
  const tick = async () => {
    tfOfflineT = null;
    /* 1) быстрый прямой пинг ТЕКУЩЕГО адреса — без поиска живых дверей:
          сервер отвечает → сразу онлайн и «Сервер не отвечает» не покажется ложно */
    try {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 4000);
      try {
        const r = await fetch(apiBase() + '/api/ping', { cache: 'no-store', signal: ctrl.signal });
        if (r.ok) { tfGoOnline(); return; }   /* ответ пришёл — сервер жив */
      } finally { clearTimeout(to); }
    } catch (e) {}
    /* 2) прямой пинг молчит — ищем живую дверь (переезд/восстановление адреса) */
    try {
      if (await tfRecover()) {
        if (!IS_APP) { tfGoOnline(); return; }   /* браузер сам переехал на живую дверь */
        await api('GET', '/api/ping');           /* успех → api() вызовет tfGoOnline */
        return;
      }
    } catch (e) {}
    if (tfOffline) tfOfflineT = setTimeout(tick, 2500);   /* не сдаёмся — пробуем каждые 2.5 секунды */
  };
  tfOfflineT = setTimeout(tick, 700);
}
function tfGoOnline() {
  if (!tfOffline) return;
  tfOffline = false;
  if (tfOfflineT) { clearTimeout(tfOfflineT); tfOfflineT = null; }
  tfBanner(false);
  toast('✅ Связь восстановлена');
  try { connectWS(); } catch (e) {}
  loadChats().catch(() => {});
  outboxFlush().catch(() => {});   /* связь вернулась — отправляем накопленное */
  if (state.current) openChat(state.current).catch(() => {});
}

/* ---- фон на Android: живой сервис уведомлений — сообщения и звонки приходят
   даже когда приложение закрыто (кнопки «Ответить/Отклонить» в уведомлении) ---- */
const _tfHandles = {};
function tfPlugin(name) {
  /* Capacitor 3+: нативные плагины регистрируются вызовом registerPlugin,
     иначе Capacitor.Plugins[name] не существует вовсе */
  try {
    if (_tfHandles[name] !== undefined) return _tfHandles[name];
    const C = window.Capacitor;
    let h = null;
    if (C && C.Plugins && C.Plugins[name]) h = C.Plugins[name];
    else if (C && C.registerPlugin && C.isNativePlatform && C.isNativePlatform()) h = C.registerPlugin(name);
    _tfHandles[name] = h;
    return h;
  } catch (e) { return null; }
}
function tfPush() { return tfPlugin('TfPush'); }
/* ---- показ экрана с телефона: нативная запись экрана Android (TfScreen) →
   локальный WS → canvas → обычный видеопоток звонка ---- */
function tfScreen() { return tfPlugin('TfScreen'); }
let nativeScreen = null;  /* {ws} активного нативного показа */
async function nativeScreenStart() {
  const ctl = tfScreen();
  if (!ctl) throw new Error('Показ экрана недоступен');
  const r = await ctl.start();
  if (!r || r.cancelled) throw new Error('Показ экрана отменён');
  const ws = new WebSocket('ws://127.0.0.1:' + r.port + '/');
  ws.binaryType = 'arraybuffer';
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error('не удалось связаться с показом экрана'));
  });
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  let busy = false;
  ws.onmessage = async (e) => {
    if (busy) return;                 /* кадры не копятся, если декод не успевает */
    busy = true;
    try {
      const bmp = await createImageBitmap(new Blob([e.data], { type: 'image/jpeg' }));
      if (canvas.width !== bmp.width || canvas.height !== bmp.height) { canvas.width = bmp.width; canvas.height = bmp.height; }
      ctx.drawImage(bmp, 0, 0);
      if (bmp.close) bmp.close();
    } catch (err) {}
    busy = false;
  };
  nativeScreen = { ws: ws };
  const track = canvas.captureStream(10).getVideoTracks()[0];
  ws.onclose = () => { try { track.stop(); } catch (e) {} };
  return track;
}
function nativeScreenStop() {
  if (!nativeScreen) return;
  try { nativeScreen.ws.close(); } catch (e) {}
  try { const ctl = tfScreen(); if (ctl && ctl.stop) ctl.stop(); } catch (e) {}
  nativeScreen = null;
}
function tfPushSync() {
  if (!IS_APP || !state.token || !state.me) return;
  const p = tfPush(); if (!p) return;
  try {
    p.configure({ server: apiBase() || window.__TFSERVER__ || '', token: state.token, userId: String(state.me.id) });
    p.setForeground({ on: !document.hidden });
    p.askNotify({});
  } catch (e) {}
}
function tfPushOff() { const p = tfPush(); if (p) try { p.stop({}); } catch (e) {} }
function tfPushFg() { const p = tfPush(); if (p) try { p.setForeground({ on: !document.hidden }); } catch (e) {} }
async function tfPushPending() {
  const p = tfPush(); if (!p || !state.me) return;
  let a = null;
  try { const r = await p.takePending({}); a = r && r.value; } catch (e) {}
  if (!a || !a.action || !a.chatId) return;
  try {
    if (!state.chatById[a.chatId]) await loadChats();
    if (!state.chatById[a.chatId]) return;
    if (a.action === 'answer') await autoAnswerCall(a);              /* нажали «Ответить» в уведомлении */
    else if (a.action === 'call') {                                  /* «Позвонить» из пропущенного */
      await openChat(a.chatId);
      setTimeout(() => startCall(!!a.video), 400);
    }
    else if (a.action === 'open') await openChat(a.chatId);          /* открыли уведомление о сообщении */
  } catch (e) {}
}
async function autoAnswerCall(p) {
  if (state.call) {
    if (state.call.chatId !== p.chatId) { wsSend({ t: 'call_busy', chatId: p.chatId, reason: 'Занято' }); toast('Уже идёт другой звонок', true); }
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { toast('Звонки не поддерживаются на этом устройстве', true); return; }
  const chat = state.chatById[p.chatId];
  const peer = callPeerOf(chat);
  state.call = {
    chatId: p.chatId, peerName: (peer && peer.name) || (chat ? chat.title : 'Звонок'),
    role: 'callee', video: !!p.video, cam: !!p.video, mic: true,
    offerSdp: p.sdp, local: null, pc: null, connectedAt: 0, state: 'ringing',
    readyNeg: false, negT: false, dialT: null, ringT: null, timer: null, pendingIce: [],
  };
  await acceptCall();
}
document.addEventListener('visibilitychange', () => { tfPushFg(); if (!document.hidden) tfPushPending(); });

async function api(method, path, body) {
  const reqId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const opt = {
    method,
    headers: { Authorization: 'Bearer ' + state.token, 'X-Req-Id': reqId },
  };
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  for (let attempt = 0; attempt < 12; attempt++) {
    let r;
    try {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 20000);
      try { r = await fetch(apiBase() + path, Object.assign({}, opt, { signal: ctrl.signal })); }
      finally { clearTimeout(to); }
    } catch (e) {
      /* адрес умер — ищем живой через GitHub и повторяем; если не вышло — фон долбит сам */
      if (await tfRecover()) { await sleep(300); continue; }
      if (attempt < 4) { await sleep(1200); continue; }
      tfGoOffline();
      throw new Error('🔄 Секунду… ловлю связь');
    }
    if (r.status === 401 && path !== '/api/login' && path !== '/api/register' && path !== '/api/github') { if (state.me) forgetAccount(state.me.username); logout(true); const se = new Error('Сессия закончилась — войди заново'); se.code = 'session'; throw se; }
    const ct = (r.headers && r.headers.get && r.headers.get('content-type')) || '';
    if (ct.indexOf('text/html') >= 0 && attempt < 8) {
      await sleep(2000); /* вместо ответа сервера пришла страница-предупреждение туннеля — ждём и повторяем */
      continue;
    }
    if (!r.ok && (r.status === 502 || r.status === 503 || r.status === 504) && attempt < 8) {
      await sleep(2000); /* туннель/сервер переподключается — ждём и повторяем (X-Req-Id защитит от дублей) */
      continue;
    }
    let data = {};
    try { data = fixU(await r.json()); } catch (e) {}
    if (!r.ok) throw new Error(data.error || 'Ошибка ' + r.status);
    if (tfOffline) tfGoOnline();
    return data;
  }
  tfGoOffline();
  throw new Error('🔄 Секунду… ловлю связь');
}
async function upload(file) {
  const doFetch = () => fetch(apiBase() + '/api/upload', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + state.token, 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  });
  let r;
  try { r = await doFetch(); }
  catch (e) {
    if (!(await tfRecover())) { tfGoOffline(); throw new Error('📡 Переподключаюсь…'); }
    r = await doFetch();
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'Не удалось загрузить файл');
  return data;
}

/* -------------------------------------------------------------- авторизация */
$('authTabs').addEventListener('click', e => {
  const t = e.target.closest('.tab'); if (!t) return;
  document.querySelectorAll('#authTabs .tab').forEach(x => x.classList.toggle('active', x === t));
  $('formLogin').hidden = t.dataset.tab !== 'login';
  $('formRegister').hidden = t.dataset.tab !== 'register';
  $('formGithub').hidden = t.dataset.tab !== 'github';
  const ghb = $('ghCodeBox'); if (ghb && t.dataset.tab !== 'github') ghb.remove();   /* бокс кода — только на вкладке GitHub */
  $('authError').hidden = true;
});
function authFail(msg) { const e = $('authError'); e.textContent = humanErr(msg); e.hidden = false; }

async function afterAuth(data) {
  state.token = data.token; state.me = data.user;
  localStorage.setItem('tg_token', data.token);
  rememberAccount(data.user, data.token);
  try {
    if (window.Notification && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
  } catch (e) {}
  startApp();
  loadStories();
}
$('formLogin').addEventListener('submit', async e => {
  e.preventDefault();
  const f = new FormData(e.target);
  const btn = e.target.querySelector('button[type=submit]');
  try { await withBusy(btn, async () => { await afterAuth(await api('POST', '/api/login', { username: f.get('username'), password: f.get('password') })); }); }
  catch (err) { authFail(err.message); }
});
$('formRegister').addEventListener('submit', async e => {
  e.preventDefault();
  const f = new FormData(e.target);
  const btn = e.target.querySelector('button[type=submit]');
  try {
    await withBusy(btn, async () => {
      try { await afterAuth(await api('POST', '/api/register', { username: f.get('username'), name: f.get('name'), password: f.get('password') })); }
      catch (err) {
        /* если «занят» после сбоя связи — аккаунт, возможно, уже создался: пробуем войти */
        if (String(err.message).includes('занят')) {
          try { await afterAuth(await api('POST', '/api/login', { username: f.get('username'), password: f.get('password') })); }
          catch (_) { throw new Error('Такой юзернейм уже занят — попробуй другой'); }
          return;
        }
        throw err;
      }
    });
  } catch (err) { authFail(err.message); }
});
$('formGithub').addEventListener('submit', async e => {
  e.preventDefault();
  const f = new FormData(e.target);
  const btn = e.target.querySelector('button[type=submit]');
  const gh = f.get('github');
  try { await withBusy(btn, async () => { await githubAuth(gh, f.get('ghcode') || ''); }); }
  catch (err) { authFail(err.message); }
});
/* GitHub-вход — две ступени: сервер выдаёт код → вставляешь его в bio → повторяешь вход.
   Так аккаунт нельзя занять по одному логину (раньше можно было). */
async function githubAuth(gh, code) {
  const d = await api('POST', '/api/github', { github: gh, code: code || undefined });
  if (d && d.need === 'code') {
    openAuthCodeBox(gh, d.code, d.hint);
    return;
  }
  await afterAuth(d);
}
function openAuthCodeBox(gh, code, hint) {
  const form = $('formGithub');
  const old = $('ghCodeBox'); if (old) old.remove();
  const div = document.createElement('div');
  div.id = 'ghCodeBox';
  div.style.cssText = 'margin-top:14px;padding:12px;border:1px solid var(--line);border-radius:12px;background:var(--panel2);font-size:13px;line-height:1.5';
  div.innerHTML = `
    <b>Шаг 2 из 2 — подтверди, что это ты</b>
    <p style="margin:8px 0;color:var(--muted)">${esc(hint || '')}</p>
    <div style="display:flex;gap:8px;align-items:center">
      <code id="ghCodeVal" style="flex:1;user-select:all;font-size:15px;letter-spacing:1px;background:var(--panel);padding:8px 10px;border-radius:8px;text-align:center">${esc(code)}</code>
      <button class="btn ghost" id="ghCopy" style="flex:none;padding:8px 12px">📋 Копия</button>
    </div>
    <button class="btn primary" id="ghDone" style="width:100%;margin-top:10px">Я вставил код в bio — продолжить</button>`;
  form.after(div);   /* бокс — сразу под формой GitHub */
  $('ghCopy').onclick = () => {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(code).then(() => toast('📋 Код скопирован')).catch(() => toast('Выдели код и скопируй вручную', true));
    } else toast('Выдели код и скопируй вручную', true);
  };
  $('ghDone').onclick = async () => {
    try { await withBusy($('ghDone'), async () => { await githubAuth(gh, code); }); }
    catch (err) { authFail(err.message); }
  };
}

function logout(silent) {
  tfPushOff();
  /* убираем подписку push этого браузера — пуши не «перетекут» на другого, кто зайдёт.
     endpoint храним в localStorage: после перезагрузки state.pushEndpoint пуст,
     а отписаться надо именно СЕЙЧАС (токен ещё жив) */
  const ep = state.pushEndpoint || (() => { try { return localStorage.getItem('tf_push_endpoint'); } catch (e) { return null; } })();
  if (ep && state.token) api('POST', '/api/push/unsubscribe', { endpoint: ep }).catch(() => {});
  state.pushEndpoint = null;
  try { localStorage.removeItem('tf_push_endpoint'); } catch (e) {}
  localStorage.removeItem('tg_token');
  try { localStorage.removeItem('tf_last'); } catch (e) {}
  state.token = null; state.me = null;
  if (state.ws) try { state.ws.close(); } catch (e) {}
  state.ws = null;
  /* 🧹 полный сброс состояния — иначе после входа под другим аккаунтом видны чаты и лента предыдущего */
  resetAppState();
  $('app').hidden = true; $('auth').hidden = false;
  if (!silent) toast('Ты вышел из аккаунта');
}
/* полная уборка клиентского состояния (выход / смена аккаунта) */
function resetAppState() {
  state.chats = []; state.msgs = []; state.current = null; state.chatById = {};
  state.typing = {}; state.users = {}; state.replyTo = null; state.call = null;
  state.hasMore = false; state.loadOlder = false; state.keepFromBottom = null;
  unlockedChats.clear();
  try { commentsOpenId = null; } catch (e) {}
  /* вернуть стартовый экран вместо оставшегося открытого чата */
  try {
    const cv = $('chatView'), es = $('emptyState'), app = $('app');
    if (cv) cv.hidden = true;
    if (es) es.hidden = false;
    if (app) app.classList.remove('chat-open');
    const msgs = $('messages'); if (msgs) msgs.innerHTML = '';
    const inp = $('input'); if (inp) inp.value = '';
  } catch (e) {}
}
/* ---- аккаунты, запоминаемые на ЭТОМ телефоне (токены, без паролей) ---- */
function getAccounts() { try { return JSON.parse(localStorage.getItem('tf_accounts') || '[]'); } catch (e) { return []; } }
function setAccounts(a) { try { localStorage.setItem('tf_accounts', JSON.stringify(a)); } catch (e) {} }
function rememberAccount(user, token) {
  const list = getAccounts().filter(x => x.username !== user.username);
  list.unshift({ username: user.username, name: user.name || user.username, avatar: user.avatar || null, token });
  setAccounts(list.slice(0, 8));
  try { localStorage.setItem('tf_last', user.username); } catch (e) {}
}
function forgetAccount(username) {
  if (!username) return;
  setAccounts(getAccounts().filter(x => x.username !== username));
  try { if (localStorage.getItem('tf_last') === username) localStorage.removeItem('tf_last'); } catch (e) {}
}
async function switchAccount(username) {
  const acc = getAccounts().find(x => x.username === username);
  if (!acc || !acc.token) return;
  closeModal();
  if (state.me && state.me.username === username) return;
  toast('Переключаюсь на @' + username + '…');
  localStorage.setItem('tg_token', acc.token);
  try { localStorage.setItem('tf_last', username); } catch (e) {}
  state.token = acc.token; state.me = null;
  if (state.ws) try { state.ws.close(); } catch (e) {}
  await startApp();
}
function accountsModal() {
  const list = getAccounts();
  const cur = state.me && state.me.username;
  const box = openModal(`<div class="accts"><h3>🔄 Аккаунты на этом телефоне</h3>
    <p class="sub">Телефон помнит, кто входил — переключайся без пароля. На другом телефоне нужно входить заново.</p>
    <div class="list-scroll">${list.length ? list.map(a => `
      <div class="search-result" data-acc="${esc(a.username)}" style="cursor:pointer">
        <div class="avatar-wrap">${avatarEl(a.avatar, a.name, 'avatar sm')}</div>
        <div><div class="sr-name">${esc(a.name)}${a.username === cur ? ' · <b style="color:var(--accent2)">сейчас</b>' : ''}</div>
        <div class="sr-nick">@${esc(a.username)}</div></div>
        <button class="cm-del" data-forget="${esc(a.username)}" title="Убрать аккаунт с телефона" style="margin-left:auto">🗑</button>
      </div>`).join('') : '<div class="cm-empty">Пока никого не запомнили</div>'}</div>
    <div class="modal-actions">
      <button class="btn ghost" id="accAdd">➕ Другой аккаунт</button>
      <button class="btn primary" id="accClose">Закрыть</button>
    </div></div>`);
  $('accClose').onclick = closeModal;
  $('accAdd').onclick = () => { closeModal(); logout(); };
  box.querySelector('.accts').addEventListener('click', e => {
    const fb = e.target.closest('[data-forget]');
    if (fb) { e.stopPropagation(); forgetAccount(fb.dataset.forget); accountsModal(); return; }
    const row = e.target.closest('[data-acc]');
    if (row) switchAccount(row.dataset.acc);
  });
}

/* -------------------------------------------------------------- загрузка */
async function startApp() {
  try {
    const me = await api('GET', '/api/me');
    state.me = me.user;
    state.chatLockSet = !!me.chatLockSet;
    loadStories();   /* после перезагрузки страницы истории тоже надо подтянуть */
  } catch (e) {
    if (e.message === 'session') {
      /* токен невалиден — убираем аккаунт с телефона и просим войти */
      const u = (state.me && state.me.username) || localStorage.getItem('tf_last') || '';
      forgetAccount(u);
      localStorage.removeItem('tg_token'); state.token = null;
      $('app').hidden = true; $('auth').hidden = false;
      authFail('Сессия закончилась — войди заново');
      return;
    }
    /* НЕТ СВЯЗИ — не выкидываем, показываем приложение и пробуем снова */
    $('auth').hidden = true; $('app').hidden = false;
    if (!startApp._warned) { startApp._warned = 1; toast('📡 Нет связи — подключаемся…', true); }
    setTimeout(() => { if (state.token) startApp(); }, 4000);
    return;
  }
  startApp._warned = 0;
  $('auth').hidden = true; $('app').hidden = false;
  renderMe();
  await loadChats();
  connectWS();
  tfPushSync(); tfPushPending();   /* фоновый сервис: уведомления и звонки даже с закрытым приложением */
  outboxFlush().catch(() => {});   /* вдруг осталась накопленная очередь с прошлого раза */
  /* разрешение на уведомления уже получено → подписываемся молча: push будет работать
     и когда приложение закрыто (сообщения, видеозвонки и обычные звонки) */
  if (window.Notification && Notification.permission === 'granted') notifySetup(true);
  /* открыли по клику из push-уведомления (?chat=…) — сразу в нужный чат */
  try {
    const qChat = new URLSearchParams(location.search).get('chat');
    if (qChat && state.chatById[qChat]) {
      openChat(qChat).catch(() => {});
      const u2 = new URL(location.href); u2.searchParams.delete('chat');
      history.replaceState(null, '', u2.pathname + u2.search);
    }
  } catch (e) {}
  /* открыли по ссылке-приглашению на бота/человека (?open=@username) — сразу в чат */
  try {
    const qOpen = new URLSearchParams(location.search).get('open');
    if (qOpen) {
      const un = qOpen.replace(/^@/, '');
      openDm(un).catch(() => {});
      const u3 = new URL(location.href); u3.searchParams.delete('open');
      history.replaceState(null, '', u3.pathname + u3.search);
    }
  } catch (e) {}
  /* реклама ПОСЛЕ авторизации: сперва интро-ролик (звук обязателен,
     без кнопки «включить звук») — он же закрывает рекламу этой сессии;
     если интро уже просмотрено — обычный интерстишл.
     В скачанном приложении (APK / native=1) ролика после входа нет — только в вебе */
  if (IS_NATIVE) sessionStorage.setItem('tf_ad_session', '1');   /* в скачанном приложении ролик после входа не показываем */
  else if (maybeIntro()) sessionStorage.setItem('tf_ad_session', '1');
  else maybeInterstitial();   /* настоящая видеореклама — раз за сессию */
}

function renderMe() {
  const m = state.me;
  $('myName').textContent = m.name || m.username;
  $('myBadge').hidden = !m.premium;
  $('myBadge').textContent = m.owner ? 'OWNER' : (PLAN_LABEL[m.plan] || 'ПЛЮС').toUpperCase();
  if ($('menuItemServer')) $('menuItemServer').hidden = !IS_APP;
  if ($('menuItemAdmin')) $('menuItemAdmin').hidden = !(state.me && state.me.owner);   /* 👑 только для владельца */
  $('menuName').textContent = m.name || m.username;
  $('menuNick').textContent = '@' + m.username + (m.owner ? ' · 👑 Владелец'
    : (m.premium ? ' · тариф «' + (PLAN_LABEL[m.plan] || 'Плюс') + '»' : ''));
  for (const id of ['myAvatar', 'menuAvatar']) {
    const el = $(id);
    if (m.avatar) { el.outerHTML = `<img id="${id}" class="${id === 'menuAvatar' ? 'avatar big' : 'avatar'}" src="${esc(m.avatar)}" alt="">`; }
    else { el.outerHTML = `<div id="${id}" class="${id === 'menuAvatar' ? 'avatar big' : 'avatar'}">${esc(initials(m.name || m.username))}</div>`; }
  }
  document.body.dataset.theme = localStorage.getItem('tg_theme') || 'light';
}

async function loadChats() {
  const d = await api('GET', '/api/chats');
  state.chats = d.chats;
  indexChats();
  renderChatList();
}
function indexChats() {
  state.chatById = {};
  for (const c of state.chats) {
    state.chatById[c.id] = c;
    for (const u of c.members || []) state.users[u.id] = u;
  }
}
function sortChats() {
  state.chats.sort((a, b) => (a.type === 'saved' ? -1 : b.type === 'saved' ? 1 :
    (b.last ? b.last.createdAt : b.createdAt) - (a.last ? a.last.createdAt : a.createdAt)));
}

function previewText(c) {
  const l = c.last;
  if (!l) return c.type === 'saved' ? 'Пришли сюда любое сообщение кнопкой 🔖' : 'Нет сообщений';
  const who = l.userId === state.me.id ? 'Ты: ' : (c.type === 'group' ? l.authorName + ': ' : '');
  if (l.deleted) return who + '🗑 Сообщение удалено';
  const body = {
    text: l.text, image: '📷 Фото', video: '📹 Видео', voice: '🎤 Голосовое ' + fmtDur(l.duration),
    videonote: '⭕ Кружок', file: '📄 ' + (l.fileName || 'Файл'), call: '📞 ' + (l.text || 'Звонок'),
    fun: '🎉 ' + funLabel(l.text),
  }[l.type] || l.text;
  return who + body;
}

/* реклама ТОЛЬКО на первых трёх тарифах: Бесплатный, «Старт», «Плюс».
   «Семья», «Про» и «Яноверы» — без рекламы (решение владельца,Oct 2026).
   Награды «час без рекламы» больше нет — правила задаются тарифом. */
const AD_PLANS = ['free', 'start', 'plus'];
function showAds() {
  if (!state.me) return false;
  if (state.me.adFreeUntil && state.me.adFreeUntil > Date.now()) return false;   /* купленный «День без рекламы» */
  const plan = state.me.premium && state.me.plan ? state.me.plan : 'free';
  return AD_PLANS.indexOf(plan) >= 0;
}

/* пул рекламы: карточка на КАЖДЫЙ тариф + игры/приложения из магазинов.
   Тап по приложению — настоящая ссылка: iOS → App Store, остальное → Google Play. */
const AD_TARIFFS = [
  ['⚠ Реклама на первых трёх тарифах: <b>Бесплатный, «Старт», «Плюс»</b>', 'Сними её на день — 50 ₽ (экран «Тарифы») · «Семья» и «Про» без рекламы'],
  ['📢 Тариф <b>«Старт» — 99 ₽/мес</b>: файлы до 1 ГБ', 'Реклама остаётся, зато чатов до 20 и участников до 50'],
  ['⭐ Тариф <b>«Плюс» — 199 ₽/мес</b>: файлы до 2 ГБ', 'Звезда у имени, группы до 100 человек'],
  ['👨‍👩‍👧 Тариф <b>«Семья» — 349 ₽/мес</b>: без рекламы, группы до 200 человек', 'Большие семьи, чаты и каналы без ограничений'],
  ['🚀 Тариф <b>«Про» — 699 ₽/мес</b>: без рекламы, файлы до 5 ГБ', 'До 1000 чатов и 500 человек в группе — всё без лимита'],
];
const AD_APPS = [
  { icon: '🎮', name: 'Clash of Clans', text: 'строй базу и воюй кланами', ios: 'id529479190', pkg: 'com.supercell.clashofclans' },
  { icon: '🃏', name: 'Clash Royale', text: 'королевские бои один на один', ios: 'id1053012308', pkg: 'com.supercell.clashroyale' },
  { icon: '🎵', name: 'TikTok', text: 'короткие видео, которые залипают', ios: 'id835599320', pkg: 'com.zhiliaoapp.musically' },
  { icon: '📺', name: 'YouTube', text: 'клипы, музыка и прямые эфиры', ios: 'id544007664', pkg: 'com.google.android.youtube' },
  { icon: '📸', name: 'Instagram', text: 'фото, сторис и переписка', ios: 'id389801252', pkg: 'com.instagram.android' },
  { icon: '🏆', name: 'Roblox', text: 'миллионы игр в одном приложении', ios: 'id431946152', pkg: 'com.roblox.client' },
  { icon: '🍬', name: 'Candy Crush Saga', text: 'сложи три в ряд и пройди уровни', ios: 'id553834731', pkg: 'com.king.candycrushsaga' },
  { icon: '🏃', name: 'Subway Surfers', text: 'беги по рельсам и уворачивайся', ios: 'id512939461', pkg: 'com.kiloo.subwaysurf' },
];
function storeLink(app) {
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent || '');
  return {
    url: ios ? `https://apps.apple.com/app/${app.ios}` : `https://play.google.com/store/apps/details?id=${app.pkg}`,
    store: ios ? 'App Store' : 'Google Play',
  };
}
function adCardHTML() {
  if (!showAds()) return '';
  const pool = [];
  AD_TARIFFS.forEach(t => pool.push({ tag: 'тарифы', head: t[0], sub: t[1], btn: 'Смотреть тарифы', href: null }));
  AD_APPS.forEach(a => {
    const s = storeLink(a);
    pool.push({ tag: 'реклама', head: `${a.icon} <b>${a.name}</b>`,
      sub: `${a.text} · откроется ${s.store} — там кнопка «Установить»`,
      btn: 'Установить', href: s.url });
  });
  const a = pool[Math.floor(Date.now() / 1800000) % pool.length];   /* ротация каждые 30 минут */
  const inner = `<span class="ad-tag">${a.tag}</span>
    <span class="ad-text"><b>${a.head}</b><br><span class="ad-sub">${a.sub}</span></span>
    <span class="btn ghost ad-btn">${a.btn}</span>`;
  return a.href
    ? `<a class="ad-card" data-ad="app" href="${esc(a.href)}" target="_blank" rel="noopener">${inner}</a>`
    : `<div class="ad-card" data-ad="tariff">${inner}</div>`;
}
function bindAdCards(root) {
  /* одно делегирование на весь документ.
     data-ad="tariff" → экран тарифов; data-ad="app" — обычная ссылка,
     её откроет браузер/система → магазин с кнопкой установки. */
  if (bindAdCards.done) return;
  bindAdCards.done = true;
  document.addEventListener('click', e => {
    const ad = e.target.closest('[data-ad]');
    if (!ad || ad.dataset.ad !== 'tariff') return;
    e.preventDefault();
    /* настоящая видеореклама: крестик через5 сек → после закрытия откроются тарифы */
    showVideoAd({ afterClose: () => premiumModal() });
  });
}
bindAdCards();

/* ---------- полноэкранная видеореклама: видео, отсчёт и крестик — как в настоящих приложениях ---------- */
const AD_SKIP = 5;   /* крестик появляется через5 секунд */
function showVideoAd(opts) {
  opts = opts || {};
  if (document.querySelector('.ad-video-root')) return;   /* не наслаивать поверх другой рекламы */
  const root = document.createElement('div');
  root.className = 'ad-video-root';
  root.innerHTML = `
    <video class="ad-video" playsinline webkit-playsinline preload="metadata" src="${fixU('/uploads/ad-family.mp4?v=2')}"></video>
    <div class="ad-fallback" hidden><div class="ad-fb-emoji">📺</div><div class="ad-fb-title">Реклама</div><div class="ad-fb-sub">Смотрите — это быстро!</div></div>
    <div class="ad-top">
      <span class="ad-label">📡 Реклама</span>
      <span class="ad-countdown"></span>
      <button class="ad-x" hidden aria-label="Закрыть рекламу">✕</button>
    </div>
    <div class="ad-progress"><i></i></div>
    <div class="ad-bottom">
      <div class="ad-cta">
        <div class="ad-cta-ic">➤</div>
        <div class="ad-cta-txt"><b>TeleFamily</b><span>семейный мессенджер · всё без лимитов</span></div>
        <a class="ad-cta-btn" href="https://aleksejyanover.github.io/telefamily-site/" target="_blank" rel="noopener">Открыть</a>
      </div>
    </div>`;
  document.body.appendChild(root);
  const vid = root.querySelector('.ad-video');
  const x = root.querySelector('.ad-x');
  const cnt = root.querySelector('.ad-countdown');
  const bar = root.querySelector('.ad-progress i');
  let closed = false, fallbackOn = false;
  /* отсчёт до крестика */
  let left = AD_SKIP;
  cnt.textContent = 'Крестик через ' + left;
  const tick = setInterval(() => {
    left--;
    if (left > 0) { cnt.textContent = 'Крестик через ' + left; return; }
    cnt.textContent = '';
    clearInterval(tick);
    if (x.hidden) { x.hidden = false; x.classList.add('pulse'); }
  }, 1000);
  /* запасная анимация, если видео не загрузилось (нет файла или нет кодека) */
  const toFallback = (force) => {
    if (closed || fallbackOn) return;
    if (!force && vid.duration) return;   /* длительность известна — видео в порядке, не прячем */
    fallbackOn = true;
    vid.hidden = true;
    root.querySelector('.ad-fallback').hidden = false;
    bar.style.transition = 'width 12s linear';
    bar.style.width = '100%';
  };
  vid.addEventListener('error', () => toFallback(true));
  setTimeout(() => toFallback(false), 3000);
  vid.addEventListener('timeupdate', () => {
    if (vid.duration) bar.style.width = Math.min(100, vid.currentTime / vid.duration * 100) + '%';
  });
  /* звук обязателен: НЕ молчим при блоке autoplay — если браузер запретил звук
     без свежего жеста, включаем звук на первом касании/клавише (без кнопки) */
  vid.muted = false;
  vid.volume = 1;
  vid.play().catch(() => {
    const unlock = () => {
      vid.muted = false; vid.volume = 1;
      vid.play().catch(() => toFallback(true));
      document.removeEventListener('pointerdown', unlock);
      document.removeEventListener('keydown', unlock);
    };
    document.addEventListener('pointerdown', unlock, { once: true });
    document.addEventListener('keydown', unlock, { once: true });
  });
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(tick);
    try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch (e) {}
    root.remove();
    /* награды «час без рекламы» больше нет — реклама показывается всегда */
    renderChatList();
    if (opts.afterClose) opts.afterClose();
  }
  x.onclick = close;
}

/* интерстишл: один раз за сессию (награды «без рекламы» больше нет) */
function maybeInterstitial() {
  if (!showAds()) return;
  if (sessionStorage.getItem('tf_ad_session')) return;
  sessionStorage.setItem('tf_ad_session', '1');
  setTimeout(() => showVideoAd({}), 1800);
}

/* ---------------------------------------------------- 🖼 Истории */
async function loadStories() {
  if (!state.me) return;
  try {
    const d = await api('GET', '/api/stories');
    state.stories = d.stories || [];
    state.myStories = d.mine || [];
    renderStories();
  } catch (e) {}
}
/* лента, сгруппированная по авторам (свои истории — отдельно) */
function storyGroups() {
  const by = {};
  for (const s of state.stories) {
    if (!s.author || !state.me || s.author.id === state.me.id) continue;
    (by[s.author.id] = by[s.author.id] || { author: s.author, items: [] }).items.push(s);
  }
  const groups = Object.values(by);
  groups.forEach(g => g.items.sort((a, b) => a.createdAt - b.createdAt));
  return groups;
}
function renderStories() {
  const bar = $('storiesBar');
  if (!bar) return;
  if (!state.me || $('search').value.trim()) { bar.hidden = true; return; }
  const groups = storyGroups();
  const hasMine = state.myStories.length > 0;
  let html = `<div class="story-circle ${hasMine ? 'mine' : 'add'}" data-sb-add="1">
      <span class="story-ring">${avatarEl(state.me.avatar, state.me.name)}${hasMine ? '<i class="story-plus sm" data-sb-new="1">+</i>' : '<i class="story-plus">+</i>'}</span>
      <span class="story-name">История</span></div>`;
  html += groups.map(g => {
    const unseen = g.items.some(s => !s.viewed);
    return `<div class="story-circle ${unseen ? 'unseen' : ''}" data-sb-author="${esc(g.author.id)}">
      <span class="story-ring">${avatarEl(g.author.avatar, g.author.name)}</span>
      <span class="story-name">${esc(String(g.author.name || g.author.username || '').split(' ')[0])}</span></div>`;
  }).join('');
  bar.innerHTML = html;
  bar.hidden = false;
}
$('storiesBar').addEventListener('click', e => {
  if (e.target.closest('[data-sb-new]')) { storyCreateModal(); return; }
  const add = e.target.closest('[data-sb-add]');
  if (add) {
    if (state.myStories.length) openStoryViewer(state.me.id);
    else storyCreateModal();
    return;
  }
  const a = e.target.closest('[data-sb-author]');
  if (a) openStoryViewer(a.dataset.sbAuthor);
});

/* --------- просмотрщик --------- */
let sv = null;
const STORY_DUR = { photo: 5000, text: 5000, video: 15000 };
function storyAudienceIcon(s) {
  if (!s.audience || s.audience.mode === 'all') return '👥';
  if (s.audience.mode === 'except') return '🚫';
  return '🔒';
}
function openStoryViewer(authorId) {
  let groups;
  if (authorId === (state.me && state.me.id)) {
    groups = [{ author: state.me, items: state.myStories.slice().sort((a, b) => a.createdAt - b.createdAt) }];
  } else groups = storyGroups();
  const gi = groups.findIndex(g => g.author.id === authorId);
  if (gi < 0 || !groups[gi].items.length) return;
  sv = { groups, gi, ii: 0 };
  $('storyViewer').hidden = false;
  svRender();
}
function svClose() {
  if (!sv) return;
  clearTimeout(sv.timer);
  sv = null;
  const v = $('storyViewer');
  v.hidden = true; v.innerHTML = '';
}
function svGo(dir) {
  if (!sv) return;
  const g = sv.groups[sv.gi];
  sv.ii += dir;
  if (sv.ii < 0) {
    if (sv.gi === 0) { svClose(); return; }
    sv.gi--; sv.ii = sv.groups[sv.gi].items.length - 1;
  } else if (sv.ii >= g.items.length) {
    sv.gi++;
    if (sv.gi >= sv.groups.length) { svClose(); return; }
    sv.ii = 0;
  }
  svRender();
}
function svRender() {
  const g = sv.groups[sv.gi];
  const s = g.items[sv.ii];
  const own = s.author.id === state.me.id;
  if (!s.viewed && !own) {
    s.viewed = true;
    api('POST', '/api/stories/' + s.id + '/view').catch(() => {});
    renderStories();
  }
  let media;
  const caption = s.text && s.type !== 'text' ? `<div class="sv-caption">${esc(s.text)}</div>` : '';
  if (s.type === 'text') media = `<div class="sv-text" style="background:${esc(s.bg || '#3390ec')}">${esc(s.text)}</div>`;
  else if (s.type === 'video') media = `<video class="sv-media" src="${esc(fixU(s.url))}" autoplay playsinline></video>`;
  else media = `<img class="sv-media" src="${esc(fixU(s.url))}" alt="">`;
  $('storyViewer').innerHTML = `
    <div class="sv-progress">${g.items.map((it, i) => `<span class="sv-seg ${i < sv.ii ? 'done' : i === sv.ii ? 'run' : ''}"><i style="animation-duration:${STORY_DUR[it.type] || 5000}ms"></i></span>`).join('')}</div>
    <div class="sv-head">
      ${avatarEl(g.author.avatar, g.author.name, 'avatar sm')}
      <div class="sv-who"><b>${esc(g.author.name)}</b><span>${fmtTime(s.createdAt)} · ${storyAudienceIcon(s)} живёт 24 ч</span></div>
      ${own ? `<span class="sv-count" id="svCount">👁 ${s.viewsCount}</span>
        <button class="sv-btn" data-sv-views="1">Кто смотрел</button>
        <button class="sv-btn" data-sv-del="${esc(s.id)}" title="Удалить">🗑</button>` : ''}
      <button class="sv-btn" data-sv-close="1" title="Закрыть">✕</button>
    </div>
    ${media}${caption}
    <div class="sv-tap sv-prev" data-sv-prev="1"></div><div class="sv-tap sv-next" data-sv-next="1"></div>`;
  clearTimeout(sv.timer);
  sv.timer = setTimeout(() => svGo(1), STORY_DUR[s.type] || 5000);
  const vid = $('storyViewer').querySelector('video');
  if (vid) vid.onloadedmetadata = () => {
    clearTimeout(sv.timer);
    sv.timer = setTimeout(() => svGo(1), Math.max(1500, Math.min((vid.duration || 5) * 1000, 15000)));
  };
}
$('storyViewer').addEventListener('click', async e => {
  if (!sv) return;
  if (e.target.closest('[data-sv-close]')) return svClose();
  if (e.target.closest('[data-sv-prev]')) return svGo(-1);
  if (e.target.closest('[data-sv-next]')) return svGo(1);
  const del = e.target.closest('[data-sv-del]');
  if (del) {
    const id = del.dataset.svDel;
    try {
      await api('DELETE', '/api/stories/' + id);
      state.myStories = state.myStories.filter(x => x.id !== id);
      state.stories = state.stories.filter(x => x.id !== id);
      const g = sv.groups[sv.gi];
      g.items = g.items.filter(x => x.id !== id);
      renderStories();
      if (!g.items.length) { svClose(); toast('🗑 История удалена'); return; }
      sv.ii = Math.min(sv.ii, g.items.length - 1);
      svRender();
      toast('🗑 История удалена');
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (e.target.closest('[data-sv-views]')) {
    const s = sv.groups[sv.gi].items[sv.ii];
    try {
      const d = await api('GET', '/api/stories/' + s.id + '/views');
      const list = d.views || [];
      openModal(`<h3>👁 Кто смотрел историю</h3>
        <div class="list-scroll">${list.length ? list.map(u => `<div class="search-result">
          <div class="avatar-wrap">${avatarEl(u.avatar, u.name, 'avatar sm')}</div>
          <div><div class="sr-name">${esc(u.name)}</div><div class="sr-nick">@${esc(u.username)}</div></div></div>`).join('') : '<p class="sub">Пока никто не смотрел</p>'}</div>
        <div class="modal-actions"><button class="btn primary" id="svwOk">Закрыть</button></div>`);
      $('svwOk').onclick = closeModal;
    } catch (err) { toast(err.message, true); }
  }
});
document.addEventListener('keydown', e => {
  if (!sv) return;
  if (e.key === 'Escape') svClose();
  else if (e.key === 'ArrowRight') svGo(1);
  else if (e.key === 'ArrowLeft') svGo(-1);
});

/* --------- создание истории --------- */
function storyCreateModal() {
  let file = null;
  let mode = 'all', chosen = [];
  const BGS = ['#3390ec', '#2b5278', '#8774e1', '#e17076', '#7bc862', '#e8a33d', '#6ec9cb', '#202b3c'];
  openModal(`<h3>📱 Новая история</h3>
    <p class="sub">Живёт 24 часа, потом исчезает сама</p>
    <div class="field"><button class="btn ghost" id="stPick" style="width:100%">🖼 Прикрепить фото или видео</button>
      <div class="sr-nick" id="stInfo" style="margin-top:6px">файл не выбран — или напиши текст ниже</div></div>
    <input type="file" id="stFile" accept="image/*,video/*" hidden>
    <div class="field"><label>Текст — если без файла, это история целиком; с файлом — подпись под ним</label><textarea id="stText" rows="2" placeholder="Напиши историю или подпись к фото…"></textarea></div>
    <div class="field"><label>Фон для текста</label>
      <div class="st-bgs">${BGS.map((b, i) => `<span class="st-bg ${i === 0 ? 'sel' : ''}" data-bg="${b}" style="background:${b}"></span>`).join('')}</div></div>
    <div class="field"><label>Кто увидит</label>
      <select id="stAud">
        <option value="all">👥 Все</option>
        <option value="except">🚫 Все, кроме выбранных</option>
        <option value="only">🔒 Только выбранные</option>
      </select></div>
    <div class="field" id="stUsersBox" hidden><label>Выбери людей</label>
      <div class="list-scroll st-users" id="stUsers"></div></div>
    <div class="modal-actions"><button class="btn ghost" id="stCancel">Отмена</button><button class="btn primary" id="stGo">Опубликовать</button></div>`);
  let bg = BGS[0];
  $('stPick').onclick = () => $('stFile').click();
  $('stFile').onchange = e => {
    file = e.target.files[0] || null;
    $('stInfo').textContent = file ? `📎 ${file.name} · ${fmtSize(file.size)}` : 'файл не выбран';
  };
  $('modalBox').querySelectorAll('.st-bg').forEach(el => el.onclick = () => {
    $('modalBox').querySelectorAll('.st-bg').forEach(x => x.classList.remove('sel'));
    el.classList.add('sel'); bg = el.dataset.bg;
  });
  $('stAud').onchange = () => {
    mode = $('stAud').value;
    $('stUsersBox').hidden = mode === 'all';
    if (mode !== 'all' && !$('stUsers').dataset.loaded) loadStoryUsers();
  };
  async function loadStoryUsers() {
    try {
      const d = await api('GET', '/api/users');
      const users = (d.users || []).filter(u => u.id !== state.me.id);
      $('stUsers').dataset.loaded = '1';
      $('stUsers').innerHTML = users.map(u => `<label class="st-user">
        <input type="checkbox" value="${esc(u.id)}" ${chosen.includes(u.id) ? 'checked' : ''}>
        ${avatarEl(u.avatar, u.name, 'avatar sm')} <span>${esc(u.name)}</span> <i>@${esc(u.username)}</i></label>`).join('') || '<p class="sub">Пока других людей нет</p>';
      $('stUsers').querySelectorAll('input').forEach(cb => cb.onchange = () => {
        chosen = [...$('stUsers').querySelectorAll('input:checked')].map(x => x.value);
      });
    } catch (e) { $('stUsers').innerHTML = '<p class="sub">Не удалось загрузить людей</p>'; }
  }
  $('stCancel').onclick = closeModal;
  $('stGo').onclick = async () => {
    const text = $('stText').value.trim();
    let type = 'text', url = null;
    if (file) {
      const isVideo = (file.type || '').startsWith('video');
      type = isVideo ? 'video' : 'photo';
      $('stGo').disabled = true;
      try {
        if (isVideo) {
          const d = await upload(file);
          url = d.url;
        } else {
          const dataUrl = await downscale(file, 1280);
          const blob = await (await fetch(dataUrl)).blob();
          const d = await upload(new File([blob], 'story.jpg', { type: 'image/jpeg' }));
          url = d.url;
        }
      } catch (e) { $('stGo').disabled = false; toast(e.message, true); return; }
    } else if (!text) { toast('Прикрепи файл или напиши текст', true); return; }
    try {
      await api('POST', '/api/stories', {
        type, url, text, bg,
        audience: { mode, users: chosen },
      });
      closeModal();
      loadStories();
      toast('📱 История опубликована');
    } catch (e) { toast(e.message, true); }
    finally { $('stGo').disabled = false; }
  };
}

/* 🔒 пароль на закрытый чат — спрашиваем только владельцу */
function chatLockPrompt(chat) {
  openModal(`<h3>🔒 Чат закрыт паролем</h3>
    <p class="sub">«${esc(chat.title)}» — на этот чат стоит твой пароль. Введи его, чтобы открыть.</p>
    <div class="field"><input id="lkPass" type="password" placeholder="Пароль" autocomplete="off"></div>
    <div class="modal-actions"><button class="btn ghost" id="lkCancel">Отмена</button><button class="btn primary" id="lkGo">Открыть</button></div>`);
  setTimeout(() => { const el = $('lkPass'); if (el) el.focus(); }, 60);
  const go = async () => {
    try {
      const d = await api('POST', '/api/chatlock/verify', { pass: $('lkPass').value });
      if (d.ok) { unlockedChats.add(chat.id); closeModal(); openChat(chat.id); }
      else { toast('Неверный пароль', true); $('lkPass').value = ''; $('lkPass').focus(); }
    } catch (e) { toast(e.message, true); }
  };
  $('lkGo').onclick = go;
  $('lkPass').onkeydown = e => { if (e.key === 'Enter') go(); };
  $('lkCancel').onclick = closeModal;
}

/* 💾 «Избранное»: закладка вместо аватара */
const BOOKMARK_SVG = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="#fff" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 3.5h11a1 1 0 0 1 1 1v16.2l-6.5-3.8-6.5 3.8V4.5a1 1 0 0 11-1z"/></svg>';
function savedAva(extra) { return `<div class="avatar bookmark-ava ${extra || ''}">${BOOKMARK_SVG}</div>`; }

async function renderChatList() {
  const seq = (state.clSeq = (state.clSeq || 0) + 1);   /* токен: не дать устаревшему рендеру перекрыть свежий */
  sortChats();
  const q = $('search').value.trim().toLowerCase();
  const list = state.chats.filter(c => !q || c.title.toLowerCase().includes(q) || (c.members || []).some(u => u.username.includes(q)));
  const box = $('chatList');
  const people = await peopleHTML(q);
  if (seq !== state.clSeq) return;   /* ⏩ пока грузились люди — список уже перерисовали заново */
  const chatsHTML = list.length ? list.map(c => {
      const other = c.type === 'dm' ? c.members.find(u => u.id !== state.me.id) : null;
      const av = c.avatar || (other && other.avatar);
      const online = other && other.online;
      const typingHere = (state.typing[c.id] || []).length > 0;
      let sub = '';
      if (typingHere) sub = '<i style="font-style:normal">печатает…</i>';
      return `<div class="chat-item ${state.current === c.id ? 'active' : ''}" data-id="${c.id}">
        <div class="avatar-wrap">${c.type === 'saved' ? savedAva() : avatarEl(av, c.title)}${online ? '<span class="online-dot"></span>' : ''}</div>
        <div class="ci-body">
          <div class="ci-top"><span class="ci-name">${esc(c.title)}${c.type === 'group' ? ' <span style="opacity:.6">👥</span>' : c.type === 'channel' ? ' <span style="opacity:.6">📢</span>' : ''}</span>
          <span class="ci-meta">${c.last ? fmtTime(c.last.createdAt) : ''}</span></div>
          <div class="ci-bottom"><span class="ci-preview">${sub || esc(previewText(c))}</span>
          ${c.unread ? `<span class="ci-unread">${c.unread}</span>` : ''}</div>
        </div>
      </div>`;
    }).join('')
    : `<div style="padding:26px 16px;color:var(--muted);text-align:center;font-size:14px;line-height:1.6">
      ${q ? 'Чатов не найдено' : 'Пока пусто.<br>Нажми <b>+</b> и найди друга по юзернейму,<br>или создай группу в меню ☰'}</div>`;
  box.innerHTML = adCardHTML() + people + chatsHTML;
  renderStories();
}

/* поиск людей с коротким кэшем: WS-события и печать не порождают лавину запросов */
let _peopleCache = { q: null, at: 0, html: '' };
async function peopleHTML(qRaw) {
  let q = qRaw;
  if (q.startsWith('@')) q = q.slice(1);
  if (q.length < 2) return '';
  if (_peopleCache.q === qRaw && Date.now() - _peopleCache.at < 5000) return _peopleCache.html;   /* недавний ответ — переиспользуем */
  let users = [];
  try { users = (await api('GET', '/api/search?q=' + encodeURIComponent(q))).users.filter(u => u.id !== state.me.id); } catch (e) {}
  if (!users.length || $('search').value.trim().toLowerCase() !== qRaw) return '';
  const html = `<div style="padding:8px 12px;color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:1px">Люди</div>` +
    users.slice(0, 8).map(u => `<div class="chat-item" data-user="${esc(u.username)}">
      <div class="avatar-wrap">${avatarEl(u.avatar, u.name)}${u.online ? '<span class="online-dot"></span>' : ''}</div>
      <div class="ci-body"><div class="ci-top"><span class="ci-name">${esc(u.name)} ${u.bot ? '🤖' : ''} ${u.premium ? '⭐' : ''}</span></div>
      <div class="ci-bottom"><span class="ci-preview">@${esc(u.username)}</span></div></div>
    </div>`).join('');
  _peopleCache = { q: qRaw, at: Date.now(), html };
  return html;
}

async function openDm(username) {
  try {
    const d = await api('POST', '/api/chats', { type: 'dm', username });
    upsertChat(d.chat);
    $('search').value = ''; renderChatList();
    openChat(d.chat.id);
  } catch (err) { toast(err.message, true); }
}

/* ------------------------------------------- 👤 чужие профили
 * Паролей здесь нет и быть не может: сервер отдаёт только публичные поля,
 * пароли видит исключительно владелец в своей панели. */
async function userModal(userId) {
  let u = state.users[userId] || (state.me && state.me.id === userId ? state.me : null);
  if (!u) {
    try {
      const d = await api('GET', '/api/users');
      (d.users || []).forEach(x => { state.users[x.id] = x; });
      u = state.users[userId];
    } catch (e) {}
  }
  if (!u) return;
  const dm = state.chats.find(c => c.type === 'dm' && (c.members || []).some(m => m.id === userId));
  const status = u.bot ? '🤖 бот' : (u.online ? 'в сети' : ('был(а) ' + ago(u.lastSeen || 0)));
  openModal(`
    <div class="up-head">
      ${avatarEl(u.avatar, u.name, 'avatar big')}
      <div class="up-name">${esc(u.name)}</div>
      <div class="up-status ${u.online ? 'on' : ''}">${esc(status)}</div>
    </div>
    <div class="up-info">
      <div class="up-row"><span>Имя пользователя</span><b>@${esc(u.username)}</b></div>
      ${u.bio ? `<div class="up-row"><span>О себе</span><b>${esc(u.bio)}</b></div>` : ''}
      ${u.premium ? `<div class="up-row"><span>Статус</span><b>⭐ «${esc(PLAN_LABEL[u.plan] || 'Плюс')}»</b></div>` : ''}
    </div>
    <div class="modal-actions">
      <button class="btn primary" id="upMsg" style="flex:1">💬 Написать</button>
      ${dm && !u.bot ? `<button class="btn ghost" id="upCall" style="flex:1">📞 Позвонить</button>` : ''}
      ${dm && !u.bot ? `<button class="btn ghost" id="upVideo" style="flex:1">🎥 Видео</button>` : ''}
    </div>`);
  $('upMsg').onclick = () => { closeModal(); if (dm) openChat(dm.id); else openDm(u.username); };
  if (dm && !u.bot) $('upCall').onclick = () => { closeModal(); openChat(dm.id).then(() => startCall(false)).catch(() => {}); };
  if (dm && !u.bot) $('upVideo').onclick = () => { closeModal(); openChat(dm.id).then(() => startCall(true)).catch(() => {}); };
}
/* 👥 участники группы: тап по участнику → его профиль */
function groupInfoModal() {
  const c = state.chatById[state.current];
  if (!c || (c.type !== 'group' && c.type !== 'channel')) return;
  const isCh = c.type === 'channel';
  const role = m => m.id === c.ownerId ? '👑 ' : (isCh && (c.admins || []).includes(m.id) ? '⭐ ' : '');
  openModal(`
    <div class="up-head">
      ${avatarEl(c.avatar, c.title, 'avatar big')}
      <div class="up-name">${esc(c.title)}</div>
      <div class="up-status">${isCh ? '📢 канал · ' : ''}${c.members.length} ${isCh ? 'подписчиков' : 'участников'}</div>
    </div>
    <div class="up-info">${c.members.map(m => `
      <div class="up-row up-member" data-mid="${esc(m.id)}">
        <span class="avatar-wrap">${avatarEl(m.avatar, m.name, 'avatar sm')}${m.online ? '<span class="online-dot"></span>' : ''}</span>
        <b>${role(m)}${esc(m.name || m.username)}</b>
        <span class="up-mnick">@${esc(m.username)}${m.online ? ' · в сети' : ''}</span>
      </div>`).join('')}
    </div>`);
  $('modalBox').querySelectorAll('[data-mid]').forEach(row => { row.onclick = () => userModal(row.dataset.mid); });
}
/* тап по шапке чата: собеседник → его профиль, группа → участники */
function chatHeadTap() {
  const c = state.chatById[state.current];
  if (!c) return;
  if (c.type === 'group' || c.type === 'channel') return groupInfoModal();
  const other = c.members.find(u => u.id !== state.me.id);
  if (other) userModal(other.id);
}
$('chatHead').onclick = chatHeadTap;
$('chatAvatar').onclick = chatHeadTap;

let _searchT = 0;
$('search').addEventListener('input', () => { clearTimeout(_searchT); _searchT = setTimeout(() => renderChatList(), 200); });
$('chatList').addEventListener('click', e => {
  const it = e.target.closest('.chat-item'); if (!it) return;
  if (it.dataset.user) return openDm(it.dataset.user);
  if (it.dataset.id) openChat(it.dataset.id);
});
/* тап по автору сообщения (аватар или имя в группе) → его профиль */
$('messages').addEventListener('click', e => {
  const t = e.target.closest('[data-profile]');
  if (t) userModal(t.dataset.profile);
});
function upsertChat(chat) {
  const i = state.chats.findIndex(c => c.id === chat.id);
  if (i >= 0) state.chats[i] = chat; else state.chats.push(chat);
  indexChats();
}
function removeChat(id) {
  delete state.chatById[id];
  state.chats = state.chats.filter(c => c.id !== id);
  if (state.current === id) {
    state.current = null;
    $('app').classList.remove('chat-open');
    $('chatView').hidden = true;
    $('emptyState').hidden = false;
    state.msgs = [];
  }
  renderChatList();
}

/* -------------------------------------------------------------- WebSocket */
function connectWS() {
  if (!state.token) return;
  if (state.ws) {   /* закрываем старый сокет — иначе остаётся «зомби» от прошлой сессии */
    const old = state.ws;
    state.ws = null;
    old.onclose = null; old.onerror = null; old.onmessage = null; old.onopen = null;
    try { old.close(); } catch (e) {}
  }
  let ws;
  try { ws = new WebSocket(`${wsBase()}?token=${encodeURIComponent(state.token)}`); }
  catch (e) { return scheduleReconnect(); }
  state.ws = ws;
  state.lastPong = Date.now();
  ws.onopen = () => {
    state.reconnectT = 0;
    state.lastPong = Date.now();
    /* после обрыва — догрузить пропущенное: список чатов и текущий чат заново */
    loadChats().catch(() => {});
    if (state.current) { loadMessages(state.current, 60).catch(() => {}); }
    state.typing = {};
    renderTypingBar();
  };
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.t === 'pong') { state.lastPong = Date.now(); return; }   /* живой сокет */
    m = fixU(m);
    handleEvent(m);
  };
  ws.onclose = () => { if (state.call) endCall('Связь потеряна', { send: false }); scheduleReconnect(); };
  ws.onerror = () => { try { ws.close(); } catch (e) {} };
}
/* зомби-сокет: если сервер молчит дольше 70с — рвём, onclose запустит реконнект */
setInterval(() => {
  if (state.ws && state.ws.readyState === 1 && state.lastPong && Date.now() - state.lastPong > 70000) {
    try { state.ws.close(); } catch (e) {}
  }
}, 15000);
function scheduleReconnect() {
  if (!state.token) return;
  /* быстрое восстановление: первые попытки через0.6-1-1.5 с, дальше плавный рост до8 с */
  state.reconnectT = Math.min(8000, (state.reconnectT || 600) * 1.5);
  clearTimeout(state.reconnTo);
  state.reconnTo = setTimeout(() => { if (state.token) connectWS(); }, state.reconnectT);
}
function wsSend(obj) { if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify(obj)); }

/* -------------------------------------------------------------- Звонки (WebRTC) */
const RTC_CFG = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }] };
state.call = null;

function callPeerOf(chat) { return chat && chat.type === 'dm' ? chat.members.find(u => u.id !== state.me.id) : null; }

/* --- рингтоны --- */
let _ringT = null;
function ringStart(kind) {
  ringStop();
  const tone = (f, at, dur, vol) => {
    try {
      const ctx = beep.ctx = beep.ctx || new (window.AudioContext || window.webkitAudioContext)();
      const t = ctx.currentTime;
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + at);
      g.gain.exponentialRampToValueAtTime(vol, t + at + 0.04);
      g.gain.exponentialRampToValueAtTime(0.0001, t + at + dur);
      o.connect(g).connect(ctx.destination);
      o.start(t + at); o.stop(t + at + dur + 0.05);
    } catch (e) {}
  };
  const tick = () => {
    if (kind === 'in') { tone(660, 0, 0.3, 0.16); tone(880, 0.35, 0.3, 0.16); }
    else { tone(425, 0, 0.4, 0.13); tone(425, 0.7, 0.4, 0.13); }
  };
  tick();
  _ringT = setInterval(tick, kind === 'in' ? 1800 : 2400);
}
function ringStop() { if (_ringT) { clearInterval(_ringT); _ringT = null; } }

/* --- окно звонка --- */
function openCallWindow() {
  const c = state.call; if (!c) return;
  const root = $('callRoot');
  if (c.group) {   /* групповой звонок: сетка участников */
    root.hidden = false;
    root.classList.remove('audio-only');
    $('callName').textContent = c.title;
    $('callAvatar').hidden = true;
    $('callTime').hidden = !c.connectedAt;
    if (c.connectedAt) $('callTime').textContent = fmtDur(Math.floor((Date.now() - c.connectedAt) / 1000));
    $('ccMic').classList.toggle('off', !c.mic);
    $('ccCam').classList.toggle('off', !c.cam);
    const scr = $('ccScreen'); if (scr) scr.classList.toggle('active', !!c.screen);
    refreshScreenBadge();
    renderCallGrid();
    const lv = $('callLocal');
    if (c.local && c.local.getVideoTracks().length && c.cam) { lv.hidden = false; lv.srcObject = c.local; lv.play().catch(() => {}); }
    else lv.hidden = true;
    return;
  }
  const hasVideo = !!(c.local && c.local.getVideoTracks().length);
  root.hidden = false;
  root.classList.toggle('audio-only', !hasVideo);
  $('callName').textContent = c.peerName;
  $('callAvatar').innerHTML = esc(initials(c.peerName));
  $('callAvatar').hidden = false;
  $('callTime').hidden = true; $('callTime').textContent = '0:00';
  $('ccMic').classList.toggle('off', !c.mic);
  $('ccCam').classList.toggle('off', !c.cam);
  const lv = $('callLocal');
  lv.hidden = !hasVideo;
  if (hasVideo) { lv.srcObject = c.local; lv.play().catch(() => {}); }
}
function hideCallWindow() {
  $('callRoot').hidden = true;
  try { $('callLocal').srcObject = null; $('callRemote').srcObject = null; } catch (e) {}
  const b = $('callScreenBadge'); if (b) b.hidden = true;
  const sc = $('ccScreen'); if (sc) sc.classList.remove('active');
  renderCallGrid();
}
function setCallState(s) { const el = $('callState'); if (el) el.textContent = s; }

function makePeer(c) {
  const pc = new RTCPeerConnection(RTC_CFG);
  c.pc = pc;
  if (c.local) c.local.getTracks().forEach(t => { try { pc.addTrack(t, c.local); } catch (e) {} });
  pc.onicecandidate = e => {
    if (e.candidate && state.call && state.call.pc === pc) wsSend({ t: 'call_ice', chatId: c.chatId, candidate: e.candidate.toJSON() });
  };
  pc.ontrack = e => {
    if (!state.call || state.call.pc !== pc) return;
    const v = $('callRemote');
    v.srcObject = e.streams[0];
    v.play().catch(() => {});
    if (e.streams[0] && e.streams[0].getVideoTracks().length) {
      $('callRoot').classList.remove('audio-only');
      $('callAvatar').hidden = true;
    }
  };
  pc.onconnectionstatechange = () => {
    if (!state.call || state.call.pc !== pc) return;
    if (pc.connectionState === 'connected') callConnected();
    else if (pc.connectionState === 'failed') endCall('Связь потеряна', { send: false });
  };
  pc.onnegotiationneeded = async () => {
    /* первоначальный offer делаем сами; пересогласование — только после соединения */
    if (!c.readyNeg || !state.call || state.call.pc !== pc || c.negT) return;
    c.negT = true;
    try {
      const off = await pc.createOffer();
      await pc.setLocalDescription(off);
      wsSend({ t: 'call_offer', chatId: c.chatId, video: c.video, sdp: pc.localDescription.sdp });
    } catch (e) {} finally { c.negT = false; }
  };
  return pc;
}

function callConnected() {
  const c = state.call; if (!c || c.connectedAt) return;
  c.connectedAt = Date.now();
  c.state = 'active';
  c.readyNeg = true;
  ringStop(); clearTimeout(c.dialT); clearTimeout(c.joinT);
  setCallState('');
  $('callTime').hidden = false;
  c.timer = setInterval(() => { $('callTime').textContent = fmtDur(Math.floor((Date.now() - c.connectedAt) / 1000)); }, 500);
}

function logCall(c, text) {
  api('POST', `/api/chats/${c.chatId}/messages`, { type: 'call', text }).catch(() => {});
}

/* --- исходящий звонок --- */
async function startCall(video) {
  const chat = state.chatById[state.current];
  if (!chat) return;
  if (chat.type === 'group') return startGroupCall(video);
  if (chat.type !== 'dm') return;
  if (state.call) { toast('Уже идёт звонок', true); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { toast('Звонки не поддерживаются на этом устройстве', true); return; }
  const peer = callPeerOf(chat);
  if (peer && peer.bot) { toast('🤖 Боты не принимают звонки', true); return; }   /* бот — не человек, звонить нельзя */
  const peerOffline = peer && !peer.online;   /* звонить можно и не в сети — собеседнику придёт уведомление */
  let local;
  try {
    local = await navigator.mediaDevices.getUserMedia({ audio: true, video: video ? { width: 1280, height: 720, facingMode: 'user' } : false });
  } catch (e) { toast('Нет доступа к ' + (video ? 'камере' : 'микрофону'), true); return; }
  const c = state.call = {
    chatId: chat.id, peerName: chat.title,
    role: 'caller', video: !!video, cam: !!video, mic: true,
    local, pc: null, connectedAt: 0, state: 'dialing', readyNeg: false, negT: false,
    dialT: null, ringT: null, timer: null, pendingIce: [],
  };
  makePeer(c);
  try {
    const offer = await c.pc.createOffer();
    await c.pc.setLocalDescription(offer);
    wsSend({ t: 'call_invite', chatId: c.chatId, video: !!video, sdp: c.pc.localDescription.sdp });
  } catch (e) { console.error('[call] offer error', e); endCall('Ошибка вызова', { send: false }); return; }
  openCallWindow();
  ringStart('out');
  setCallState('Идёт вызов…');
  if (peerOffline) { toast('📵 Собеседник не в сети — придёт уведомление'); setCallState('Не в сети — уведомим…'); }
  c.dialT = setTimeout(() => {
    if (state.call === c && c.state === 'dialing') endCall('Никто не ответил', { logMissed: true });
  }, 45000);
}

/* --- групповой звонок (mesh: каждый участник соединяется с каждым) --- */
async function startGroupCall(video) {
  const chat = state.chatById[state.current];
  if (!chat || chat.type !== 'group') return;
  if (state.call) { toast('Уже идёт звонок', true); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { toast('Звонки не поддерживаются на этом устройстве', true); return; }
  let local;
  try {
    local = await navigator.mediaDevices.getUserMedia({ audio: true, video: video ? { width: 1280, height: 720, facingMode: 'user' } : false });
  } catch (e) { toast('Нет доступа к ' + (video ? 'камере' : 'микрофону'), true); return; }
  const c = state.call = {
    group: true, chatId: chat.id, title: chat.title,
    role: 'host', isHost: true, video: !!video, cam: !!video, mic: true,
    local, peers: {}, connectedAt: 0, state: 'dialing',
    dialT: null, ringT: null, timer: null, joinT: null, pendingIce: [],
  };
  try { wsSend({ t: 'call_gstart', chatId: c.chatId, video: !!video }); } catch (e) {}
  openCallWindow();
  ringStart('out');
  setCallState('Приглашаю участников…');
  c.dialT = setTimeout(() => {
    if (state.call === c && !c.connectedAt) {
      const n = Object.keys(c.peers).length;
      endCall(n ? 'Не удалось связаться' : 'Никто не ответил');
    }
  }, 45000);
}
function onGroupCallStart(m) {
  const chat = state.chatById[m.chatId];
  if (!chat) return;
  if (state.call) {
    if (state.call.group && state.call.chatId === m.chatId) return;   /* уже в этом звонке */
    try { wsSend({ t: 'call_greject', chatId: m.chatId, reason: 'занят(а) в другом звонке' }); } catch (e) {}
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { try { wsSend({ t: 'call_greject', chatId: m.chatId, reason: 'устройство не поддерживает звонки' }); } catch (e) {} return; }
  const c = state.call = {
    group: true, chatId: m.chatId, title: chat.title,
    role: 'callee', isHost: false, video: !!m.video, cam: !!m.video, mic: true,
    local: null, peers: {}, connectedAt: 0, state: 'ringing',
    dialT: null, ringT: null, timer: null, joinT: null, pendingIce: [],
  };
  ringStart('in');
  openModal(`
    <div class="call-in">
      <div class="call-in-ava">${esc(initials(chat.title))}</div>
      <div class="call-in-name">${esc(chat.title)}</div>
      <div class="call-in-sub">👥 Групповой ${c.video ? 'видео' : ''}звонок</div>
      <div class="call-in-btns">
        <button class="btn danger" id="ciReject">Отклонить</button>
        <button class="btn primary" id="ciAccept">Ответить</button>
      </div>
    </div>`);
  $('ciAccept').onclick = acceptGroupCall;
  $('ciReject').onclick = () => rejectGroupCall('не принял(а) звонок');
  if (document.hidden && window.Notification && Notification.permission === 'granted') {
    try { new Notification(chat.title, { body: 'Групповой звонок', icon: 'icon.png' }); } catch (e) {}
  }
  c.ringT = setTimeout(() => { if (state.call === c && c.state === 'ringing') rejectGroupCall('не ответил(а)'); }, 45000);
}
async function acceptGroupCall() {
  const c = state.call; if (!c || !c.group || c.role !== 'callee') return;
  c.state = 'connecting';        /* 🛟 closeModal не должен отклонить принятое */
  closeModal(); ringStop(); clearTimeout(c.ringT);
  try {
    c.local = await navigator.mediaDevices.getUserMedia({ audio: true, video: c.video ? { width: 1280, height: 720, facingMode: 'user' } : false });
  } catch (e) {
    try { wsSend({ t: 'call_greject', chatId: c.chatId, reason: 'нет доступа к микрофону' }); } catch (e2) {}
    state.call = null; closeModal(); hideCallWindow();
    toast('Нет доступа к микрофону', true);
    return;
  }
  c.state = 'connecting';
  try { wsSend({ t: 'call_gjoin', chatId: c.chatId }); } catch (e) {}
  openCallWindow();
  setCallState('Присоединяюсь…');
  c.joinT = setTimeout(() => { if (state.call === c && !c.connectedAt) endCall('Не удалось связаться'); }, 20000);
}
function rejectGroupCall(reason) {
  const c = state.call; if (!c) return;
  try { wsSend({ t: 'call_greject', chatId: c.chatId, reason: reason || '' }); } catch (e) {}
  ringStop(); clearTimeout(c.ringT); clearTimeout(c.dialT);
  state.call = null;
  closeModal(); hideCallWindow();
}
function peerNameIn(c, pid) {
  const chat = state.chatById[c.chatId];
  const u = chat && (chat.members || []).find(x => x.id === pid);
  if (u) return u.name;
  return pid === (state.me && state.me.id) ? 'Ты' : 'Участник';
}
function makeGroupPeer(c, pid) {
  if (c.peers[pid]) return c.peers[pid];
  const p = { pc: new RTCPeerConnection(RTC_CFG), name: peerNameIn(c, pid), initialDone: false, negT: false, pendingIce: [], stream: null, connected: false };
  c.peers[pid] = p;
  if (c.local) c.local.getTracks().forEach(t => { try { p.pc.addTrack(t, c.local); } catch (e) {} });
  p.pc.onicecandidate = e => {
    if (e.candidate && state.call && state.call.peers[pid] === p) wsSend({ t: 'call_ice', chatId: c.chatId, to: pid, candidate: e.candidate.toJSON() });
  };
  p.pc.ontrack = e => {
    if (!state.call || state.call.peers[pid] !== p) return;
    p.stream = e.streams[0] || new MediaStream([e.track]);
    if (p.stream) p.stream.onremovetrack = () => renderCallGrid();
    renderCallGrid();
  };
  p.pc.onconnectionstatechange = () => {
    if (!state.call || state.call.peers[pid] !== p) return;
    if (p.pc.connectionState === 'connected') { p.connected = true; callConnected(); }
    else if (p.pc.connectionState === 'failed') { closeGroupPeer(state.call, pid); toast('Связь с участником потеряна', true); }
  };
  p.pc.onnegotiationneeded = async () => {
    if (!state.call || state.call.peers[pid] !== p) return;
    if (!p.initialDone || p.negT || p.pc.signalingState !== 'stable') return;
    p.negT = true;
    try {
      const off = await p.pc.createOffer();
      await p.pc.setLocalDescription(off);
      wsSend({ t: 'call_offer', chatId: c.chatId, to: pid, video: state.call.video, sdp: p.pc.localDescription.sdp });
    } catch (e) {} finally { p.negT = false; }
  };
  return p;
}
function closeGroupPeer(c, pid) {
  const p = c.peers[pid]; if (!p) return;
  delete c.peers[pid];
  try { p.pc.onconnectionstatechange = null; p.pc.ontrack = null; p.pc.close(); } catch (e) {}
  renderCallGrid();
}
function renderCallGrid() {
  const c = state.call;
  const grid = $('callGrid'); if (!grid) return;
  if (!c || !c.group) { grid.hidden = true; grid.innerHTML = ''; return; }
  grid.hidden = false;
  const ids = Object.keys(c.peers);
  if (!ids.length) {
    grid.dataset.n = '1';
    grid.innerHTML = '<div class="call-tile"><div class="tile-ava">👥</div><div class="tile-name">Жду участников…</div></div>';
    return;
  }
  grid.dataset.n = String(Math.min(ids.length, 4));
  grid.innerHTML = ids.map(pid => {
    const p = c.peers[pid];
    const hasVideo = !!(p.stream && p.stream.getVideoTracks().length);
    return `<div class="call-tile"><video autoplay playsinline${hasVideo ? '' : ' hidden'}></video><div class="tile-ava">${esc(initials(p.name || '?'))}</div><div class="tile-name">${esc(p.name || 'Участник')}</div></div>`;
  }).join('');
  const tiles = grid.querySelectorAll('.call-tile');
  ids.forEach((pid, i) => {
    const p = c.peers[pid];
    const v = tiles[i] && tiles[i].querySelector('video');
    if (v && p.stream) { v.hidden = false; v.srcObject = p.stream; v.play().catch(() => {}); }
  });
}
async function onGroupCallEvent(m, c) {
  if (m.t === 'call_screen') {
    c.peerScreen = !!m.on;
    refreshScreenBadge();
    if (m.on) toast('🖥 ' + (peerNameIn(c, m.from) || 'Собеседник') + ' показывает экран');
    return;
  }
  if (m.t === 'call_gpeers') {
    for (const pid of (m.peers || [])) {
      if (pid === (state.me && state.me.id) || c.peers[pid]) continue;
      const p = makeGroupPeer(c, pid);
      try {
        const off = await p.pc.createOffer();
        await p.pc.setLocalDescription(off);
        p.initialDone = true;
        wsSend({ t: 'call_offer', chatId: c.chatId, to: pid, video: c.video, sdp: p.pc.localDescription.sdp });
      } catch (e) {}
    }
    return;
  }
  if (m.t === 'call_gjoined') { if (c.state === 'dialing' || c.state === 'connecting') setCallState('Соединяемся…'); return; }
  if (m.t === 'call_ggone') { endCall('Звонок уже закончили', { send: false }); return; }
  if (m.t === 'call_greject') {
    const nm = peerNameIn(c, m.from) || 'Участник';
    toast(nm + (m.reason ? ': ' + m.reason : ' не участвует'), true);
    return;
  }
  if (m.t === 'call_gleave') {
    const nm = peerNameIn(c, m.from);
    closeGroupPeer(c, m.from);
    if (!Object.keys(c.peers).length && c.connectedAt) { endCall('Все вышли из звонка', { send: false }); return; }
    if (nm) toast(nm + ' вышел(ла) из звонка');
    return;
  }
  if (m.t === 'call_offer') {
    (async () => {
      const p = makeGroupPeer(c, m.from);
      if (p.pc.signalingState !== 'stable') return;
      try {
        await p.pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
        for (const cand of (p.pendingIce || [])) { try { await p.pc.addIceCandidate(new RTCIceCandidate(cand)); } catch (e) {} }
        p.pendingIce = [];
        const ans = await p.pc.createAnswer();
        await p.pc.setLocalDescription(ans);
        p.initialDone = true;
        wsSend({ t: 'call_answer', chatId: c.chatId, to: m.from, video: c.video, sdp: p.pc.localDescription.sdp });
        renderCallGrid();
      } catch (e) {}
    })();
    return;
  }
  if (m.t === 'call_answer') {
    (async () => {
      const p = c.peers[m.from]; if (!p) return;
      if (p.pc.signalingState !== 'have-local-offer') return;
      try {
        await p.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
        for (const cand of (p.pendingIce || [])) { try { await p.pc.addIceCandidate(new RTCIceCandidate(cand)); } catch (e) {} }
        p.pendingIce = [];
      } catch (e) {}
    })();
    return;
  }
  if (m.t === 'call_ice') {
    const p = c.peers[m.from]; if (!p) return;
    if (p.pc.remoteDescription) p.pc.addIceCandidate(new RTCIceCandidate(m.candidate)).catch(() => {});
    else p.pendingIce.push(m.candidate);
    return;
  }
}

/* --- входящий звонок --- */
function onCallInvite(m) {
  const chat = state.chatById[m.chatId];
  if (state.call) {
    if (state.call.chatId === m.chatId && state.call.state === 'ringing') return;  /* дубль — уже звоним */
    wsSend({ t: 'call_busy', chatId: m.chatId, reason: 'Занято' });
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { wsSend({ t: 'call_busy', chatId: m.chatId, reason: 'Не поддерживается' }); return; }
  const peer = callPeerOf(chat);
  const c = state.call = {
    chatId: m.chatId, peerName: (peer && peer.name) || (chat ? chat.title : 'Звонок'),
    role: 'callee', video: !!m.video, cam: !!m.video, mic: true,
    offerSdp: m.sdp, local: null, pc: null, connectedAt: 0, state: 'ringing',
    readyNeg: false, negT: false, dialT: null, ringT: null, timer: null, pendingIce: [],
  };
  ringStart('in');
  openModal(`
    <div class="call-in">
      <div class="call-in-ava">${esc(initials(c.peerName))}</div>
      <div class="call-in-name">${esc(c.peerName)}</div>
      <div class="call-in-sub">${c.video ? '📹 Входящий видеозвонок' : '🎙 Входящий звонок'}</div>
      <div class="call-in-btns">
        <button class="btn danger" id="ciReject">Отклонить</button>
        <button class="btn primary" id="ciAccept">Ответить</button>
      </div>
    </div>`);
  $('ciAccept').onclick = acceptCall;
  $('ciReject').onclick = () => rejectCall('Звонок отклонён');
  if (document.hidden && window.Notification && Notification.permission === 'granted') {
    try { new Notification(c.peerName, { body: c.video ? 'Видеозвонок' : 'Звонок', icon: 'icon.png' }); } catch (e) {}
  }
  c.ringT = setTimeout(() => { if (state.call === c && c.state === 'ringing') rejectCall('Пропущенный звонок'); }, 45000);
}

async function acceptCall() {
  const c = state.call; if (!c || c.role !== 'callee') return;
  c.state = 'connecting';        /* 🛟 closeModal (фон/Escape) не должен отклонить то, что уже приняли */
  closeModal(); ringStop(); clearTimeout(c.ringT);
  try {
    c.local = await navigator.mediaDevices.getUserMedia({ audio: true, video: c.video ? { width: 1280, height: 720, facingMode: 'user' } : false });
  } catch (e) {
    wsSend({ t: 'call_busy', chatId: c.chatId, reason: 'Нет доступа к ' + (c.video ? 'камере' : 'микрофону') });
    state.call = null;
    toast('Нет доступа к ' + (c.video ? 'камере' : 'микрофону'), true);
    return;
  }
  c.state = 'connecting';
  makePeer(c);
  try {
    await c.pc.setRemoteDescription({ type: 'offer', sdp: c.offerSdp });
    for (const cand of (c.pendingIce || [])) { try { await c.pc.addIceCandidate(new RTCIceCandidate(cand)); } catch (e) {} }
    c.pendingIce = [];
    const ans = await c.pc.createAnswer();
    await c.pc.setLocalDescription(ans);
    wsSend({ t: 'call_answer', chatId: c.chatId, video: c.video, sdp: c.pc.localDescription.sdp });
  } catch (e) { console.error('[call] accept error', e); endCall('Ошибка соединения', { send: false }); return; }
  c.readyNeg = true;
  openCallWindow();
  setCallState('Соединяемся…');
}

function rejectCall(reason) {
  const c = state.call; if (!c) return;
  wsSend({ t: 'call_reject', chatId: c.chatId, reason: reason || 'Отклонён' });
  ringStop(); clearTimeout(c.dialT); clearTimeout(c.ringT);
  state.call = null;
  closeModal(); hideCallWindow();
}

function endCall(reason, opts = {}) {
  const c = state.call; if (!c) return;
  if (opts.send !== false) {
    try { wsSend(c.group ? { t: 'call_gleave', chatId: c.chatId } : { t: 'call_end', chatId: c.chatId, reason: reason || '' }); } catch (e) {}
  }
  ringStop();
  clearTimeout(c.dialT); clearTimeout(c.ringT); clearTimeout(c.joinT);
  if (c.timer) { clearInterval(c.timer); c.timer = null; }
  try { c.pc && c.pc.close(); } catch (e) {}
  if (c.peers) Object.values(c.peers).forEach(p => { try { p.pc.onconnectionstatechange = null; p.pc.close(); } catch (e) {} });
  /* остановить трансляцию экрана, если шла — иначе ОС продолжит захват */
  if (c.screenTrack) { try { c.screenTrack.onended = null; c.screenTrack.stop(); } catch (e) {} c.screenTrack = null; c.screen = false; }
  if (c.local) c.local.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
  state.call = null;
  closeModal();
  hideCallWindow();
  const dur = c.connectedAt ? Math.round((Date.now() - c.connectedAt) / 1000) : 0;
  if (reason) toast(reason);
  if (c.group) { if (c.connectedAt) logCall(c, `Групповой ${c.video ? 'видео' : ''}звонок · ${fmtDur(dur)}`); }
  else if (c.role === 'caller' && dur > 0) logCall(c, `${c.video ? 'Видеозвонок' : 'Аудиозвонок'} · ${fmtDur(dur)}`);
  else if (c.role === 'caller' && opts.logMissed) logCall(c, 'Пропущенный звонок');
}

function onCallEvent(m) {
  const c = state.call;
  if (m.t === 'call_invite') return onCallInvite(m);
  if (m.t === 'call_gstart') return onGroupCallStart(m);
  if (!c || c.chatId !== m.chatId) return;
  if (m.t === 'call_offline') { setCallState('📵 Не в сети — уведомим, когда появится'); return; }
  if (c.group) return onGroupCallEvent(m, c);
  if (m.t === 'call_answer') {
    if (!c.pc) {   /* принято на другом устройстве — замолкаем */
      if (c.state === 'ringing') { ringStop(); clearTimeout(c.ringT); state.call = null; closeModal(); }
      return;
    }
    (async () => {
      if (!c.pc) return;
      if (c.pc.signalingState !== 'have-local-offer') return;   /* защита от повторного ответа */
      try {
        await c.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
        c.state = 'connecting';
        setCallState('Соединяемся…');
      } catch (e) { console.error('[call] answer error', e); endCall('Ошибка соединения', { send: false }); }
    })();
    return;
  }
  if (m.t === 'call_offer') {   /* пересогласование: собеседник включил камеру */
    (async () => {
      if (!c.pc || c.pc.signalingState !== 'stable') return;
      try {
        await c.pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
        const a = await c.pc.createAnswer();
        await c.pc.setLocalDescription(a);
        wsSend({ t: 'call_answer', chatId: c.chatId, video: c.video, sdp: c.pc.localDescription.sdp });
        if (m.video) {
          c.video = true;
          $('callRoot').classList.remove('audio-only');
          $('callAvatar').hidden = true;
        }
      } catch (e) { console.error('[call] renegotiation error', e); }
    })();
    return;
  }
  if (m.t === 'call_ice') {
    if (c.pc) c.pc.addIceCandidate(new RTCIceCandidate(m.candidate)).catch(() => {});
    else c.pendingIce.push(m.candidate);
    return;
  }
  if (m.t === 'call_screen') {   /* собеседник начал/остановил трансляцию экрана */
    c.peerScreen = !!m.on;
    refreshScreenBadge();
    if (m.on) {
      $('callRoot').classList.remove('audio-only');   /* трансляция видна даже в аудио-звонке */
      $('callAvatar').hidden = true;
      toast('🖥 ' + c.peerName + ' показывает экран');
    } else if (!c.group && !(c.local && c.local.getVideoTracks().length)) {
      $('callRoot').classList.add('audio-only');      /* трансляция кончилась — назад аудио-вид */
      $('callAvatar').hidden = false;
    }
    return;
  }
  if (m.t === 'call_reject') { endCall(m.reason || 'Звонок отклонён', { send: false, logMissed: c.role === 'caller' }); return; }
  if (m.t === 'call_busy') { endCall(m.reason || 'Абонент занят', { send: false }); return; }
  if (m.t === 'call_end') { endCall(m.reason || 'Звонок завершён', { send: false }); return; }
}

/* --- кнопки --- */
$('btnCallAudio').onclick = () => startCall(false);
$('btnCallVideo').onclick = () => startCall(true);
$('ccEnd').onclick = () => endCall('Звонок завершён');
$('ccMic').onclick = () => {
  const c = state.call; if (!c || !c.local) return;
  const t = c.local.getAudioTracks()[0]; if (!t) return;
  t.enabled = !t.enabled; c.mic = t.enabled;
  $('ccMic').classList.toggle('off', !c.mic);
  $('ccMic').textContent = c.mic ? '🎤' : '🔇';
};
$('ccCam').onclick = async () => {
  const c = state.call; if (!c) return;
  if (c.screen) { toast('Сначала останови трансляцию экрана 🖥', true); return; }
  try {
    if (!c.local || !c.local.getVideoTracks().length) {
      const s = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, facingMode: 'user' } });
      const vt = s.getVideoTracks()[0];
      c.local.addTrack(vt);
      c.cam = true; c.video = true;
      if (c.group) { for (const p of Object.values(c.peers)) { try { p.pc.addTrack(vt, c.local); } catch (e) {} } }
      else if (c.pc) c.pc.addTrack(vt, c.local);
      $('callRoot').classList.remove('audio-only');
      $('callAvatar').hidden = true;
      const lv = $('callLocal');
      lv.hidden = false; lv.srcObject = c.local; lv.play().catch(() => {});
    } else {
      const vt = c.local.getVideoTracks()[0];
      vt.enabled = !vt.enabled; c.cam = vt.enabled;
      $('callLocal').hidden = !c.cam;
    }
    $('ccCam').classList.toggle('off', !c.cam);
  } catch (e) { toast('Камера недоступна', true); }
};

/* --- трансляция экрана в звонке --- */
function refreshScreenBadge() {
  const b = $('callScreenBadge'); if (!b) return;
  const c = state.call;
  const local = !!(c && c.screen), peer = !!(c && c.peerScreen);
  if (local && peer) { b.hidden = false; b.textContent = '🖥 Вы оба показываете экран'; }
  else if (local) { b.hidden = false; b.textContent = '🖥 Ты показываешь экран — собеседник видит его'; }
  else if (peer) { b.hidden = false; b.textContent = '🖥 ' + (c.peerName || c.title || 'Собеседник') + ' показывает экран'; }
  else b.hidden = true;
}
async function stopScreenShare() {
  try { nativeScreenStop(); } catch (e) {}
  const c = state.call;
  if (!c || !c.screenTrack) return;
  const st = c.screenTrack;
  c.screenTrack = null; c.screen = false;
  try { st.onended = null; st.stop(); } catch (e) {}
  const cam = c.local && c.local.getVideoTracks().find(t => t !== st);
  const sender = c.pc && (c.pc.getSenders().find(x => x.track === st) ||
    c.pc.getSenders().find(x => x.track && x.track.kind === 'video'));
  try {
    if (c.group) {                            /* mesh: возвращаем камеру в каждом соединении */
      for (const p of Object.values(c.peers)) {
        const s = p.pc.getSenders().find(x => x.track === st);
        if (!s) continue;
        if (cam) await s.replaceTrack(cam);
        else p.pc.removeTrack(s);
      }
    } else if (c._screenAdded) {              /* экран добавляли как новый трек — снимаем его */
      if (c.local) c.local.removeTrack(st);
      if (sender && c.pc) c.pc.removeTrack(sender);   /* уйдёт пересогласование */
    } else if (sender && cam) {
      await sender.replaceTrack(cam);           /* вернули камеру без пересогласования */
    }
  } catch (e) {}
  c._screenAdded = false;
  const lv = $('callLocal');
  if (cam && c.cam) { lv.hidden = false; lv.srcObject = c.local; lv.play().catch(() => {}); }
  else lv.hidden = true;
  const btn = $('ccScreen'); if (btn) btn.classList.remove('active');
  refreshScreenBadge();
  try { wsSend({ t: 'call_screen', chatId: c.chatId, on: false }); } catch (e) {}
}
$('ccScreen').onclick = async () => {
  const c = state.call; if (!c) return;
  if (c.screen) { stopScreenShare(); toast('🖥 Трансляция остановлена'); return; }
  let st = null;
  if (tfScreen()) {
    /* телефон (Android-приложение): нативная запись экрана вместо getDisplayMedia */
    try { st = await nativeScreenStart(); }
    catch (e) {
      const msg = (e && e.message) || '';
      toast(msg.indexOf('отмен') >= 0 ? 'Показ экрана отменён' : (msg || 'Не удалось запустить показ экрана'), true);
      return;
    }
  } else {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      toast('📱 На телефонах показывать экран пока нельзя — это запрет самих браузеров (и iPhone, и Android), транслировать умеют только компьютеры. А чужую трансляцию с телефона смотреть — можно.', true); return;
    }
    let s;
    try { s = await navigator.mediaDevices.getDisplayMedia({ video: true }); }
    catch (e) { if (!e || e.name !== 'NotAllowedError') toast('Не удалось запустить трансляцию', true); return; }
    st = s.getVideoTracks()[0];
  }
  if (!st) return;
  c.screenTrack = st; c.screen = true;
  try {
    if (c.group) {                             /* mesh: экран каждому участнику */
      for (const p of Object.values(c.peers)) {
        const s = p.pc.getSenders().find(x => x.track && x.track.kind === 'video');
        if (s) await s.replaceTrack(st);
        else p.pc.addTrack(st, c.local);
      }
      c.video = true;
    } else {
      const sender = c.pc && c.pc.getSenders().find(x => x.track && x.track.kind === 'video');
      if (sender) {
        await sender.replaceTrack(st);            /* мгновенно, без пересогласования */
        c._screenAdded = false;
      } else {
        c.local.addTrack(st);                     /* звонок был без видео */
        if (c.pc) c.pc.addTrack(st, c.local);     /* onnegotiationneeded уйдёт offer */
        c._screenAdded = true;
        c.video = true;
        $('callRoot').classList.remove('audio-only');
        $('callAvatar').hidden = true;
      }
    }
  } catch (e) { toast('Не удалось включить трансляцию', true); c.screen = false; c.screenTrack = null; try { st.stop(); } catch (e2) {} return; }
  st.onended = () => { stopScreenShare(); toast('🖥 Трансляция остановлена'); };
  const lv = $('callLocal');
  lv.hidden = false; lv.srcObject = new MediaStream([st]); lv.play().catch(() => {});
  const btn = $('ccScreen'); if (btn) btn.classList.add('active');
  refreshScreenBadge();
  try { wsSend({ t: 'call_screen', chatId: c.chatId, on: true }); } catch (e) {}
  toast('🖥 Трансляция экрана запущена');
};

function handleEvent(m) {
  if (m.t === 'pending_calls') {
    (m.calls || []).forEach(p => {
      const name = p.fromName || 'Кто-то';
      toast((p.kind === 'group' ? '👥 Пропущенный групповой звонок: ' : '🔕 Пропущенный звонок: ') + name, true);
    });
    return;
  }
  if (typeof m.t === 'string' && m.t.indexOf('call_') === 0) { onCallEvent(m); return; }
  if (m.t === 'msg') {
    const chat = state.chatById[m.chatId];
    const isMine = m.msg.userId === state.me.id;
    if (state.current === m.chatId && document.querySelector('.chat-view:not([hidden])')) {
      /* своё сообщение пришло через эфир, а локальное ещё «⏳» — заменяем его, а не добавляем второе */
      const twin = isMine ? state.msgs.find(x => x.pending && x.id !== m.msg.id && x.type === m.msg.type &&
        (x.text || '') === (m.msg.text || '') && Date.now() - x.createdAt < 60000) : null;
      if (twin) replaceLocal(twin.id, m.msg); else appendMsg(m.msg, true);
      if (!isMine) api('POST', `/api/chats/${m.chatId}/read`, { before: m.msg.id }).catch(() => {});
    }
    refreshChatFromMsg(m.chatId, m.msg);
    if (!isMine && m.chatId !== state.current) {
      const title = chat ? chat.title : 'TeleFamily';
      const body = m.msg.type === 'text' ? m.msg.text : ({ image: '📷 Фото', video: '📹 Видео', voice: '🎤 Голосовое', videonote: '⭕ Кружок', file: '📄 Файл', call: '📞 ' + (m.msg.text || 'Звонок'), fun: '🎉 ' + funLabel(m.msg.text) }[m.msg.type] || '');
      notify(`${m.msg.authorName}${chat && chat.type === 'group' ? ' @ ' + title : ''}`, body.slice(0, 120));
    }
    /* notify() выше уже beep'ит для чужих чатов — здесь звук только для открытого чата (иначе двойной) */
    if (!isMine && m.chatId === state.current) beep();
    renderChatList();
    return;
  }
  if (m.t === 'msg_update') {
    replaceMsg(m.msg);
    const c = state.chatById[m.msg.chatId];
    if (c && c.last && c.last.id === m.msg.id) { c.last = m.msg; renderChatList(); }
    return;
  }
  if (m.t === 'story_new') {
    if (m.story && state.me && m.story.author && m.story.author.id === state.me.id) {
      if (!state.myStories.find(x => x.id === m.story.id)) state.myStories.push(m.story);
      if (!state.stories.find(x => x.id === m.story.id)) state.stories.push(m.story);
    } else if (m.story) {
      if (!state.stories.find(x => x.id === m.story.id)) state.stories.unshift(m.story);
    }
    renderStories();
    return;
  }
  if (m.t === 'story_deleted') {
    state.stories = state.stories.filter(x => x.id !== m.id);
    state.myStories = state.myStories.filter(x => x.id !== m.id);
    renderStories();
    return;
  }
  if (m.t === 'story_viewed') {
    state.myStories.forEach(x => { if (x.id === m.id) x.viewsCount = m.viewsCount; });
    const c = $('svCount');
    if (c && sv && sv.groups[sv.gi].items[sv.ii] && sv.groups[sv.gi].items[sv.ii].id === m.id) {
      sv.groups[sv.gi].items[sv.ii].viewsCount = m.viewsCount;
      c.textContent = '👁 ' + m.viewsCount;
    }
    return;
  }
  if (m.t === 'chat_update') {
    const existed = !!state.chatById[m.chat.id];
    upsertChat(m.chat);
    state.typing[m.chat.id] = m.chat.typing || [];
    if (state.current === m.chat.id) renderChatSub();
    renderChatList();
    if (!existed && m.chat.last === null) { /* новый чат */ }
    return;
  }
  if (m.t === 'chat_deleted') {
    removeChat(m.chatId);
    if (commentsOpenId && state.msgs && !state.msgs.find(x => x.id === commentsOpenId)) { commentsOpenId = null; closeModal(); }
    return;
  }
  if (m.t === 'comments') {
    state.comments = state.comments || {};
    state.comments[m.msgId] = m.comments;
    if (commentsOpenId === m.msgId) renderComments(m.msgId, m.comments);
    return;
  }
  if (m.t === 'typing') {
    const arr = state.typing[m.chatId] = state.typing[m.chatId] || [];
    if (m.on && !arr.includes(m.userId)) arr.push(m.userId);
    if (!m.on) { const i = arr.indexOf(m.userId); if (i >= 0) arr.splice(i, 1); }
    if (state.current === m.chatId) renderTypingBar();
    renderChatList();
    return;
  }
  if (m.t === 'presence') {
    for (const c of state.chats) for (const u of c.members) if (u.id === m.userId) u.online = m.online;
    if (state.current) renderChatSub();
    renderChatList();
    return;
  }
  if (m.t === 'user_update') {
    if (m.user.id === state.me.id) { state.me = m.user; renderMe(); }
    for (const c of state.chats) for (const u of c.members) if (u.id === m.user.id) Object.assign(u, m.user);
    if (state.current) renderChatHeader();
    renderChatList();
    return;
  }
}
function refreshChatFromMsg(chatId, msg) {
  const c = state.chatById[chatId];
  if (!c) { loadChats(); return; }
  c.last = msg;
  if (state.current !== chatId) c.unread = (c.unread || 0) + 1;
  sortChats();
}

/* -------------------------------------------------------------- чат */
/* загрузка страницы сообщений; before — догрузить более старые (прокрутка вверх) */
async function loadMessages(id, limit, before) {
  const d = await api('GET', `/api/chats/${id}/messages?limit=${limit || 60}` + (before ? `&before=${before}` : ''));
  if (state.current !== id) return d;   /* 🏁 чат уже сменили — чужое не рисуем */
  state.hasMore = !!d.hasMore;
  if (before && state.msgs.length) {
    /* догрузка старой истории: приклеиваем сверху, сохраняя место чтения */
    const box = $('messages');
    const keepBottom = box.scrollHeight - box.scrollTop;
    const ids = new Set(d.messages.map(x => x.id));
    state.msgs = d.messages.concat(state.msgs.filter(x => !ids.has(x.id)));
    state.keepFromBottom = keepBottom;
    renderMessages();
    state.keepFromBottom = null;
  } else {
    state.msgs = d.messages;
    renderMessages();
  }
  return d;
}
async function openChat(id) {
  const chat = state.chatById[id];
  if (!chat) return;
  /* 🔒 закрытый чат владельца: спрашиваем пароль, остальным — не мешаем */
  if (state.me && state.me.owner && chat.lock && !unlockedChats.has(id)) { chatLockPrompt(chat); return; }
  state.current = id;
  state.replyTo = null; $('replyBar').hidden = true;
  resetChatSearchUI();   /* поиск — всегда на конкретный чат: при переключении сбрасываем */
  $('emptyState').hidden = true; $('chatView').hidden = false;
  $('app').classList.add('chat-open');
  renderChatHeader();
  renderChatList();
  $('messages').innerHTML = '<div style="margin:auto;color:var(--muted)">Загрузка…</div>';
  try {
    await loadMessages(id, 60);
    if (state.current !== id) return;
    markRead(id);
  } catch (e) { if (state.current === id) toast(e.message, true); }
  if (state.current !== id) return;
  try { $('input').value = loadDraft(id); autoGrow(); } catch (e) {}   /* вернуть черновик */
  renderQuick(); renderMood();   /* 💡 черновик мог смениться — подсказки пересчитываем */
  renderTypingBar();
}
function markRead(id) {
  const c = state.chatById[id]; if (!c) return;
  const before = c.last ? c.last.id : 0;
  api('POST', `/api/chats/${id}/read`, { before }).then(() => { c.unread = 0; renderChatList(); }).catch(() => {});
}
function renderChatHeader() {
  const c = state.chatById[state.current]; if (!c) return;
  const other = c.type === 'dm' ? c.members.find(u => u.id !== state.me.id) : null;
  const isSaved = c.type === 'saved';
  $('chatTitle').textContent = c.title;
  /* ботам звонить нельзя: кнопки вызова в шапке прячем (как и в профиле) */
  const botPeer = !!(other && other.bot);
  $('btnCallAudio').hidden = isSaved || botPeer || (c.type !== 'dm' && c.type !== 'group');
  $('btnCallVideo').hidden = isSaved || botPeer || (c.type !== 'dm' && c.type !== 'group');
  $('chatAvatar').outerHTML = isSaved
    ? `<div id="chatAvatar" class="avatar bookmark-ava">${BOOKMARK_SVG}</div>`
    : c.avatar || (other && other.avatar)
    ? `<img id="chatAvatar" class="avatar" src="${esc(c.avatar || other.avatar)}">`
    : `<div id="chatAvatar" class="avatar" style="background:${tgColor(c.title)}">${esc(initials(c.title))}</div>`;
  renderChatSub();
}
/* кто может публиковать и модерировать: владелец сайта, создатель чата, админ канала */
function chatMod(c) {
  return !!c && !!(state.me && (state.me.owner || c.ownerId === state.me.id ||
    (c.type === 'channel' && (c.admins || []).includes(state.me.id))));
}
function renderChatSub() {
  const c = state.chatById[state.current]; if (!c) return;
  /* в канале подписчики только читают — поле ввода скрыто */
  const comp = $('composer');
  if (comp) comp.hidden = c.type === 'channel' && !chatMod(c);
  /* реклама бесплатного тарифа — полоса над полем ввода */
  const ad = $('adBar');
  if (ad) { const h = adCardHTML(); ad.innerHTML = h; ad.hidden = !h; }
  const typing = state.typing[c.id] || [];
  const sub = $('chatSub');
  if (typing.length) {
    sub.textContent = typing.length === 1 ? 'печатает…' : `${typing.length} печатают…`;
    sub.classList.add('live');
    return;
  }
  sub.classList.remove('live');
  if (c.type === 'saved') sub.textContent = 'Сохранённые сообщения';
  else if (c.type === 'group') sub.textContent = `${c.members.length} участников`;
  else if (c.type === 'channel') sub.textContent = `${c.members.length} подписчиков`;
  else {
    const other = c.members.find(u => u.id !== state.me.id);
    sub.textContent = !other ? '' : other.bot ? '🤖 бот' : (other.online ? 'в сети' : 'был(а) ' + ago(other.lastSeen));
  }
}
function renderTypingBar() {
  const arr = state.typing[state.current] || [];
  const bar = $('typingBar');
  if (!arr.length) { bar.hidden = true; return; }
  const names = arr.map(id => (state.users[id] || (state.me && state.me.id === id ? state.me : null))?.name || 'кто-то');
  const phrase = names.length === 1
    ? `${names[0]} печатает…`
    : `${names.slice(0, -1).join(', ')} и ${names[names.length - 1]} печатают…`;
  bar.hidden = false;
  bar.innerHTML = `<span class="typing-dots"><i></i><i></i><i></i></span> ${esc(phrase)}`;
}

function renderMessages() {
  if (state.searching) return;   /* идёт поиск — ленту не трогаем (рисует renderSearchResults) */
  const box = $('messages');
  if (!state.msgs.length) {
    box.innerHTML = `<div style="margin:auto;text-align:center;color:var(--muted);max-width:320px">
      <div style="font-size:42px">👋</div><p>Пока сообщений нет. Напиши первым!</p></div>`;
    renderQuick();   /* 💡 и в пустом чате пересчитываем подсказки — иначе остались бы от прошлого */
    return;
  }
  let html = '', prev = null, prevDay = '';
  for (let i = 0; i < state.msgs.length; i++) {
    const m = state.msgs[i];
    const next = state.msgs[i + 1];
    const day = fmtDay(m.createdAt);
    if (day !== prevDay) { html += `<div class="day-sep">${day}</div>`; prev = null; prevDay = day; }
    const gap = !prev || prev.userId !== m.userId || (m.createdAt - prev.createdAt > 5 * 60000);
    const last = !next || next.userId !== m.userId || (next.createdAt - m.createdAt > 5 * 60000) || fmtDay(next.createdAt) !== day;
    html += msgHTML(m, gap, last, i === state.msgs.length - 1);
    prev = m;
  }
  box.innerHTML = html;
  if (state.keepFromBottom != null) box.scrollTop = box.scrollHeight - state.keepFromBottom;   /* догружали старое — держим место чтения */
  else scrollBottom(true);
  renderQuick();   /* 💡 подсказки ответов — после каждой перерисовки чата */
}
function msgHTML(m, gap, last, chatLast) {
  const mine = m.userId === state.me.id;
  const c = state.chatById[m.chatId];
  const showAuthor = c && c.type === 'group' && !mine && gap;
  let reply = m.replyTo ? state.msgs.find(x => x.id === m.replyTo) : null;
  if (!reply && m.replyView) reply = m.replyView;   /* цитируемое вне загруженной страницы — снапшот с сервера */
  let inner = '';
  if (m.deleted) inner += `<div class="msg-text">🗑 Сообщение удалено</div>`;
  else {
    if (reply) inner += `<div class="reply-quote" data-goto="${reply.id}"><b>${esc(reply.authorName)}</b>${esc((reply.text || ({ image: 'Фото', video: 'Видео', voice: 'Голосовое', videonote: 'Кружок', file: 'Файл', call: '📞 Звонок' }[reply.type] || '')).slice(0, 80))}</div>`;
    if (m.sticker) inner += `<div class="msg-sticker">${esc(m.sticker)}</div>`;
    else if (m.type === 'image') inner += `<div class="msg-media" data-view="${esc(m.url)}"><img src="${esc(m.url)}" alt=""></div>`;
    else if (m.type === 'video') inner += `<div class="msg-media" data-viewvideo="${esc(m.url)}"><video src="${esc(m.url)}" controls preload="metadata"></video></div>`;
    else if (m.type === 'videonote') inner += `<div class="videonote" data-viewvideo="${esc(m.url)}"><video src="${esc(m.url)}" muted playsinline preload="metadata"></video><div class="note-play">▶</div></div>`;
    else if (m.type === 'voice') inner += voiceHTML(m);
    else if (m.type === 'file') inner += `<a class="file-chip" href="${esc(m.url)}" download="${esc(m.fileName || 'file')}"><span class="file-ico">📄</span><span><span class="file-name">${esc(m.fileName || 'Файл')}</span><br><span class="file-size">${fmtSize(m.fileSize)}</span></span></a>`;
    else if (m.type === 'call') inner += `<div class="msg-call">📞 ${esc(m.text || 'Звонок')}</div>`;
    else if (m.type === 'fun') inner += `<div class="msg-fun">${funLabel(m.text)}</div>`;
    if (m.text && m.type !== 'fun' && !m.sticker) inner += `<div class="msg-text">${linkify(m.text)}</div>`;
  }
  const reactions = Object.entries(m.reactions || {}).map(([e, arr]) =>
    `<button class="reaction" data-react="${esc(e)}">${esc(e)} ${arr.length}</button>`).join('');
  return `<div class="msg ${mine ? 'out' : 'in'} ${gap ? 'gap' : ''} ${last ? 'last' : ''} ${m.deleted ? 'deleted' : ''}" data-id="${m.id}" data-ts="${m.createdAt}">
    ${!mine ? (gap ? `<span data-profile="${esc(m.userId)}" class="ava-tap">${avatarEl(m.authorAvatar, m.authorName, 'avatar sm')}</span>` : '<span style="width:30px;flex:none"></span>') : ''}
    <div class="bubble${m.sticker ? ' is-sticker' : ''}${m.effect ? ' has-fx' : ''}">
      <div class="msg-tools">
        <button data-act="reply" title="Ответить">↩</button>
        ${!m.deleted && m.type !== 'call' ? '<button data-act="fwd" title="Переслать">↪️</button>' : ''}
        <button data-act="react" title="Реакция">😀</button>
        ${!m.deleted ? `<button data-act="comments" title="Комментарии">💬${m.commentsCount ? ' ' + m.commentsCount : ''}</button>` : ''}
        ${!m.deleted && state.chatById[state.current] && state.chatById[state.current].type !== 'saved' ? '<button data-act="fav" title="В избранное">🔖</button>' : ''}
        ${mine && !m.deleted && (m.type === 'text') ? '<button data-act="edit" title="Изменить">✏️</button>' : ''}
        ${(mine || chatMod(state.chatById[state.current])) && !m.deleted ? '<button data-act="del" title="Удалить">🗑</button>' : ''}
      </div>
      ${m.src ? `<div class="msg-src">↗ ${esc([m.src.name, m.src.chat].filter(Boolean).join(' — '))}</div>` : ''}
      ${showAuthor ? `<div class="msg-author" style="color:${tgColor(m.userId)}" data-profile="${esc(m.userId)}">${esc(m.authorName)} ${m.authorPremium ? '<span class="plus-star">★</span>' : ''}</div>` : ''}
      ${inner}
      ${reactions ? `<div class="reactions">${reactions}</div>` : ''}
      <div class="msg-meta">${m.effect ? `<span class="fx-mark" title="Супер-сообщение">${fxEmoji(m.effect)}</span>` : ''}${m.edited ? '<span class="edited">изменено</span>' : ''}<span>${fmtTime(m.createdAt)}</span>
      ${m.commentsCount ? `<button class="cm-badge" data-act="comments" title="Открыть комментарии">💬 ${m.commentsCount}</button>` : ''}
      ${mine ? `<span class="ticks">${m.pending ? '⏳' : (m.readBy && m.readBy.length ? '✓✓' : '✓')}</span>` : ''}</div>
      ${chatLast && mine && !m.pending && m.readBy && m.readBy.length
        ? (c && c.type === 'dm'
            ? '<div class="read-caption">Прочитано</div>'
            : `<div class="read-caption">Увидели ${m.readBy.length}</div>`) : ''}
    </div>
  </div>`;
}
function linkify(t) {
  return esc(t).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener" style="color:inherit;text-decoration:underline">$1</a>');
}
function voiceHTML(m) {
  let bars = '';
  const seed = Number(String(m.id).replace(/\D/g, '').slice(-4)) || 7;
  for (let i = 0; i < 34; i++) bars += `<i style="height:${20 + ((seed * (i + 3) * 17) % 70)}%"></i>`;
  return `<div class="msg-media voice" data-voice="${esc(m.url)}" data-dur="${m.duration || 1}">
    <button class="play-btn">▶</button><span class="wave">${bars}</span><span class="voice-time">${fmtDur(m.duration || 0)}</span>
    <audio src="${esc(m.url)}" preload="none" hidden></audio></div>`;
}
function appendMsg(m, scroll) {
  if (state.msgs.find(x => x.id === m.id)) return replaceMsg(m);
  if (m.type === 'fun') funBurst(funEmoji(m.text));   /* 🎉 сюрприз прилетел */
  if (m.effect && !m.pending) playEffect(m.effect);   /* 🎉 супер-сообщение пришло */
  const prev = state.msgs[state.msgs.length - 1];
  state.msgs.push(m);
  const box = $('messages');
  if (box.querySelector('.msg')) {
    const gap = !prev || prev.userId !== m.userId || (m.createdAt - prev.createdAt > 5 * 60000);
    const day = fmtDay(m.createdAt);
    const lastDay = box.querySelector('.day-sep:last-of-type');
    if (!lastDay || lastDay.textContent !== day) box.insertAdjacentHTML('beforeend', `<div class="day-sep">${day}</div>`);
    box.querySelectorAll('.msg.last').forEach(el => el.classList.remove('last'));
    box.insertAdjacentHTML('beforeend', msgHTML(m, gap, true));
  } else renderMessages();
  renderQuick();
  if (scroll) scrollBottom();
}
function replaceMsg(m) {
  const i = state.msgs.findIndex(x => x.id === m.id);
  if (i < 0) return;
  const old = state.msgs[i];
  state.msgs[i] = m;
  const el = document.querySelector(`.msg[data-id="${m.id}"]`);
  if (!el) return;
  const prevEl = el.previousElementSibling;
  const gap = !prevEl || !prevEl.classList.contains('msg') ||
    prevEl.querySelector('.msg-author') !== null || (m.createdAt - Number(prevEl.dataset.ts || 0) > 5 * 60000);
  el.outerHTML = msgHTML(m, el.classList.contains('gap'), el.classList.contains('last'));
  /* 💥 чужая новая реакция — гигантский залп в точке сообщения; своя — «прыжок» чипа */
  try {
    const or = (old && old.reactions) || {}, nr = m.reactions || {};
    const fresh = Object.keys(nr).filter(k => {
      const was = (or[k] || []).length, now = (nr[k] || []).length;
      return now > was;
    });
    if (fresh.length) {
      const mineNew = fresh.filter(k => (nr[k] || []).indexOf(state.me.id) >= 0);
      const foreign = fresh.filter(k => mineNew.indexOf(k) < 0);
      const nel = document.querySelector(`.msg[data-id="${m.id}"]`);
      if (nel) mineNew.forEach(k => { const c = nel.querySelector(`.reaction[data-react="${k}"]`); if (c) c.classList.add('pop'); });
      if (foreign.length && !state.msgs[i].pending) giantReact(m.id, foreign[0]);
    }
  } catch (e) {}
}
function scrollBottom(force) {
  const box = $('messages');
  if (force || box.scrollHeight - box.scrollTop - box.clientHeight < 160) box.scrollTop = box.scrollHeight;
}

/* 📜 история: дотянулись до верха — грузим предыдущую страницу;
   далеко от низа — показываем кнопку «к последнему сообщению» */
$('messages').addEventListener('scroll', () => {
  const box = $('messages');
  const far = box.scrollHeight - box.scrollTop - box.clientHeight > 300;
  const sb = $('scrollBottomBtn'); if (sb) sb.hidden = !far;
  if (state.loadOlder || !state.hasMore || !state.current || !state.msgs.length) return;
  if (box.scrollTop > 60) return;                    /* ещё не дотянулись к верхней границе */
  const first = state.msgs.find(x => typeof x.id === 'number');
  if (!first) return;                                 /* только локальные (pending) — догружать не по чему */
  state.loadOlder = true;
  loadMessages(state.current, 60, first.id).catch(() => {}).finally(() => { state.loadOlder = false; });
});
$('scrollBottomBtn').addEventListener('click', () => scrollBottom(true));

/* 🔍 поиск в чате: кнопка 🔍 в шапке → строка поиска → совпадения */
function resetChatSearchUI() {
  state.searching = false; state.searchResults = [];
  const bar = $('chatSearchBar'); if (bar) bar.hidden = true;
  const inp = $('chatSearchInput'); if (inp) inp.value = '';
  const cnt = $('chatSearchCount'); if (cnt) cnt.textContent = '';
}
function openChatSearch() {
  state.searching = true;
  $('chatSearchBar').hidden = false;
  try { $('chatSearchInput').focus(); } catch (e) {}
}
function closeChatSearch() {
  resetChatSearchUI();
  renderMessages();   /* вернуть обычную ленту */
}
function renderSearchResults() {
  const box = $('messages');
  if (!state.searchResults.length) {
    box.innerHTML = '<div style="margin:auto;text-align:center;color:var(--muted);max-width:320px"><div style="font-size:42px">🔍</div><p>Ничего не найдено</p></div>';
    return;
  }
  let html = '';
  for (const m of state.searchResults) html += msgHTML(m, true, true, false);
  box.innerHTML = html;
}
let _csT = 0, _csSeq = 0;
async function runChatSearch(q) {
  const chatId = state.current;
  if (!chatId || !state.searching) return;
  if (!q) { state.searchResults = []; $('chatSearchCount').textContent = ''; renderSearchResults(); return; }
  const seq = ++_csSeq;
  try {
    const d = await api('GET', `/api/chats/${chatId}/messages?q=${encodeURIComponent(q)}&limit=60`);
    if (seq !== _csSeq || state.current !== chatId || !state.searching) return;   /* ⏩ устарело */
    state.searchResults = d.messages || [];
    $('chatSearchCount').textContent = state.searchResults.length ? String(state.searchResults.length) : '';
    renderSearchResults();
  } catch (e) { /* поиск не критичен — молчим */ }
}
$('btnChatSearch').onclick = openChatSearch;
$('chatSearchClose').onclick = closeChatSearch;
$('chatSearchInput').addEventListener('input', () => {
  clearTimeout(_csT);
  _csT = setTimeout(() => runChatSearch($('chatSearchInput').value.trim()), 280);
});
$('chatSearchInput').addEventListener('keydown', e => { if (e.key === 'Escape') closeChatSearch(); });

/* -------------------------------------------------------------- отправка */
/* ------------------------------------------- 📨 надёжная отправка (очередь offline) */
function outboxLoad() { try { return JSON.parse(localStorage.getItem('tf_outbox') || '[]'); } catch (e) { return []; } }
function outboxSave(list) { try { localStorage.setItem('tf_outbox', JSON.stringify(list.slice(-60))); } catch (e) {} }
function localMsg(chatId, payload) {
  return {
    id: 'local' + Date.now() + Math.random().toString(36).slice(2, 6),
    chatId, userId: state.me.id, type: payload.type || 'text', text: payload.text || '',
    url: payload.url || null, fileName: payload.fileName || null, fileSize: payload.fileSize || 0,
    duration: payload.duration || 0, replyTo: payload.replyTo || null,
    createdAt: Date.now(), edited: false, deleted: false, reactions: {},
    effect: payload.effect || null, sticker: payload.sticker || null,
    authorName: state.me.name, authorAvatar: state.me.avatar, authorPremium: !!state.me.premium,
    readBy: [], commentsCount: 0, pending: true,
  };
}
function replaceLocal(localId, realMsg) {
  const i = state.msgs.findIndex(x => x.id === localId);
  if (i < 0) return;
  state.msgs[i] = realMsg;
  if (state.current === realMsg.chatId) renderMessages();
}
function removeLocal(localId) {
  const i = state.msgs.findIndex(x => x.id === localId);
  if (i < 0) return;
  state.msgs.splice(i, 1);
  if (state.current) renderMessages();
}
async function deliverQueued(item) {
  /* localId — метка «это одно сообщение»: повтор после таймаута/очереди не создаст копию */
  const d = await api('POST', `/api/chats/${item.chatId}/messages`, Object.assign({}, item.payload, { localId: item.localId }));
  replaceLocal(item.localId, d.msg);
  const c = state.chatById[item.chatId];
  if (c) { c.last = d.msg; c.unread = 0; renderChatList(); }
  return d.msg;
}
async function outboxFlush() {
  if (!state.token || outboxFlush.busy) return;   /* не даём двум запускам отправить одно и то же дважды */
  outboxFlush.busy = true;
  try {
    const list = outboxLoad();
    if (!list.length) return;
    const rest = []; let sent = 0;
    for (const item of list) {
      if (Date.now() - (item.createdAt || 0) > 24 * 3600e3) continue;   /* старше суток — стёрли */
      try { await deliverQueued(item); sent++; } catch (e) { rest.push(item); }
    }
    outboxSave(rest);
    if (sent && !rest.length) toast('📨 Отправил всё, что накопилось без связи');
  } finally { outboxFlush.busy = false; }
}
function isNetErr(e) {
  return tfOffline || /ловлю связь|Failed to fetch|NetworkError|Load failed|timed?\s*out/i.test(String((e && e.message) || ''));
}
/* ✏️ черновики: незаконченный текст переживает обрыв связи и перезагрузку */
function draftKey(chatId) { return 'tf_draft_' + chatId; }
function saveDraft() {
  if (!state.current) return;
  try {
    const v = $('input').value;
    if (v) localStorage.setItem(draftKey(state.current), v);
    else localStorage.removeItem(draftKey(state.current));
  } catch (e) {}
}
function loadDraft(chatId) {
  try { return localStorage.getItem(draftKey(chatId)) || ''; } catch (e) { return ''; }
}
async function sendMessage(payload) {
  if (!state.current) return;
  const chatId = state.current;
  const lm = localMsg(chatId, payload);
  appendMsg(lm, true);                       /* сразу видно своё сообщение с ⏳ */
  try {
    await deliverQueued({ chatId, localId: lm.id, payload });
  } catch (e) {
    if (isNetErr(e)) {
      const list = outboxLoad().filter(x => x.localId !== lm.id);
      list.push({ localId: lm.id, chatId, payload, createdAt: lm.createdAt });
      outboxSave(list);
      toast('🕓 Нет связи — сообщение в очереди, отправлю сразу, как связь вернётся');
    } else {
      removeLocal(lm.id);
      toast(e.message, true);
    }
  }
}
function sendText(effectK) {
  if (effectK && typeof effectK === 'string') pendingEffect = effectK;   /* выбор эффекта из панели */
  const text = $('input').value.trim();
  if (!text) {
    if (pendingEffect) { updateSendGlow(); toast('✨ Эффект «' + (SUPER_EFFECTS.find(x => x[0] === pendingEffect) || [, '', ''])[2] + '» применится к следующему сообщению'); }
    return;
  }
  /* секретная команда 🎬 клипов */
  if (/^\/(clip|clips|клип|клипы)$/i.test(text)) {
    $('input').value = ''; autoGrow();
    if (clipsUnlocked()) openClips(); else toast('🔒 Неизвестная команда', true);
    return;
  }
  /* 👑 пасхалка: кто автор? /автор  /author  /создатель  /creator */
  if (/^\/(автор|author|создатель|creator|яновер)$/i.test(text)) {
    $('input').value = ''; autoGrow();
    confettiBurst();
    toast('👑 Автор TeleFamily — Алексей Яновер! Создано с любовью ❤️');
    return;
  }
  /* 🎉 пасхалки-команды: праздничный дождь у всех в чате
   * /pizza 🍕  /dance 💃  /gift 🎁  (русские версии тоже работают) */
  const funKind = (function (t) {
    const m = t.match(/^\/(pizza|пицца|пиццы|dance|танец|танцы|подарок|подарки|gift)$/i);
    if (!m) return null;
    const k = m[1].toLowerCase();
    if (k.indexOf('pizza') === 0 || k.indexOf('пицц') === 0) return 'pizza';
    if (k.indexOf('dance') === 0 || k.indexOf('танц') === 0) return 'dance';
    return 'gift';
  })(text);
  if (funKind) {
    $('input').value = ''; autoGrow();
    sendMessage({ type: 'fun', text: funKind });
    return;
  }
  const payload = { type: 'text', text };
  if (state.replyTo) payload.replyTo = state.replyTo;
  if (pendingEffect) { payload.effect = pendingEffect; pendingEffect = null; updateSendGlow(); playEffect(payload.effect); }
  $('input').value = ''; autoGrow(); cancelReply(); saveDraft();
  wsSend({ t: 'typing', chatId: state.current, on: false });
  sendMessage(payload);
}
async function sendFileAs(file, type, duration) {
  if (!file) return;
  const limit = (PLAN_SIZE[(state.me || {}).plan] || 25) * 1024 * 1024;
  if (file.size > limit) return toast(`Файл ${fmtSize(file.size)} больше лимита ${(limit / 1048576).toFixed(0)} МБ`, true);
  toast('Загрузка файла…');
  try {
    const up = await upload(file);
    const payload = { type, url: up.url, fileName: file.name, fileSize: up.size };
    if (duration) payload.duration = duration;
    if (state.replyTo) payload.replyTo = state.replyTo;
    cancelReply();
    await sendMessage(payload);
  } catch (e) { toast(e.message, true); }
}

function autoGrow() {
  const el = $('input');
  el.style.height = 'auto';
  el.style.height = Math.min(132, el.scrollHeight) + 'px';
}
$('input').addEventListener('input', () => {
  autoGrow();
  saveDraft();   /* черновик не пропадёт при обрыве или закрытии */
  renderQuick(); renderMood();   /* 💡 помощник живёт вместе с текстом */
  /* «печатает…» — не чаще раза в 2.5с (сервер шлёт рассылку всем участникам) */
  const t = Date.now();
  if (!state.typingSent || t - state.typingSent > 2500) {
    state.typingSent = t;
    wsSend({ t: 'typing', chatId: state.current, on: true });
  }
});
$('input').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(pointer:fine)').matches) { e.preventDefault(); sendText(); }
});
/* ✨ супер-сообщения: долгое нажатие на ➤ (0.4с) открывает панель эффектов;
   обычный клик — обычная отправка (защитный слушатель ставим ПЕРЕД отправкой) */
let pendingEffect = null, superHoldT = null, superArmed = false;
$('btnSend').addEventListener('pointerdown', () => {
  clearTimeout(superHoldT);
  superHoldT = setTimeout(() => {
    superArmed = true;
    buildSuperBar();
    $('superBar').hidden = false;
    $('stickerBar').hidden = true;
    try { if (navigator.vibrate) navigator.vibrate(15); } catch (e) {}
  }, 420);
});
['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => $('btnSend').addEventListener(ev, () => clearTimeout(superHoldT)));
$('btnSend').addEventListener('click', ev => {          /* «зажат» — гасим обычную отправку ДО основного слушателя */
  if (superArmed) { superArmed = false; ev.stopImmediatePropagation(); ev.preventDefault(); }
}, true);
$('btnSend').addEventListener('click', () => sendText());
/* панели закрываются тапом мимо */
document.addEventListener('click', ev => {
  if (!ev.target.closest('#superBar') && !ev.target.closest('#btnSend')) { const b = $('superBar'); if (b && !b.hidden) b.hidden = true; }
  if (!ev.target.closest('#stickerBar') && !ev.target.closest('#btnSticker')) { const b = $('stickerBar'); if (b && !b.hidden) b.hidden = true; }
});

$('btnAttach').addEventListener('click', () => {
  const box = openModal(`<h3>Прикрепить</h3>
    <div class="list-scroll">
      <div class="search-result" data-a="image">🖼 <div><div class="sr-name">Картинку</div><div class="sr-nick">JPG, PNG, GIF, WebP</div></div></div>
      <div class="search-result" data-a="video">🎞 <div><div class="sr-name">Видео</div><div class="sr-nick">MP4, WebM</div></div></div>
      <div class="search-result" data-a="file">📎 <div><div class="sr-name">Любой файл</div><div class="sr-nick">до 100 МБ (до 5 ГБ на платных тарифах)</div></div></div>
    </div>`);
  box.onclick = e => {
    const r = e.target.closest('.search-result'); if (!r) return;
    closeModal();
    if (r.dataset.a === 'image') $('fileImage').click();
    if (r.dataset.a === 'video') $('fileVideo').click();
    if (r.dataset.a === 'file') $('fileAny').click();
  };
});
$('fileImage').onchange = e => { sendFileAs(e.target.files[0], 'image'); e.target.value = ''; };
$('fileVideo').onchange = e => { sendFileAs(e.target.files[0], 'video'); e.target.value = ''; };
$('fileAny').onchange = e => { sendFileAs(e.target.files[0], 'file'); e.target.value = ''; };

/* -------------------------------------------------------------- эмодзи */
const EMOJI = '😀 😂 🥰 😍 😎 🤔 😴 😭 😡 👍 👎 🙏 👏 💪 🔥 ✨ 🎉 ❤️ 🧡 💛 💚 💙 💜 ⭐ 🌙 ☀️ 🌈 ⚡ 🍕 🎮 ⚽ 🎵 🤖 👻 💀 🐱 🐶 🦊 🐻 🚀 🛸 💻 📱 ☕ 🍀 🌊 🏔️'.split(' ');
let emojiPanel = null;
let _emojiOutside = null;
function closeEmojiPanel() {
  if (emojiPanel) { emojiPanel.remove(); emojiPanel = null; }
  if (_emojiOutside) { document.removeEventListener('click', _emojiOutside); _emojiOutside = null; }
}
$('btnEmoji').addEventListener('click', () => {
  if (emojiPanel) { closeEmojiPanel(); return; }
  emojiPanel = document.createElement('div');
  emojiPanel.className = 'emoji-panel';
  emojiPanel.innerHTML = EMOJI.map(e => `<button type="button">${e}</button>`).join('');
  emojiPanel.addEventListener('click', ev => {
    const b = ev.target.closest('button'); if (!b) return;
    const el = $('input');
    el.value += b.textContent; el.focus(); autoGrow();
  });
  $('chatView').appendChild(emojiPanel);
  setTimeout(() => {
    _emojiOutside = ev => {
      if (emojiPanel && !emojiPanel.contains(ev.target) && ev.target !== $('btnEmoji')) closeEmojiPanel();
    };
    document.addEventListener('click', _emojiOutside);
  }, 0);
});

/* -------------------------------------------------------------- действия с сообщениями */
$('messages').addEventListener('click', async e => {
  /* 🔍 режим поиска: клик по результату — закрыть поиск и прыгнуть к сообщению в ленте */
  if (state.searching) {
    const el = e.target.closest('.msg');
    const gid = el && el.dataset.id;
    if (gid && !e.target.closest('[data-goto]') && !e.target.closest('button') && !e.target.closest('a')) {
      closeChatSearch();
      if (/^-?\d+$/.test(String(gid))) {
        const jumpChat = state.current;
        api('GET', `/api/chats/${jumpChat}/messages?before=${+gid + 1}&limit=60`).then(d => {
          if (!d.messages || !d.messages.length || state.current !== jumpChat || state.searching) return;
          const ids = new Set(d.messages.map(x => x.id));
          state.msgs = d.messages.concat(state.msgs.filter(x => !ids.has(x.id)));
          state.hasMore = true;
          renderMessages();
          const t = document.querySelector(`.msg[data-id="${gid}"]`);
          if (t) { t.scrollIntoView({ block: 'center' }); t.style.outline = '2px solid var(--accent2)'; setTimeout(() => t.style.outline = '', 1500); }
        }).catch(() => {});
      }
      return;
    }
  }
  const msgEl = e.target.closest('.msg');
  const goto = e.target.closest('[data-goto]');
  if (goto) {
    const gid = goto.dataset.goto;
    const target = document.querySelector(`.msg[data-id="${gid}"]`);
    if (target) { target.scrollIntoView({ block: 'center' }); target.style.outline = '2px solid var(--accent2)'; setTimeout(() => target.style.outline = '', 1200); return; }
    /* цитируемое не в загруженной истории — достаём страницу вокруг него и прыгаем */
    if (state.current && /^-?\d+$/.test(String(gid))) {
      const jumpChat = state.current;
      api('GET', `/api/chats/${jumpChat}/messages?before=${+gid + 1}&limit=60`).then(d => {
        if (!d.messages || !d.messages.length || state.current !== jumpChat) return;
        const ids = new Set(d.messages.map(x => x.id));
        state.msgs = d.messages.concat(state.msgs.filter(x => !ids.has(x.id)));
        renderMessages();
        const t2 = document.querySelector(`.msg[data-id="${gid}"]`);
        if (t2) { t2.scrollIntoView({ block: 'center' }); t2.style.outline = '2px solid var(--accent2)'; setTimeout(() => t2.style.outline = '', 1200); }
      }).catch(() => {});
    }
    return;
  }
  const voice = e.target.closest('[data-voice]');
  if (voice && e.target.closest('.play-btn')) return toggleVoice(voice);
  const view = e.target.closest('[data-view]');
  if (view) return showViewer(`<img src="${view.dataset.view}">`);
  const viewV = e.target.closest('[data-viewvideo]');
  if (viewV && viewV.classList.contains('videonote'))   /* ⭕ кружок: тап по кругу или ▶ — открыть просмотр */
    return showViewer(`<video src="${esc(viewV.dataset.viewvideo)}" controls autoplay playsinline>`);
  if (viewV && !e.target.closest('video')) return;   /* обычное видео: вне плеера — игнор, внутри работают нативные кнопки */
  const react = e.target.closest('[data-react]');
  if (react) return addReaction(msgEl.dataset.id, react.dataset.react);
  const tool = e.target.closest('[data-act]');
  if (tool && msgEl) return msgAction(tool.dataset.act, msgEl.dataset.id);
});

/* ---- 🔔 контекстное меню сообщения: правый клик (ПК) / долгое нажатие (телефон).
   Собираем те же кнопки, что и .msg-tools, но вертикальным попапом — он везде влезает
   (зажатый в границы экрана) и не полагается на :hover, которого нет на тач-экранах. */
let ctxMenuEl = null, ctxMsgEl = null;
function ensureCtxMenu() {
  if (ctxMenuEl) return ctxMenuEl;
  ctxMenuEl = document.createElement('div');
  ctxMenuEl.className = 'ctx-menu';
  ctxMenuEl.hidden = true;
  document.body.appendChild(ctxMenuEl);
  ctxMenuEl.addEventListener('click', e => {
    const item = e.target.closest('[data-ctx]');
    if (!item || !ctxMsgEl) return;
    const act = item.dataset.ctx;
    const btn = ctxMsgEl.querySelector('.msg-tools button[data-act="' + act + '"]');
    hideCtx();
    if (btn) btn.click();   /* вся логика действий уже в .msg-tools — переиспользуем её */
  });
  return ctxMenuEl;
}
function hideCtx() {
  if (ctxMenuEl) ctxMenuEl.hidden = true;
  ctxMsgEl = null;
}
function showCtx(msgEl, x, y) {
  const tools = [].slice.call(msgEl.querySelectorAll('.msg-tools button[data-act]'));
  if (!tools.length) return;
  const menu = ensureCtxMenu();
  ctxMsgEl = msgEl;
  menu.innerHTML = tools.map(b =>
    '<button data-ctx="' + esc(b.dataset.act) + '"><span class="ctx-ico">' + esc(b.textContent.trim()) +
    '</span><span class="ctx-lbl">' + esc(b.title || '') + '</span></button>').join('');
  menu.hidden = false;
  /* позиция у курсора/касания, зажатая в границах экрана — влезет и на телефоне, и на ноутбуке */
  const r = menu.getBoundingClientRect();
  const vw = document.documentElement.clientWidth, vh = window.innerHeight;
  let px = x, py = y;
  if (px + r.width > vw - 8) px = vw - r.width - 8;
  if (py + r.height > vh - 8) py = vh - r.height - 8;
  menu.style.left = Math.max(8, px) + 'px';
  menu.style.top = Math.max(8, py) + 'px';
}
/* правый клик (десктоп) — гасим системное меню браузера */
document.addEventListener('contextmenu', e => {
  const msg = e.target && e.target.closest && e.target.closest('.msg');
  if (!msg) return;
  e.preventDefault();
  showCtx(msg, e.clientX || 0, e.clientY || 0);
});
/* долгое нажатие (телефон): contextmenu там приходит не везде (iOS) — ловим сами */
let ctxTouchRec = null, ctxLongFired = false;
document.addEventListener('touchstart', e => {
  const msg = e.target && e.target.closest && e.target.closest('.msg');
  if (!msg || e.touches.length !== 1) { ctxTouchRec = null; return; }
  const t = e.touches[0];
  ctxLongFired = false;
  const rec = ctxTouchRec = { msg, x: t.clientX, y: t.clientY, moved: false, timer: 0 };
  rec.timer = setTimeout(() => {
    if (ctxTouchRec === rec && !rec.moved) {
      ctxLongFired = true;
      showCtx(msg, rec.x, rec.y);
      if (navigator.vibrate) try { navigator.vibrate(12); } catch (err) {}
    }
  }, 450);
}, { passive: true });
document.addEventListener('touchmove', () => {
  if (ctxTouchRec) { ctxTouchRec.moved = true; clearTimeout(ctxTouchRec.timer); }
}, { passive: true });
document.addEventListener('touchend', e => {
  if (ctxTouchRec) clearTimeout(ctxTouchRec.timer);
  ctxTouchRec = null;
  /* после долгого нажатия глушим синтетический click: он не должен ни закрыть
     только что открытое меню, ни сработать как обычный тап по сообщению */
  if (ctxLongFired) { ctxLongFired = false; e.preventDefault(); }
}, { passive: false });
document.addEventListener('touchcancel', () => {
  if (ctxTouchRec) clearTimeout(ctxTouchRec.timer);
  ctxTouchRec = null; ctxLongFired = false;
}, { passive: true });
/* закрытие: клик мимо меню, Escape, скролл */
document.addEventListener('click', e => {
  if (!ctxMenuEl || ctxMenuEl.hidden) return;
  if (e.target && e.target.closest && e.target.closest('.ctx-menu')) return;
  hideCtx();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') hideCtx(); });
window.addEventListener('scroll', () => { if (ctxMenuEl && !ctxMenuEl.hidden) hideCtx(); }, true);

function toggleVoice(box) {
  const audio = box.querySelector('audio');
  const btn = box.querySelector('.play-btn');
  document.querySelectorAll('.msg-media.voice audio').forEach(a => { if (a !== audio) { a.pause(); const pb = a.closest('.msg-media') && a.closest('.msg-media').querySelector('.play-btn'); if (pb) pb.textContent = '▶'; } });
  if (audio.paused) {
    audio.play().then(() => { btn.textContent = '⏸'; audio.ontimeupdate = () => { box.querySelector('.voice-time').textContent = fmtDur(audio.currentTime); }; })
      .catch(() => toast('Не удалось воспроизвести', true));
    audio.onended = () => { btn.textContent = '▶'; box.querySelector('.voice-time').textContent = fmtDur(audio.duration || 0); };
  } else { audio.pause(); btn.textContent = '▶'; }
}
function showViewer(html) {
  $('viewerBody').innerHTML = html;
  $('mediaViewer').hidden = false;
}
$('viewerClose').onclick = () => { $('mediaViewer').hidden = true; $('viewerBody').innerHTML = ''; };
$('mediaViewer').addEventListener('click', e => { if (e.target === $('mediaViewer')) $('viewerClose').click(); });

/* ⭕ у webm, записанных в браузере, длительность = ∞: без фикса кружок стоит «на заставке»,
   прогресс не идёт и видео не стартует. Подсматриваем длительность перемоткой в конец и возвратом в 0. */
document.addEventListener('loadedmetadata', e => {
  const v = e.target;
  if (!v || v.tagName !== 'VIDEO' || isFinite(v.duration)) return;
  const finish = () => { if (isFinite(v.duration)) { clearTimeout(to); try { v.currentTime = 0; } catch (err) {} } };
  const to = setTimeout(finish, 4000);   /* не вышло — оставляем как есть, главное не зависнуть */
  v.addEventListener('durationchange', finish, { once: true });
  try { v.currentTime = 1e10; } catch (err) { clearTimeout(to); }
}, true);

const REACTIONS = ['❤️', '👍', '🔥', '😂', '😮', '😢'];
async function addReaction(id, emoji) {
  try {
    const d = await api('POST', `/api/messages/${id}/react`, { emoji });
    replaceMsg(d.msg);
    giantReact(id, emoji);   /* 💥 залп гигантских смайликов из точки сообщения */
  } catch (e) { toast(e.message, true); }
}
/* ➡️ пересылка: выбираем чат(ы) */
function forwardModal(id) {
  const m = state.msgs.find(x => x.id === id); if (!m) return;
  const rows = state.chats.map(c => {
    const other = c.type === 'dm' ? c.members.find(u => u.id !== state.me.id) : null;
    const av = c.avatar || (other && other.avatar);
    const icon = c.type === 'saved' ? savedAva() : avatarEl(av, c.title);
    return `<label class="search-result" style="cursor:pointer">
      <input type="checkbox" value="${esc(c.id)}" style="flex:none">
      <div class="avatar-wrap">${icon}</div>
      <div><div class="sr-name">${esc(c.title)}${c.type === 'group' ? ' 👥' : c.type === 'channel' ? ' 📢' : ''}</div></div>
    </label>`;
  }).join('');
  openModal(`<h3>↪️ Переслать сообщение</h3>
    <p class="sub">Выбери чат(ы), куда отправить копию</p>
    <div class="list-scroll">${rows || '<div class="cm-empty">Пока некуда пересылать</div>'}</div>
    <div class="modal-actions"><button class="btn ghost" id="fwdCancel">Отмена</button><button class="btn primary" id="fwdGo">Переслать</button></div>`);
  $('fwdCancel').onclick = closeModal;
  $('fwdGo').onclick = async () => {
    const ids = [...$('modalBox').querySelectorAll('input:checked')].map(x => x.value);
    if (!ids.length) { toast('Выбери хотя бы один чат', true); return; }
    try {
      await api('POST', '/api/forward', { msgId: id, chatIds: ids });
      closeModal();
      const n = ids.length;
      toast(`↪️ Переслано в ${n} ${n === 1 ? 'чат' : n < 5 ? 'чата' : 'чатов'}`);
    } catch (e) { toast(e.message, true); }
  };
}
async function msgAction(act, id) {
  const m = state.msgs.find(x => x.id === id); if (!m) return;
  if (act === 'fwd') forwardModal(id);
  if (act === 'reply') {
    state.replyTo = id;
    $('replyName').textContent = m.authorName;
    $('replyText').textContent = m.text || ({ image: 'Фото', video: 'Видео', voice: 'Голосовое', videonote: 'Кружок', file: 'Файл' }[m.type] || '');
    $('replyBar').hidden = false; $('input').focus();
    renderQuick();
  }
  if (act === 'react') {
    const msgEl = document.querySelector(`.msg[data-id="${id}"]`);
    if (msgEl.querySelector('.reactions-inline')) { msgEl.querySelector('.reactions-inline').remove(); return; }
    const row = document.createElement('div');
    row.className = 'reactions reactions-inline';
    row.style.cssText = 'position:absolute;right:0;top:-38px;background:var(--panel);border:1px solid var(--line);padding:4px 6px;border-radius:999px;z-index:9;box-shadow:var(--shadow)';
    row.innerHTML = REACTIONS.map(r => `<button class="reaction" data-react="${r}">${r}</button>`).join('');
    msgEl.appendChild(row);
    setTimeout(() => document.addEventListener('click', function h(ev) {
      if (!row.contains(ev.target)) { row.remove(); document.removeEventListener('click', h); }
    }), 0);
  }
  if (act === 'edit') {
    const box = openModal(`<h3>Изменить сообщение</h3>
      <div class="field"><textarea id="editText" rows="4">${esc(m.text)}</textarea></div>
      <div class="modal-actions"><button class="btn ghost" id="editCancel">Отмена</button><button class="btn primary" id="editSave">Сохранить</button></div>`);
    $('editCancel').onclick = closeModal;
    $('editSave').onclick = async () => {
      try { const d = await api('POST', `/api/messages/${id}/edit`, { text: $('editText').value }); replaceMsg(d.msg); closeModal(); }
      catch (e) { toast(e.message, true); }
    };
  }
  if (act === 'comments') openComments(id);
  if (act === 'fav') {
    try {
      await api('POST', '/api/fav', { msgId: id });
      toast('🔖 Сохранено в избранное');
    } catch (e) { toast(e.message, true); }
  }
  if (act === 'del') {
    const someoneElses = m.userId !== (state.me && state.me.id);
    const box = openModal(`<h3>Удалить сообщение?</h3><p class="sub">${someoneElses ? 'Это чужое сообщение — как владелец, ты удалишь его у всех участников чата.' : 'Оно исчезнет у всех участников чата.'}</p>
      <div class="modal-actions"><button class="btn ghost" id="delNo">Отмена</button><button class="btn danger" id="delYes">Удалить</button></div>`);
    $('delNo').onclick = closeModal;
    $('delYes').onclick = async () => {
      try { await api('DELETE', `/api/messages/${id}`); closeModal(); } catch (e) { toast(e.message, true); }
    };
  }
}
/* -------------------------------------------------------------- комментарии */
let commentsOpenId = null;
function cmQuote(m) {
  return (m.text || ({ image: '📷 Фото', video: '📹 Видео', voice: '🎤 Голосовое', videonote: '⭕ Кружок', file: '📄 Файл', call: '📞 Звонок' }[m.type] || 'Сообщение')).slice(0, 70);
}
async function openComments(id) {
  const m = state.msgs.find(x => x.id === id); if (!m) return;
  commentsOpenId = id;
  openModal(`<h3>💬 Комментарии</h3>
    <div class="cm-quote">${linkify(cmQuote(m))}</div>
    <div class="list-scroll" id="cmList" style="max-height:36vh"><div class="cm-empty">Загрузка…</div></div>
    <div class="field"><textarea id="cmText" rows="2" placeholder="Написать комментарий…"></textarea></div>
    <div class="modal-actions"><button class="btn ghost" id="cmClose">Закрыть</button><button class="btn primary" id="cmSend">Отправить</button></div>`);
  $('cmClose').onclick = () => { commentsOpenId = null; closeModal(); };
  $('cmSend').onclick = sendComment;
  $('cmText').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendComment(); }
  });
  $('cmList').addEventListener('click', e => {
    const btn = e.target.closest('[data-cdel]'); if (!btn) return;
    const cid = btn.dataset.cdel;
    api('DELETE', `/api/messages/${id}/comments/${cid}`)
      .then(() => renderComments(id, (state.comments[id] || []).filter(x => x.id !== cid)))
      .catch(err => toast(err.message, true));
  });
  try {
    const d = await api('GET', `/api/messages/${id}/comments`);
    if (commentsOpenId === id) renderComments(id, d.comments);
  } catch (e) { toast(e.message, true); }
}
async function sendComment() {
  const id = commentsOpenId; if (!id) return;
  const ta = $('cmText'); const text = ta.value.trim();
  if (!text) { ta.focus(); return; }
  ta.disabled = true;
  try {
    const d = await api('POST', `/api/messages/${id}/comments`, { text, localId: 'c' + Date.now() + Math.random().toString(36).slice(2, 6) });
    ta.value = '';
    /* эфир мог принести этот же комментарий раньше ответа — не добавляем копию */
    renderComments(id, [...(state.comments[id] || []).filter(c => c.id !== d.comment.id), d.comment]);
    ta.focus();
  } catch (e) { toast(e.message, true); }
  finally { ta.disabled = false; }
}
function renderComments(id, comments) {
  state.comments = state.comments || {};
  state.comments[id] = comments;
  const list = $('cmList');
  if (!list || commentsOpenId !== id) return;
  list.innerHTML = comments.length ? comments.map(c => `
    <div class="cm-item">
      <div class="cm-body">
        <div class="cm-head"><b>${esc(c.authorName)}</b><span class="cm-time">${fmtTime(c.createdAt)}</span></div>
        <div class="cm-text">${linkify(c.text)}</div>
      </div>
      ${c.userId === (state.me && state.me.id) || (state.me && state.me.owner) ? `<button class="cm-del" data-cdel="${c.id}" title="Удалить комментарий">🗑</button>` : ''}
    </div>`).join('') : '<div class="cm-empty">Пока нет комментариев — напиши первый</div>';
}
function cancelReply() { state.replyTo = null; $('replyBar').hidden = true; renderQuick(); }
$('btnCancelReply').onclick = cancelReply;

/* -------------------------------------------------------------- голос и кружок */
const MAX_VOICE_SEC = 900;   /* голосовое: до 15 минут */
const MAX_CLIP_SEC = 180;    /* кружок (видеосообщение): до 3 минут */
async function startVoice() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mime = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '';
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      stream.getTracks().forEach(t => t.stop());
      const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
      if (state.recording && state.recording.canceled) { stopRecUI(); return; }
      const dur = Math.max(1, Math.round((Date.now() - state.recording.start) / 1000));
      sendFileAs(new File([blob], 'voice.webm', { type: blob.type }), 'voice', dur);
      stopRecUI();
    };
    rec.start();
    state.recording = { rec, start: Date.now(), kind: 'voice' };
    showRecBar('🎤 запись голосового…');
    tickRec();
  } catch (e) { toast('Нет доступа к микрофону', true); }
}
function showRecBar(hint) {
  $('recBar').hidden = false;
  $('composer').hidden = true;
  $('recHint').textContent = hint;
  $('recTime').textContent = '0:00';
}
function stopRecUI() { $('recBar').hidden = true; $('composer').hidden = false; clearInterval(state.recTimer); state.recording = null; }
function tickRec() {
  clearInterval(state.recTimer);
  state.recTimer = setInterval(() => {
    const s = Math.floor((Date.now() - (state.recording ? state.recording.start : Date.now())) / 1000);
    $('recTime').textContent = fmtDur(s);
    if (s >= MAX_VOICE_SEC && state.recording && state.recording.kind === 'voice') finishVoice(true);
  }, 250);
}
function finishVoice(cancel) {
  if (!state.recording) return;
  if (cancel) state.recording.canceled = true;
  try { state.recording.rec.stop(); } catch (e) {}
}
$('btnMic').onclick = () => (state.recording ? finishVoice(true) : startVoice());
$('btnRecCancel').onclick = () => finishVoice(true);
$('btnRecSend').onclick = () => finishVoice(false);

let videoStream = null, videoRec = null, videoStart = 0;
$('btnCam').onclick = async () => {
  if (state.recording) return;
  try {
    videoStream = await navigator.mediaDevices.getUserMedia({ video: { width: 720, height: 720, facingMode: 'user' }, audio: true });
    $('videoPreview').srcObject = videoStream;
    $('videoRec').hidden = false;
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus') ? 'video/webm;codecs=vp8,opus' : 'video/webm';
    videoRec = new MediaRecorder(videoStream, { mimeType: mime });
    const chunks = [];
    videoRec.ondataavailable = e => e.data.size && chunks.push(e.data);
    videoRec.onstop = async () => {
      const dur = Math.round((Date.now() - videoStart) / 1000);
      const cancelled = $('videoRec').dataset.cancel === '1';
      delete $('videoRec').dataset.cancel;
      videoStream.getTracks().forEach(t => t.stop());
      $('videoRec').hidden = true;
      if (!cancelled && chunks.length) {
        const blob = new Blob(chunks, { type: 'video/webm' });
        await sendFileAs(new File([blob], 'note.webm', { type: 'video/webm' }), 'videonote', dur);
      }
      state.recording = null;
    };
    videoRec.start();
    videoStart = Date.now();
    state.recording = { kind: 'video' };
    const t = setInterval(() => {
      const s = Math.round((Date.now() - videoStart) / 1000);
      $('videoRecTime').textContent = '⭕ ' + fmtDur(s);
      if (s >= MAX_CLIP_SEC) { clearInterval(t); try { videoRec.stop(); } catch (e) {} }
      if ($('videoRec').hidden) clearInterval(t);
    }, 300);
    window._videoTimer = t;
  } catch (e) { toast('Нет доступа к камере', true); }
};
$('btnVideoCancel').onclick = () => { $('videoRec').dataset.cancel = '1'; try { videoRec.stop(); } catch (e) {} };
$('btnVideoSend').onclick = () => { clearInterval(window._videoTimer); try { videoRec.stop(); } catch (e) {} };

/* -------------------------------------------------------------- меню */
$('btnMenu').onclick = () => { $('menuDrawer').hidden = false; };
/* установка как приложение (PWA): Edge/Chrome дают «родную» установку,
 * событие ловим — пункт меню ставит приложение одним нажатием */
let tfInstallPrompt = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); tfInstallPrompt = e; });
$('menuDrawer').addEventListener('click', e => {
  if (e.target === $('menuDrawer')) { $('menuDrawer').hidden = true; return; }
  const item = e.target.closest('.drawer-item'); if (!item) return;
  $('menuDrawer').hidden = true;
  const act = item.dataset.act;
  if (act === 'profile') profileModal();
  if (act === 'plus') premiumModal();
  if (act === 'installapp') {
    if (tfInstallPrompt) { tfInstallPrompt.prompt(); tfInstallPrompt = null; }
    else toast('В Edge или Chrome: меню ⋯ → «Приложения» → «Установить TeleFamily». На Android 📱 — «Скачать для Android» на сайте: если телефон пишет «подписи не совпадают», удали старое TeleFamily (долгое нажатие → Удалить), удали старый файл из «Загрузок» и скачай заново. На Windows 🪟 — «Скачать для Windows»: лаунчер сам поставит ярлык на рабочий стол');
  }
  if (act === 'notify') notifySetup();
  if (act === 'group') groupModal();
  if (act === 'channel') channelModal();
  if (act === 'theme') {
    const next = (localStorage.getItem('tg_theme') || 'light') === 'light' ? 'dark' : 'light';
    localStorage.setItem('tg_theme', next); document.body.dataset.theme = next;
    toast(next === 'dark' ? 'Тёмная тема' : 'Светлая тема');
  }
  if (act === 'about') aboutModal();
  if (act === 'help') helpModal();
  if (act === 'server') serverModal();
  if (act === 'clips') openClips();
  if (act === 'admin') openAdmin();
  if (act === 'logout') logout();
});
function aboutModal() {
  openModal(`<h3>О TeleFamily</h3>
    <p class="sub">30 секунд о мессенжере, его авторе и возможностях.</p>
    <video controls playsinline preload="metadata" poster="media/promo30-poster.jpg" style="width:100%;border-radius:12px;background:#000"><source src="media/promo30.mp4" type="video/mp4"></video>
    <p class="sub" style="margin-top:10px">Автор и разработчик — Алексей Яновер. Свой сервер: чаты, звонки, кружки, файлы до 5 ГБ. Android, Mac, Windows и веб.</p>`);
}
/* --------------------------- обязательный ролик при первом визите:
 * не посмотрел до конца — кнопки «Продолжить» нет. В номере версии
 * (tf_intro) лежит версия ролика: сменишь цифру — все увидят новый заново.
 * ⚠ Ролик показываем ПОСЛЕ авторизации (его раньше выкидывало на экран входа),
 *   звук ОБЯЗАТЕЛЕН — кнопки «включить звук» больше НЕТ: играем со звуком сразу
 *   (заходим после нажатия «Войти» → есть жест), при блоке autoplay — на первом
 *   касании экрана без единой кнопки. */
let introStarted = false;
function maybeIntro() {
  const gate = $('introGate'), v = $('introVideo');
  if (!gate || !v || localStorage.getItem('tf_intro') === '2' || introStarted) return false;
  introStarted = true;
  const finish = () => { localStorage.setItem('tf_intro', '2'); gate.hidden = true; try { v.pause(); } catch (e) {} };
  gate.hidden = false;
  /* звук обязателен: без mute-fallback и без кнопки */
  const startWithSound = () => { v.muted = false; v.volume = 1; v.play().catch(() => {}); };
  v.muted = false; v.volume = 1;
  v.play().catch(() => {
    /* браузер запретил звук без свежего жеста — ждём ПЕРВОГО касания/клавиши,
       включаем звук. Никакой кнопки на экране не появляется. */
    const unlock = () => { startWithSound(); document.removeEventListener('pointerdown', unlock); document.removeEventListener('keydown', unlock); };
    document.addEventListener('pointerdown', unlock, { once: true });
    document.addEventListener('keydown', unlock, { once: true });
  });
  v.addEventListener('ended', () => { $('introNext').hidden = false; });
  v.addEventListener('error', () => { $('introNext').hidden = false; });   /* нет видео — не держим человека */
  $('introNext').onclick = finish;
  return true;
}
function serverModal() {
  const box = openModal(`<h3>🌐 Адрес сервера</h3>
    <p class="sub">Приложение TeleFamily общается через сервер. Если адрес изменился — вставь новый (например https://xxx.trycloudflare.com).</p>
    <div class="field"><label>HTTPS-адрес сервера</label><input id="srvUrl" value="${esc(localStorage.getItem('tf_server') || window.__TFSERVER__ || '')}" placeholder="https://....trycloudflare.com"></div>
    <div class="modal-actions"><button class="btn ghost" id="srvCancel">Отмена</button><button class="btn primary" id="srvSave">Сохранить</button></div>`);
  $('srvCancel').onclick = closeModal;
  $('srvSave').onclick = () => {
    let v = $('srvUrl').value.trim().replace(/\/+$/, '');
    if (v && !/^https?:\/\//.test(v)) v = 'https://' + v;
    localStorage.setItem('tf_server', v);
    closeModal();
    toast('Адрес сохранён, переподключаемся…');
    setTimeout(() => location.reload(), 600);
  };
}
$('btnProfile').onclick = profileModal;

function profileModal() {
  const m = state.me;
  const box = openModal(`<h3>Мой профиль</h3>
    <div class="avatar-edit">
      ${avatarEl(m.avatar, m.name, 'avatar big')}
      <div><button class="btn ghost" id="pickAvatar" style="padding:9px 14px">🖼 Сменить аватар</button>
      <div class="sr-nick" style="margin-top:6px">@${esc(m.username)} ${m.owner ? '· <b style="color:#ffb547">👑 Владелец</b>' : (m.premium ? '· <b style="color:#ffb547">тариф «' + esc(PLAN_LABEL[m.plan] || 'Плюс') + '» ⭐</b>' : '')}</div></div>
    </div>
    <input type="file" id="avatarFile" accept="image/*" hidden>
    <div class="field"><label>Имя</label><input id="pfName" value="${esc(m.name)}"></div>
    <div class="field"><label>О себе</label><textarea id="pfBio" rows="2" placeholder="Пара слов о себе">${esc(m.bio || '')}</textarea></div>
    <div class="field"><label>ID аккаунта</label>
      <div style="display:flex;gap:8px;align-items:center">
        <input id="pfId" value="${esc(m.id)}" readonly onclick="this.select()" style="flex:1;min-width:0">
        <button class="btn ghost" id="pfIdCopy" style="flex:none;padding:9px 12px" title="Скопировать ID">📋</button>
      </div>
      <div class="sr-nick" style="margin-top:6px">Нужен для API, ботов и панели владельца. Нажми 📋 — скопируется</div>
    </div>
    <div class="field"><label>Новый пароль (необязательно)</label><input id="pfPass" type="password" placeholder="оставь пустым, если не меняешь"></div>
    ${m.owner ? `<div class="field" style="border-top:1px solid var(--line);padding-top:12px">
      <label>🔒 Пароль на закрытые чаты ${state.chatLockSet ? '· задан' : ''}</label>
      <input id="pfLock" type="password" placeholder="${state.chatLockSet ? 'Новый пароль (пусто — оставить прежний)' : 'Придумай пароль'}">
      <div class="sr-nick" style="margin-top:6px">Чаты с замком спросят этот пароль при открытии — <b>только у тебя</b>. К тебе в чаты все заходят свободно и пишут без спроса. Замок ставится кнопкой 🔒 в ⓘ чата.</div>
      <div class="modal-actions" style="margin-top:8px">
        <button class="btn ghost" id="pfLockSave" style="flex:1">💾 Сохранить пароль</button>
        <button class="btn danger" id="pfLockClear" style="flex:1" ${state.chatLockSet ? '' : 'hidden'}>Снять пароль</button>
      </div>
    </div>` : ''}
    <div class="modal-actions"><button class="btn ghost" id="pfCancel">Отмена</button><button class="btn primary" id="pfSave">Сохранить</button></div>
    <div class="modal-actions" style="margin-top:8px">
      <button class="btn ghost" id="pfSwitch" style="flex:1">🔄 Поменять аккаунт</button>
      <button class="btn danger" id="pfLogout" style="flex:1">🚪 Выйти из аккаунта</button>
    </div>
    ${m.premium && !m.owner ? '<div style="text-align:center;margin-top:14px"><button class="btn danger" id="pfUnsub" style="padding:8px 16px">Отменить подписку</button></div>' : ''}`);
  $('pickAvatar').onclick = () => $('avatarFile').click();
  $('pfIdCopy').onclick = () => {
    const id = $('pfId').value;
    /* writeText — промис: reject НЕ ловится try/catch, обрабатываем явно */
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(id)
        .then(() => toast('📋 ID скопирован: ' + id))
        .catch(() => { $('pfId').select(); toast('ID выделен — нажми Cmd+C'); });
    } else { $('pfId').select(); toast('ID выделен — нажми Cmd+C'); }
  };
  attachPartyTaps();   /* 🎉 пасхалка: 3 тапа по аватару — вечеринка */
  $('avatarFile').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const url = await downscale(f, 320);
      await api('PATCH', '/api/me', { avatar: url });
      const d = await api('GET', '/api/me'); state.me = d.user; renderMe(); closeModal(); profileModal();
      toast('Аватар обновлён');
    } catch (err) { toast(err.message, true); }
  };
  $('pfCancel').onclick = closeModal;
  if (m.owner) {
    if ($('pfLockSave')) $('pfLockSave').onclick = async () => {
      const v = $('pfLock').value;
      if (v.length < 3) { toast('Пароль от 3 символов', true); return; }
      try {
        await api('POST', '/api/chatlock', { pass: v });
        state.chatLockSet = true;
        closeModal();
        toast('🔒 Пароль на закрытые чаты сохранён');
      } catch (e) { toast(e.message, true); }
    };
    if ($('pfLockClear')) $('pfLockClear').onclick = async () => {
      try {
        await api('DELETE', '/api/chatlock');
        state.chatLockSet = false;
        state.chats.forEach(c => { delete c.lock; });
        renderChatList();
        closeModal();
        toast('🔓 Пароль и все замки сняты');
      } catch (e) { toast(e.message, true); }
    };
  }
  $('pfSwitch').onclick = accountsModal;
  $('pfLogout').onclick = () => {
    openModal(`<h3>Выйти из аккаунта?</h3><p class="sub">Аккаунт @${esc(state.me.username)} перестанет быть запомненным на этом телефоне — войти придётся заново.</p>
      <div class="modal-actions"><button class="btn ghost" id="loNo">Отмена</button><button class="btn danger" id="loYes">Выйти</button></div>`);
    $('loNo').onclick = closeModal;
    $('loYes').onclick = () => { forgetAccount(state.me.username); closeModal(); logout(); };
  };
  $('pfSave').onclick = async () => {
    try {
      const body = { name: $('pfName').value, bio: $('pfBio').value };
      const p = $('pfPass').value; if (p) body.password = p;
      await api('PATCH', '/api/me', body);
      const d = await api('GET', '/api/me'); state.me = d.user; renderMe(); closeModal();
      toast('Профиль сохранён');
    } catch (err) { toast(err.message, true); }
  };
  if ($('pfUnsub')) $('pfUnsub').onclick = async () => {
    try {
      await api('POST', '/api/unsubscribe', {});
      const d = await api('GET', '/api/me'); state.me = d.user; renderMe(); closeModal(); toast('Подписка отключена');
    } catch (e) { toast(e.message, true); }
  };
}
function downscale(file, size) {
  return new Promise((res, rej) => {
    const img = new Image();
    const u = URL.createObjectURL(file);
    img.onload = () => {
      const c = document.createElement('canvas');
      const k = Math.min(1, size / Math.max(img.width, img.height));
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(u);
      res(c.toDataURL('image/jpeg', .85));
    };
    img.onerror = () => { URL.revokeObjectURL(u); rej(new Error('Не удалось прочитать картинку')); };
    img.src = u;
  });
}

async function refreshMe() {
  const d = await api('GET', '/api/me');
  state.me = d.user; renderMe();
  return d;
}

function fmtCardNum(v) {
  return v.replace(/\D/g, '').slice(0, 16).replace(/(.{4})/g, '$1 ').trim();
}
function cardInputHandler(el) {
  el.addEventListener('input', () => {
    const pos = el.value.length === el.selectionStart;
    el.value = fmtCardNum(el.value);
    if (pos) el.setSelectionRange(el.value.length, el.value.length);
  });
}

function premiumModal() {
  api('GET', '/api/plans').then(renderPlans).catch(e => toast(e.message, true));
}

function renderPlans(d) {
  const cur = d.current || { active: false, plan: 'free' };
  let sel = d.owner ? 'pro' : (cur.active && cur.plan !== 'free' ? cur.plan : 'plus');
  let cards = d.cards || [];

  const planCards = d.plans.map(p => `
    <div class="plan ${p.id === sel ? 'active' : ''}" data-plan="${p.id}">
      ${p.id === cur.plan ? '<div class="cur-tag">твой тариф</div>' : ''}
      <div class="plan-name">${esc(p.name)}</div>
      <div class="price">${p.id === 'yanovers' ? '∞' : (p.price ? p.price + ' ₽' : '0 ₽')}</div>
      <div class="per">${p.price ? 'в месяц' : 'навсегда'}</div>
      <div class="plan-feats">${p.feats.map(f => `<div><span class="ok">✓</span> ${esc(f)}</div>`).join('')}</div>
    </div>`).join('');

  const cardsLine = cards.length
    ? cards.map(c => `<span class="chip">${c.brand} ••${c.last4}<a class="chip-del" data-del="${c.id}" title="Удалить карту">✕</a></span>`).join(' ')
    : '<span class="muted">карт пока нет — привяжи первую</span>';

  const box = openModal(`<h3>💳 Тарифы TeleFamily</h3>
    <p class="sub">Подписка платная: привязываешь карту один раз — списание идёт автоматически каждый месяц, пока не отменишь.</p>
    ${d.owner ? '<div class="owner-banner">👑 Карта владельца активна — любые тарифы для тебя бесплатны</div>' : ''}
    <div class="plan-grid five">${planCards}</div>
    <div class="saved-cards"><span class="sc-label">Привязанные карты:</span> ${cardsLine}</div>
    <div class="day-pass"><span class="dp-txt">🚫 <b>День без рекламы</b> — 50 ₽ на 24 часа<span class="muted"><br>для «Бесплатного», «Старта» и «Плюса» — на «Семье» и «Про» рекламы и так нет</span></span>
      <button class="btn ghost" id="plDay"></button></div>
    <div class="modal-actions">
      <button class="btn ghost" id="plOwner">🔑 Карта владельца</button>
      <button class="btn ghost" id="plCancel">Закрыть</button>
      <button class="btn primary" id="plBuy"></button>
    </div>`);

  const upd = () => {
    const price = PLAN_PRICE[sel];
    box.querySelectorAll('.plan').forEach(x => x.classList.toggle('active', x.dataset.plan === sel));
    if (sel === 'yanovers') {
      /* тариф владельца: сам он оформляет его себе бесплатно, остальным — не по карману */
      $('plBuy').textContent = d.owner ? '👑 Оформить «Яноверы» — навсегда, бесплатно' : 'Выдаёт только владелец 👑';
      $('plBuy').disabled = d.owner ? (sel === cur.plan && cur.active) : true;
    } else {
      const curPlan = cur.active ? cur.plan : 'free';
      if (sel === 'free' && !d.owner) {
        /* обычным пользователям покупать бесплатный не нужно — он и так у всех включён */
        $('plBuy').textContent = 'Бесплатный тариф — по умолчанию у всех';
        $('plBuy').disabled = true;
      } else {
        $('plBuy').textContent = d.owner
          ? (sel === 'free' ? '⬇ Переключиться на «Бесплатный» — бесплатно' : `Активировать «${PLAN_LABEL[sel]}» — бесплатно`)
          : (cards.length ? `Оплатить ${price} ₽ картой ••${cards[0].last4}` : `Привязать карту и оплатить ${price} ₽`);
        $('plBuy').disabled = (sel === curPlan);
        if ($('plBuy').disabled) $('plBuy').textContent = `Тариф «${PLAN_LABEL[sel]}» уже подключён`;
      }
    }
  };

  box.querySelectorAll('.plan').forEach(p => p.onclick = () => { sel = p.dataset.plan; upd(); });
  upd();

  /* «День без рекламы» — разовая покупка на 24 часа (50 ₽), без автопродления */
  const updDay = () => {
    const el = $('plDay'); if (!el) return;
    const until = (state.me && state.me.adFreeUntil) || 0;
    if (until > Date.now()) {
      el.textContent = '✓ Без рекламы до ' + new Date(until)
        .toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      el.disabled = true;
    } else {
      el.textContent = 'Купить на день — 50 ₽';
      el.disabled = false;
    }
  };
  updDay();
  if ($('plDay')) $('plDay').onclick = async () => {
    const el = $('plDay');
    if (!cards.length && !d.owner) { cardModal(sel, true); return; }   /* сначала привязать карту */
    el.disabled = true; el.textContent = 'Обработка платежа…';
    try {
      await api('POST', '/api/adfree', cards.length ? { cardId: cards[0].id } : {});
      await refreshMe(); updDay();
      toast('Без рекламы на 24 часа ✓');
      renderChatList(); if (state.current) renderChatSub();
    } catch (e) { toast(e.message, true); updDay(); }
  };

  box.querySelectorAll('.chip-del').forEach(a => a.onclick = async () => {
    try {
      await api('POST', '/api/card/delete', { id: a.dataset.del });
      const nd = await api('GET', '/api/plans');
      renderPlans(nd);
      toast('Карта отвязана');
    } catch (e) { toast(e.message, true); }
  });

  $('plCancel').onclick = closeModal;
  $('plOwner').onclick = ownerModal;
  $('plBuy').onclick = async () => {
    if (d.owner) {
      const b = $('plBuy'); b.disabled = true;
      try {
        const r = await api('POST', '/api/subscribe', { plan: sel });
        await refreshMe(); closeModal();
        toast((r && r.message) || `Тариф «${PLAN_LABEL[sel]}» активирован 👑`);
      } catch (e) { toast(e.message, true); b.disabled = false; }
      return;
    }
    if (cards.length) {
      const b = $('plBuy'); b.disabled = true; b.textContent = 'Обработка платежа…';
      try {
        const r = await api('POST', '/api/subscribe', { plan: sel, cardId: cards[0].id });
        await refreshMe(); closeModal();
        toast(`Тариф «${PLAN_LABEL[sel]}» оплачен — ${r.paidWith} ✓`);
      } catch (e) { toast(e.message, true); b.disabled = false; upd(); }
      return;
    }
    cardModal(sel);
  };
}

function cardModal(planId, dayPass) {
  const price = dayPass ? 50 : PLAN_PRICE[planId];
  const box = openModal(`<h3>💳 Привязка карты</h3>
    <p class="sub">${dayPass
      ? 'Оплата: «День без рекламы» — 50 ₽ на 24 часа. Номер не хранится: остаются только последние 4 цифры (как в банках).'
      : `Оплата тарифа «${PLAN_LABEL[planId]}» — ${price} ₽ в месяц. Номер не хранится: остаются только последние 4 цифры (как в банках).`}</p>
    <div class="field"><label>Номер карты</label><input id="cdNum" inputmode="numeric" placeholder="0000 0000 0000 0000" autocomplete="cc-number"></div>
    <div class="card-row">
      <div class="field"><label>Срок действия</label><input id="cdExp" placeholder="ММ/ГГ" maxlength="5" inputmode="numeric" autocomplete="cc-exp"></div>
      <div class="field"><label>CVC</label><input id="cdCvc" type="password" placeholder="•••" maxlength="3" inputmode="numeric" autocomplete="cc-csc"></div>
      <div class="field"><label>Держатель</label><input id="cdName" placeholder="ALEXEY IVANOV" autocomplete="cc-name"></div>
    </div>
    <div class="muted" style="font-size:12px">Оплата в демо-режиме TeleFamily: настоящие деньги не списываются, карта проверяется по алгоритму Луна.</div>
    <div class="modal-actions">
      <button class="btn ghost" id="cdBack">Назад</button>
      <button class="btn primary" id="cdPay">Привязать и оплатить ${price} ₽</button>
    </div>`);

  cardInputHandler($('cdNum'));
  $('cdExp').addEventListener('input', () => {
    let v = $('cdExp').value.replace(/\D/g, '').slice(0, 4);
    if (v.length >= 3) v = v.slice(0, 2) + '/' + v.slice(2);
    $('cdExp').value = v;
  });
  $('cdCvc').addEventListener('input', () => { $('cdCvc').value = $('cdCvc').value.replace(/\D/g, '').slice(0, 3); });

  $('cdBack').onclick = premiumModal;
  $('cdPay').onclick = async () => {
    const num = $('cdNum').value.replace(/\D/g, '');
    const exp = $('cdExp').value, cvc = $('cdCvc').value, holder = $('cdName').value.trim();
    if (!luhnValid(num)) return toast('Номер карты неверен — проверь цифры', true);
    if (!/^(0[1-9]|1[0-2])\/\d{2}$/.test(exp)) return toast('Срок действия в формате ММ/ГГ', true);
    if (cvc.length < 3) return toast('CVC — 3 цифры', true);
    if (holder.length < 2) return toast('Укажи имя держателя карты', true);
    const b = $('cdPay'); b.disabled = true; b.textContent = 'Проверяем карту в банке…';
    try {
      const c = await api('POST', '/api/card', { number: num, exp, cvc, holder });
      b.textContent = 'Списание средств…';
      if (dayPass) {
        await api('POST', '/api/adfree', { cardId: c.card.id });
        await refreshMe(); closeModal();
        toast('Карта привязана — «День без рекламы» активирован: 24 часа без рекламы ✓');
        renderChatList(); if (state.current) renderChatSub();
      } else {
        const r = await api('POST', '/api/subscribe', { plan: planId, cardId: c.card.id });
        await refreshMe(); closeModal();
        toast(`Тариф «${PLAN_LABEL[planId]}» оплачен — ${r.paidWith} ✓`);
      }
    } catch (e) {
      toast(e.message, true); b.disabled = false; b.textContent = `Привязать и оплатить ${price} ₽`;
    }
  };
  setTimeout(() => $('cdNum').focus(), 80);
}

function ownerModal() {
  const box = openModal(`<h3>🔑 Карта владельца</h3>
    <p class="sub">Спец-карта TeleFamily. Вводишь один раз — навсегда открываются любые тарифы без оплаты и списаний.</p>
    <div class="field"><label>Номер карты владельца</label><input id="owNum" inputmode="numeric" placeholder="0000 0000 0000 0000"></div>
    <div class="modal-actions">
      <button class="btn ghost" id="owCancel">Назад</button>
      <button class="btn primary" id="owOk">Активировать</button>
    </div>`);
  cardInputHandler($('owNum'));
  $('owCancel').onclick = premiumModal;
  $('owOk').onclick = async () => {
    const b = $('owOk'); b.disabled = true; b.textContent = 'Проверка…';
    try {
      await api('POST', '/api/owner', { number: $('owNum').value.replace(/\D/g, '') });
      await refreshMe(); closeModal();
      toast('👑 Владелец подтверждён — любые тарифы доступны бесплатно');
      premiumModal();
    } catch (e) { toast(e.message, true); b.disabled = false; b.textContent = 'Активировать'; }
  };
}

function newChatModal() {
  const box = openModal(`<h3>Новый чат</h3>
    <div class="field"><label>Юзернейм собеседника</label><input id="ncName" placeholder="@username" autocapitalize="none"></div>
    <div class="modal-actions">
      <button class="btn ghost" id="ncJoin">📢 К каналу</button>
      <button class="btn ghost" id="ncCancel">Отмена</button>
      <button class="btn primary" id="ncGo">Начать чат</button>
    </div>`);
  $('ncCancel').onclick = closeModal;
  $('ncJoin').onclick = () => { closeModal(); joinChannelModal(); };
  $('ncGo').onclick = async () => {
    try {
      const d = await api('POST', '/api/chats', { type: 'dm', username: $('ncName').value });
      upsertChat(d.chat); renderChatList(); closeModal(); openChat(d.chat.id);
    } catch (e) { toast(e.message, true); }
  };
}
function groupModal() {
  const box = openModal(`<h3>Новая группа</h3>
    <div class="field"><label>Название</label><input id="grName" placeholder="Например: Друзья"></div>
    <div class="field"><label>Участники (юзернеймы или имена через запятую)</label><input id="grMembers" placeholder="alex, maria, Наталья"></div>
    <div class="modal-actions"><button class="btn ghost" id="grCancel">Отмена</button><button class="btn primary" id="grCreate">Создать</button></div>`);
  $('grCancel').onclick = closeModal;
  $('grCreate').onclick = () => withBusy($('grCreate'), async () => {
    const name = $('grName').value.trim();
    if (!name) { toast('Назови группу', true); throw new Error('skip'); }
    const members = $('grMembers').value.split(',').map(s => s.trim()).filter(Boolean);
    try {
      const d = await api('POST', '/api/chats', { type: 'group', name, members });
      upsertChat(d.chat); renderChatList(); closeModal(); openChat(d.chat.id);
      if (d.missing && d.missing.length) toast('⚠ Не нашли: ' + d.missing.join(', '), true);
      else toast('Группа создана');
    } catch (e) { if (e.message !== 'skip') toast(e.message, true); throw e; }
  }).catch(() => {});
}
function channelModal() {
  openModal(`<h3>Новый канал</h3>
    <div class="field"><label>Название</label><input id="chName" placeholder="Например: Новости семьи"></div>
    <div class="field"><label>Подписчики сразу (юзернеймы через запятую, можно пусто)</label><input id="chMembers" placeholder="alex, Наталья"></div>
    <div class="modal-actions"><button class="btn ghost" id="chCancel">Отмена</button><button class="btn primary" id="chCreate">Создать</button></div>`);
  $('chCancel').onclick = closeModal;
  $('chCreate').onclick = () => withBusy($('chCreate'), async () => {
    const name = $('chName').value.trim();
    if (!name) { toast('Назови канал', true); throw new Error('skip'); }
    const members = $('chMembers').value.split(',').map(s => s.trim()).filter(Boolean);
    try {
      const d = await api('POST', '/api/chats', { type: 'channel', name, members });
      upsertChat(d.chat); renderChatList(); closeModal(); openChat(d.chat.id);
      if (d.missing && d.missing.length) toast('⚠ Не нашли: ' + d.missing.join(', '), true);
      else toast('📢 Канал создан! Расскажи друзьям его название — они подпишутся через «+»');
    } catch (e) { if (e.message !== 'skip') toast(e.message, true); throw e; }
  }).catch(() => {});
}
function joinChannelModal() {
  openModal(`<h3>Подписаться на канал</h3>
    <div class="field"><label>Название канала</label><input id="jcName" placeholder="Например: Новости семьи"></div>
    <div class="modal-actions"><button class="btn ghost" id="jcCancel">Отмена</button><button class="btn primary" id="jcGo">Подписаться</button></div>`);
  $('jcCancel').onclick = closeModal;
  $('jcGo').onclick = () => withBusy($('jcGo'), async () => {
    const name = $('jcName').value.trim();
    if (!name) { toast('Введи название канала', true); throw new Error('skip'); }
    try {
      const d = await api('POST', '/api/channels/join', { name });
      upsertChat(d.chat); renderChatList(); closeModal(); openChat(d.chat.id);
      toast(d.already ? 'Ты уже подписан на этот канал' : '✅ Подписался на канал!');
    } catch (e) { if (e.message !== 'skip') toast(e.message, true); throw e; }
  }).catch(() => {});
}
function helpModal() {
  openModal(`<h3>💡 Как пользоваться TeleFamily</h3>
    <div class="plus-list" style="font-size:14px">
      <div>💬 <b>Общение</b> — пиши сообщения, жми Enter для отправки</div>
      <div>🖼 <b>Картинки и видео</b> — кнопка 📎 слева в поле ввода</div>
      <div>🎤 <b>Голосовое</b> — кнопка микрофона, до 15 минут; отменить можно «Отмена»</div>
      <div>⭕ <b>Видеосообщение-кружок</b> — кнопка с кружком, до 3 минут</div>
      <div>↩️ <b>Ответ</b> — наведи на сообщение и нажми стрелку</div>
      <div>😀 <b>Реакции</b> — наведи на сообщение и нажми смайлик</div>
      <div>💬 <b>Комментарии</b> — кнопка 💬 у сообщения (счётчик виден под текстом)</div>
      <div>🗑 <b>Удаление</b> — свои сообщения может удалить любой, чужие — владелец</div>
      <div>👥 <b>Группа</b> — меню ☰ → Новая группа; людей добавляй в ⓘ чата (➕), там же ✏️ и 🗑</div>
      <div>📢 <b>Канал</b> — меню ☰ → Новый канал: ты владелец, можешь назначить ⭐ админов; подписчики равны и только читают. Подписка: кнопка + → «К каналу»</div>
      <div>📱 <b>Истории</b> — полоса над списком чатов: фото, видео или текст на 24 часа; «Кто увидит» выбираешь при публикации (все / все, кроме / только выбранные), у своих — 👁 кто смотрел</div>
      <div>🔒 <b>Закрытый чат</b> — владелец задаёт пароль в профиле и ставит замок в ⓘ чата; при открытии спросит только у тебя, к тебе все заходят свободно</div>
      <div>💳 <b>Тарифы</b> — меню ☰ → Тарифы и подписка: на «Бесплатном», «Старте» и «Плюсе» есть реклама — её можно снять на день за 50 ₽ там же («День без рекламы»); «Семья» и «Про» — без рекламы и с большими лимитами (до 5 ГБ и 500 человек)</div>
      <div>🤖 <b>Боты</b> — свой бот: найди в поиске @botfactory и напиши «Хочу создать бота»</div>
    </div>
    <div class="modal-actions"><button class="btn primary" id="hOk">Понятно</button></div>`);
  $('hOk').onclick = closeModal;
}
$('btnNewChat').onclick = newChatModal;
$('btnBack').onclick = () => { state.current = null; resetChatSearchUI(); $('app').classList.remove('chat-open'); $('chatView').hidden = true; $('emptyState').hidden = false; renderChatList(); };
$('btnChatInfo').onclick = () => {
  const c = state.chatById[state.current]; if (!c) return;
  const isCh = c.type === 'channel';
  const isGC = c.type === 'group' || isCh;
  const mod = chatMod(c);
  const canDel = isGC && mod;
  const canAdd = isGC && (c.type === 'group' || (isCh && mod));
  const iAmOwner = !!(state.me && (state.me.owner || c.ownerId === state.me.id));
  const role = u => u.id === c.ownerId ? '👑 владелец'
    : (isCh && (c.admins || []).includes(u.id) ? '⭐ админ' : '');
  const sub = isCh ? `📢 Канал · ${c.members.length} подписчиков`
    : c.type === 'group' ? `Группа · ${c.members.length} участник(ов)`
    : `Личный чат · ${c.members.length} участник(ов)`;
  openModal(`<h3>${esc(c.title)}</h3>
    <p class="sub">${sub}</p>
    <div class="list-scroll">${c.members.map(u => {
      const r = role(u);
      const isMe = u.id === (state.me && state.me.id);
      const isAdmin = (c.admins || []).includes(u.id);
      const togglable = isCh && iAmOwner && !isMe && u.id !== c.ownerId;
      return `<div class="search-result">
      <div class="avatar-wrap">${avatarEl(u.avatar, u.name, 'avatar sm')}${u.online ? '<span class="online-dot" style="border-color:var(--panel)"></span>' : ''}</div>
      <div><div class="sr-name">${esc(u.name)} ${u.premium ? '⭐' : ''} ${r ? `<b style="font-size:11px;border:1px solid var(--line);border-radius:6px;padding:0 5px;opacity:.85">${r}</b>` : ''}</div><div class="sr-nick">@${esc(u.username)}${isMe ? ' · это ты' : ''}</div></div>
      ${togglable ? `<button class="btn ghost" data-adm="${esc(u.username)}" data-on="${isAdmin ? '0' : '1'}" style="margin-left:auto;padding:5px 9px;font-size:12px;flex:none">${isAdmin ? 'убрать' : '⭐ админ'}</button>` : ''}
    </div>`; }).join('')}</div>
    ${canAdd ? `<div class="field" style="margin-top:8px"><label>Добавить участника</label><input id="ciAdd" placeholder="@username" autocapitalize="none"></div>
    <button class="btn primary" id="ciAddBtn" style="width:100%">➕ Добавить в ${isCh ? 'канал' : 'группу'}</button>` : ''}
    <button class="btn danger" id="ciHide" style="width:100%;margin-top:10px">🗑 Удалить только для себя</button>
    <div class="modal-actions">
      ${state.me && state.me.owner ? `<button class="btn ghost" id="ciLock" style="flex:1">${c.lock ? '🔓 Снять замок' : '🔒 Закрыть паролем'}</button>` : ''}
      ${canDel ? '<button class="btn ghost" id="ciRen">✏️ Переименовать</button>' : ''}
      ${canDel ? `<button class="btn danger" id="ciDel">🗑 Удалить ${isCh ? 'канал' : 'группу'}</button>` : ''}
      ${isCh && !iAmOwner ? '<button class="btn ghost" id="ciLeave">🚪 Отписаться</button>' : ''}
      <button class="btn primary" id="ciOk">Закрыть</button>
    </div>`);
  $('ciOk').onclick = closeModal;
  if ($('ciLock')) $('ciLock').onclick = async () => {
    try {
      const d = await api('POST', `/api/chats/${c.id}/lock`, { on: !c.lock });
      c.lock = d.lock;
      closeModal();
      toast(d.lock ? '🔒 Чат закрыт паролем — спросит только у тебя' : '🔓 Замок снят');
    } catch (e) { toast(e.message, true); }
  };
  if (canDel) {
    $('ciRen').onclick = () => renameGroupModal(c);
    $('ciDel').onclick = () => confirmDeleteGroup(c);
  }
  if ($('ciLeave')) $('ciLeave').onclick = async () => {
    try { await api('POST', `/api/chats/${c.id}/leave`); closeModal(); toast('🚪 Ты отписался от канала'); }
    catch (e) { toast(e.message, true); }
  };
  if ($('ciHide')) $('ciHide').onclick = async () => {
    try {
      await api('POST', `/api/chats/${c.id}/hide`);
      closeModal();
      removeChat(c.id);
      toast('🗑 Удалено только у тебя — остальные его видят. Новое сообщение вернёт чат');
    } catch (e) { toast(e.message, true); }
  };
  if (canAdd) $('ciAddBtn').onclick = async () => {
    const v = $('ciAdd').value.trim();
    if (!v) { toast('Введи @username', true); return; }
    try {
      const d = await api('POST', `/api/chats/${c.id}/members`, { username: v });
      upsertChat(d.chat); renderChatList(); toast(`➕ @${d.added} добавлен${/(а|я)$/.test(d.added) ? 'а' : ''}`);
      $('btnChatInfo').click(); /* перерисовать список */
    } catch (e) { toast(e.message, true); }
  };
  $('modalBox').querySelectorAll('[data-adm]').forEach(b => {
    b.onclick = async () => {
      try {
        const d = await api('POST', `/api/chats/${c.id}/admin`, { username: b.dataset.adm, on: b.dataset.on === '1' });
        c.admins = d.admins; /* чат живой — тот же объект в state */
        toast(d.on ? '⭐ Теперь админ канала' : '⭐ Админский снят');
        $('btnChatInfo').click();
      } catch (e) { toast(e.message, true); }
    };
  });
};
function renameGroupModal(c) {
  const noun = c.type === 'channel' ? 'канал' : 'группу';
  openModal(`<h3>Переименовать ${noun}</h3>
    <div class="field"><label>Новое название</label><input id="rnName" value="${esc(c.title)}" maxlength="60" placeholder="Название"></div>
    <div class="modal-actions"><button class="btn ghost" id="rnNo">Отмена</button><button class="btn primary" id="rnYes">Сохранить</button></div>`);
  $('rnNo').onclick = closeModal;
  const inp = $('rnName'); if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
  $('rnYes').onclick = () => withBusy($('rnYes'), async () => {
    const name = ($('rnName').value || '').trim();
    if (!name) { toast('Пустое название', true); throw new Error('skip'); }
    try {
      await api('POST', `/api/chats/${c.id}/rename`, { name });
      closeModal();
      toast(noun === 'канал' ? 'Канал переименован' : 'Группа переименована');
    } catch (e) { if (e.message !== 'skip') toast(e.message, true); throw e; }
  }).catch(() => {});
}
function confirmDeleteGroup(c) {
  const noun = c.type === 'channel' ? 'канал' : 'группу';
  openModal(`<h3>Удалить ${noun}?</h3>
    <p class="sub">«${esc(c.title)}» и все её сообщения исчезнут у всех участников. Отменить будет нельзя.</p>
    <div class="modal-actions"><button class="btn ghost" id="dgNo">Отмена</button><button class="btn danger" id="dgYes">Удалить навсегда</button></div>`);
  $('dgNo').onclick = closeModal;
  $('dgYes').onclick = async () => {
    const btn = $('dgYes');
    btn.disabled = true; btn.textContent = 'Удаляю…';
    try {
      await api('DELETE', `/api/chats/${c.id}`);
      removeChat(c.id);
      closeModal();
      toast(noun === 'канал' ? 'Канал удалён' : 'Группа удалена');
    } catch (e) { btn.disabled = false; btn.textContent = 'Удалить навсегда'; toast(e.message, true); }
  };
}

/* ------------------------------------------------🎬 КЛИПЫ (секретный раздел) */
const CLIPS_PIN = '3141';
let clipsMuted = true;
let clipsState = null;               /* { list, i } */
let safeBuf = '', safeFails = 0, safeLockT = 0, brandTaps = 0, brandTapT = 0;

function clipsUnlocked() { try { return localStorage.getItem('tf_clips') === '1'; } catch (e) { return false; } }
function updateClipsMenu() { const el = $('menuItemClips'); if (el) el.hidden = !clipsUnlocked(); }

/* ритуал активации: 5 кликов по логотипу в шапке сайдбара (за 1.5 сек между тапами) */
const brandEl = document.querySelector('.brand');
if (brandEl) brandEl.addEventListener('click', () => {
  const now = Date.now();
  brandTaps = (now - brandTapT > 1500) ? 1 : brandTaps + 1;
  brandTapT = now;
  if (brandTaps >= 5) { brandTaps = 0; openSafe(); }
});

/* 📱 авто-обновление: сервер перезапустился с новой версией — вкладка перезагружается сама.
   Во время звонка или записи голосового не трогаем. */
async function tfUpdateCheck() {
  try {
    const d = await api('GET', '/api/ping');
    if (!d || !d.boot) return;
    let prev = null;
    try { prev = localStorage.getItem('tf_boot'); } catch (e) {}
    if (prev && prev !== String(d.boot) && !state.call && !state.recording) {
      try { localStorage.setItem('tf_boot', String(d.boot)); } catch (e) {}   /* запоминаем сразу — чтобы не зациклиться на перезагрузках */
      toast('📱 Вышла новая версия — обновляю приложение…');
      setTimeout(() => location.reload(), 1600);
      return;
    }
    try { localStorage.setItem('tf_boot', String(d.boot)); } catch (e) {}
  } catch (e) {}
}
setTimeout(tfUpdateCheck, 5000);
setInterval(tfUpdateCheck, 300000);   /* проверка каждые 5 минут */

function openSafe() {
  if (Date.now() < safeLockT) { toast('🔒 Сейф остыл — подожди немного', true); return; }
  safeBuf = '';
  const box = openModal(`<div class="safe">
    <h3>🔐 Сейф TeleFamily</h3>
    <p class="sub">Введи код из четырёх цифр</p>
    <div class="safe-dots" id="safeDots"><i></i><i></i><i></i><i></i></div>
    <div class="safe-pad">${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => `<button type="button" data-n="${n}">${n}</button>`).join('')}
      <button type="button" data-n="C">C</button><button type="button" data-n="0">0</button><button type="button" data-n="B">⌫</button></div>
    <p class="sub" style="text-align:center;margin:12px 0 0">👑 Создано с любовью —<br><b style="color:var(--accent2)">автор TeleFamily: Алексей Яновер</b></p>
    <div class="modal-actions"><button class="btn ghost" id="safeClose">Закрыть</button></div></div>`);
  $('safeClose').onclick = closeModal;
  box.querySelector('.safe').addEventListener('click', e => {
    const b = e.target.closest('[data-n]'); if (!b) return;
    safePress(b.dataset.n);
  });
}
function safeRender() {
  const dots = $('safeDots'); if (!dots) return;
  [...dots.children].forEach((d, i) => d.classList.toggle('on', i < safeBuf.length));
}
function safeShake() {
  const d = $('safeDots'); if (!d) return;
  d.classList.add('shake');
  setTimeout(() => { const x = $('safeDots'); if (x) x.classList.remove('shake'); }, 460);
}
/* короткие звуки клавиатуры и салют при открытии */
function sfx(f, dur, when = 0, vol = 0.07) {
  try {
    const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
    const ctx = sfx._c || (sfx._c = new AC());
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const t0 = ctx.currentTime + when;
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'square';
    o.frequency.setValueAtTime(f, t0);
    g.gain.setValueAtTime(vol, t0);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g); g.connect(ctx.destination);
    o.start(t0); o.stop(t0 + dur + 0.03);
  } catch (e) {}
}
function confettiBurst() {
  const host = document.body;
  for (let i = 0; i < 26; i++) {
    const s = document.createElement('span');
    s.className = 'confetti';
    s.textContent = ['🎉', '🎬', '🎟️', '✨', '🍿', '❤️'][i % 6];
    s.style.left = (6 + Math.random() * 88) + '%';
    s.style.animationDelay = (Math.random() * 0.45) + 's';
    s.style.animationDuration = (0.9 + Math.random() * 0.8) + 's';
    host.appendChild(s);
    setTimeout(() => s.remove(), 2600);
  }
}
function safePress(n) {
  if (n === 'C') safeBuf = '';
  else if (n === 'B') safeBuf = safeBuf.slice(0, -1);
  else if (safeBuf.length < 4) safeBuf += n;
  sfx(n === 'B' ? 360 : n === 'C' ? 300 : 600 + Number(n || 0) * 20, 0.05);
  safeRender();
  if (safeBuf.length < 4) return;
  if (safeBuf === CLIPS_PIN) {
    try { localStorage.setItem('tf_clips', '1'); } catch (e) {}
    updateClipsMenu();
    sfx(784, 0.12, 0); sfx(988, 0.12, 0.13); sfx(1319, 0.24, 0.26);   /* фанфара */
    confettiBurst();
    closeModal();
    toast('🔓 Секретный раздел «Клипы» открыт!');
    setTimeout(openClips, 900);
    return;
  }
  safeFails++;
  if (safeFails >= 5) {
    safeFails = 0; safeLockT = Date.now() + 30000;
    sfx(140, 0.5);
    closeModal();
    toast('🔒 Слишком много попыток — сейф закрыт на 30 секунд', true);
    return;
  }
  safeBuf = ''; safeRender(); safeShake();
  sfx(160, 0.28);
  toast('❌ Не тот код', true);
}

async function openClips() {
  if (!clipsUnlocked()) { toast('🔒 Раздел закрыт', true); return; }
  let list;
  try { list = (await api('GET', '/api/clips')).clips; } catch (e) { toast(e.message, true); return; }
  if (!list || !list.length) { toast('Клипов пока нет 🙈', true); return; }
  clipsState = { list, i: 0 };
  let root = $('clipsRoot');
  if (!root) {
    root = document.createElement('div');
    root.id = 'clipsRoot'; root.className = 'clips-root'; root.hidden = true;
    document.body.appendChild(root);
  }
  root.hidden = false;
  document.addEventListener('keydown', clipsKeys, true);
  renderClip();
}
function closeClips() {
  clipsState = null;
  const root = $('clipsRoot');
  if (root) { root.hidden = true; root.innerHTML = ''; }
  document.removeEventListener('keydown', clipsKeys, true);
}
function clipsKeys(e) {
  if (!clipsState) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeClips(); }
  else if (e.key === 'ArrowDown' || e.key === 'PageDown') { e.preventDefault(); clipGo(1); }
  else if (e.key === 'ArrowUp' || e.key === 'PageUp') { e.preventDefault(); clipGo(-1); }
  else if (e.key === ' ') {
    e.preventDefault();
    const v = $('clipVideo');
    if (v) { if (v.paused) v.play().catch(() => {}); else v.pause(); }
  }
}
function clipGo(d) {
  if (!clipsState) return;
  const n = clipsState.list.length;
  clipsState.i = (clipsState.i + d + n) % n;
  renderClip();
}
function renderClip() {
  const st = clipsState; if (!st) return;
  const c = st.list[st.i];
  const root = $('clipsRoot'); if (!root) return;
  root.innerHTML = `
    <div class="clip-head">
      <span class="clip-brand">🎬 TeleTok</span>
      <span class="clip-count">${st.i + 1} / ${st.list.length}</span>
      <button class="clip-x" id="clipClose" title="Закрыть">✕</button>
    </div>
    <div class="clip-stage" id="clipStage">
      <video id="clipVideo" src="${esc(c.url)}" autoplay loop playsinline muted></video>
      <div class="clip-float" id="clipFloat">❤️</div>
      <div class="clip-info"><b>${esc(c.title)}</b><span>${esc(c.author)} · ${esc(c.src)}</span></div>
      <div class="clip-hint">свайп ↑↓ или стрелки</div>
    </div>
    <div class="clip-rail">
      <button class="clip-like ${c.liked ? 'liked' : ''}" id="clipLike" title="Лайк">${c.liked ? '❤️' : '🤍'}</button>
      <div class="clip-likes" id="clipLikes">${c.likes}</div>
      <button class="clip-mini" id="clipMute" title="Звук">${clipsMuted ? '🔇' : '🔊'}</button>
      <button class="clip-mini" id="clipUp" title="Предыдущий">⬆️</button>
      <button class="clip-mini" id="clipDown" title="Следующий">⬇️</button>
    </div>`;
  const video = $('clipVideo');
  video.muted = clipsMuted;
  video.play().catch(() => {});
  /* автоплей может быть заблокирован — показываем ▶, тап по экрану стартует */
  const stage = $('clipStage');
  const syncPlay = () => stage.classList.toggle('need-play', !!video.paused);
  video.addEventListener('play', syncPlay);
  video.addEventListener('playing', syncPlay);
  video.addEventListener('pause', syncPlay);
  setTimeout(syncPlay, 700);
  stage.addEventListener('click', () => {
    if (video.paused) video.play().catch(() => {}); else video.pause();
  });
  $('clipClose').onclick = closeClips;
  $('clipLike').onclick = () => clipLike(c);
  $('clipMute').onclick = () => {
    clipsMuted = !clipsMuted;
    video.muted = clipsMuted;
    $('clipMute').textContent = clipsMuted ? '🔇' : '🔊';
  };
  $('clipUp').onclick = () => clipGo(-1);
  $('clipDown').onclick = () => clipGo(1);
  /* двойной тап = лайк с анимацией */
  let lastTap = 0;
  stage.addEventListener('touchend', () => {
    const now = Date.now();
    if (now - lastTap < 320) clipLike(c, true);
    lastTap = now;
  }, { passive: true });
  stage.addEventListener('dblclick', () => clipLike(c, true));
  /* свайп вверх/вниз = следующий/предыдущий */
  let sy = null;
  stage.addEventListener('touchstart', e => { sy = e.touches[0].clientY; }, { passive: true });
  stage.addEventListener('touchend', e => {
    if (sy === null) return;
    const dy = e.changedTouches[0].clientY - sy; sy = null;
    if (dy < -45) clipGo(1); else if (dy > 45) clipGo(-1);
  }, { passive: true });
  /* колесо мыши */
  let wheelT = 0;
  stage.addEventListener('wheel', e => {
    const now = Date.now();
    if (Math.abs(e.deltaY) < 8 || now - wheelT < 450) return;
    wheelT = now;
    clipGo(e.deltaY > 0 ? 1 : -1);
  }, { passive: true });
}
async function clipLike(c, withFloat) {
  try {
    const d = await api('POST', '/api/clips/' + encodeURIComponent(c.file));
    c.likes = d.likes; c.liked = d.liked;
    const btn = $('clipLike'), cnt = $('clipLikes');
    if (btn) { btn.textContent = c.liked ? '❤️' : '🤍'; btn.classList.toggle('liked', c.liked); }
    if (cnt) cnt.textContent = c.likes;
    if (c.liked && withFloat) {
      const f = $('clipFloat');
      if (f) { f.classList.remove('pop'); void f.offsetWidth; f.classList.add('pop'); }
    }
  } catch (e) { toast(e.message, true); }
}
updateClipsMenu();

/* -------------------------------------------------------------- прочее */
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { closeModal(); $('viewerClose').click(); cancelReply(); }
});
window.addEventListener('online', () => toast('Соединение восстановлено'));
window.addEventListener('offline', () => toast('Нет интернета — подключаемся…', true));
setInterval(() => { if (state.current) renderChatSub(); }, 30000);
setInterval(() => wsSend({ t: 'ping' }), 25000);

// долгое нажатие для тач-устройств (открыть действия сообщения)
document.addEventListener('touchstart', e => {
  const m = e.target.closest('.msg'); if (!m) return;
  m._lt = setTimeout(() => m.classList.add('show-tools'), 420);
}, { passive: true });
document.addEventListener('touchend', e => {
  const m = e.target.closest('.msg'); if (m) clearTimeout(m._lt);
  setTimeout(() => document.querySelectorAll('.show-tools').forEach(x => { if (!x.matches(':hover')) x.classList.remove('show-tools'); }), 2500);
}, { passive: true });

const extraStyle = document.createElement('style');
extraStyle.textContent = '.msg.show-tools .msg-tools{display:flex} .msg{user-select:text}';
document.head.appendChild(extraStyle);

/* -------------------------------------------------------------- старт */
(async function boot() {
  document.body.dataset.theme = localStorage.getItem('tg_theme') || 'light';
  if (!state.token) {
    /* телефон помнит последний аккаунт — входим автоматически */
    let last = null;
    try { last = localStorage.getItem('tf_last'); } catch (e) {}
    const acc = last ? getAccounts().find(x => x.username === last) : null;
    if (acc && acc.token) { state.token = acc.token; localStorage.setItem('tg_token', acc.token); }
  }
  if (!state.token) { $('auth').hidden = false; return; }
  startApp();
})();

/* ------------------------------------------- 👑 ПАНЕЛЬ ВЛАДЕЛЬЦА */
let adminTab = 'people', adminData = null, adminEl = null;

function closeAdmin() { if (adminEl) { adminEl.remove(); adminEl = null; } }

async function openAdmin() {
  if (!state.me || !state.me.owner) { toast('Только для владельца 👑', true); return; }
  if (adminEl) return;
  const el = adminEl = document.createElement('div');
  el.className = 'admin-root';
  el.innerHTML = `
    <div class="admin-card">
      <div class="admin-head">
        <b class="admin-title">👑 Панель владельца</b>
        <div class="admin-tabs">
          <button data-tab="people" class="on">Люди</button>
          <button data-tab="chats">Переписка</button>
          <button data-tab="feed">Лента</button>
          <button data-tab="tests">Тесты</button>
        </div>
        <button class="admin-x">✕</button>
      </div>
      <div class="admin-body"><div class="admin-load">Загружаю…</div></div>
    </div>`;
  document.body.appendChild(el);
  el.addEventListener('click', async e => {
    if (e.target.closest('.admin-x')) { closeAdmin(); return; }
    const tb = e.target.closest('[data-tab]');
    if (tb) {
      adminTab = tb.dataset.tab;
      el.querySelectorAll('.admin-tabs button').forEach(b => b.classList.toggle('on', b === tb));
      renderAdmin(); return;
    }
    if (e.target.closest('[data-back]')) { adminTab = 'chats';
      el.querySelectorAll('.admin-tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === 'chats'));
      renderAdmin(); return; }
    const row = e.target.closest('[data-chat]');
    if (row) { openAdminChat(row.dataset.chat, row.dataset.title); return; }
    const g = e.target.closest('[data-grant]');
    if (g) { grantModal(g.dataset.grant, g.dataset.guser); return; }
    const pw = e.target.closest('[data-pw]');
    if (pw) { changePw(pw.dataset.pw, pw.dataset.username); return; }
    if (e.target.closest('#adminRerun')) { runAdminTests(); return; }
  });
  await loadAdmin();
}

async function loadAdmin() {
  try {
    adminData = await api('GET', '/api/admin/summary');
    renderAdmin();
  } catch (e) { const b = document.querySelector('.admin-body'); if (b) b.innerHTML = `<div class="admin-load">⚠ ${esc(e.message)}</div>`; }
}

function adminWhen(t) {
  if (!t) return '—';
  const diff = Date.now() - t;
  if (diff < 3 * 60000) return 'только что';
  if (diff < 3600e3) return Math.round(diff / 60000) + ' мин назад';
  return new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function adminBody() { return document.querySelector('.admin-body'); }

function renderAdmin() {
  const b = adminBody(); if (!b || !adminData) return;
  if (adminTab === 'people') {
    b.innerHTML = `<div class="admin-note">👥 ${adminData.users.length} людей · 🟢 сейчас онлайн: ${adminData.online}</div>` +
      adminData.users.map(u => `
      <div class="admin-row">
        <span class="admin-dot ${u.online ? 'on' : ''}"></span>
        <span class="admin-who"><b>${esc(u.name)}</b> <i>@${esc(u.username)}</i>${u.role === 'owner' ? ' 👑' : ''}${u.role === 'bot' ? ' 🤖' : ''}<br><small>${u.online ? '🟢 в сети' : 'был(а) ' + adminWhen(u.lastSeen)} · чатов: ${u.dms}</small></span>
        <span class="admin-pw">${u.pw ? `<code>${esc(u.pw)}</code>` : '<span class="admin-nopw">пароль неизвестен</span>'}</span>
        <button class="admin-btn" data-grant="${esc(u.id)}" data-guser="${esc(u.username)}">💳 Выдать тариф</button>
        <button class="admin-btn" data-pw="${esc(u.id)}" data-username="${esc(u.username)}">🔑 Сменить</button>
      </div>`).join('');
    return;
  }
  if (adminTab === 'chats') {
    b.innerHTML = `<div class="admin-note">💬 ${adminData.chats.length} чатов — нажми, чтобы прочитать переписку</div>` +
      adminData.chats.map(c => `
      <div class="admin-row admin-chat" data-chat="${esc(c.id)}" data-title="${esc(c.title)}">
        <span class="admin-who"><b>${esc(c.title)}</b> <i>${c.type === 'group' ? '👥 группа' : esc(c.members.join(' · '))}</i><br><small>${esc((c.last && c.last.text) || 'пусто')}</small></span>
        <span class="admin-cnt">${c.count}</span>
      </div>`).join('');
    return;
  }
  if (adminTab === 'feed') {
    b.innerHTML = `<div class="admin-note">📡 Последнее в мессенджере — что и где происходит</div>` +
      adminData.feed.map(f => `
      <div class="admin-row">
        <span class="admin-when">${f.at ? adminWhen(f.at) : '—'}</span>
        <span class="admin-who"><b>${esc(f.author)}</b> → ${esc(f.chat)}<br><small>${esc(f.text)}</small></span>
      </div>`).join('');
    return;
  }
  if (adminTab === 'tests') runAdminTests();
}

async function openAdminChat(id, title) {
  const b = adminBody();
  b.innerHTML = '<div class="admin-load">Читаю «' + esc(title) + '»…</div>';
  try {
    const d = await api('GET', '/api/admin/chat?id=' + encodeURIComponent(id));
    b.innerHTML = `<div class="admin-center"><button class="admin-btn" data-back="1">← К списку чатов</button></div>` +
      (d.messages.length ? d.messages.map(m => `
      <div class="admin-msg">
        <b>${esc(m.authorName)}</b> <span class="admin-when">${adminWhen(m.createdAt)}</span>
        <div>${m.type === 'fun' ? funLabel(m.text)
          : (m.type === 'image' && m.url) ? `<img src="${esc(m.url)}" style="max-width:240px;border-radius:10px;display:block;margin-top:4px">`
          : esc(m.text || (m.type === 'video' ? '🎥 Видео' : m.type === 'voice' ? '🎤 Голосовое (' + fmtDur(m.duration || 0) + ')' : m.type === 'videonote' ? '⭕ Кружок' : m.type === 'file' ? '📄 ' + (m.fileName || 'Файл') : m.type === 'call' ? '📞 ' + (m.text || 'Звонок') : m.type || ''))}</div>
      </div>`).join('') : '<div class="admin-load">Сообщений нет</div>');
  } catch (e) { b.innerHTML = `<div class="admin-load">⚠ ${esc(e.message)}</div>`; }
}

/* 💳 владелец выдаёт тариф человеку бесплатно — без карты и демо-оплаты */
function grantModal(userId, username) {
  const opts = [['start', 'Старт', '99'], ['plus', 'Плюс', '199'], ['family', 'Семья', '349'], ['pro', 'Про', '699'], ['yanovers', 'Яноверы', null]]
    .map(([id, name, price]) => `<button class="btn ghost" data-gr="${id}" style="width:100%;justify-content:space-between">${name} — ${price === null ? 'навсегда ∞' : price + ' ₽'} <b>бесплатно</b></button>`).join('');
  const box = openModal(`<h3>💳 Выдать тариф — @${esc(username)}</h3>
    <p class="sub">Включится сразу: без карты, без списаний. «Семья» — лучший выбор для семьи, «Яноверы» — навсегда ∞.</p>
    <div style="display:flex;flex-direction:column;gap:8px">
      ${opts}
      <button class="btn danger" data-gr="free" style="width:100%">Вернуть на «Бесплатный»</button>
    </div>
    <div class="modal-actions"><button class="btn ghost" id="grnCancel">Назад</button></div>`);
  $('grnCancel').onclick = closeModal;
  box.querySelectorAll('[data-gr]').forEach(b => {
    b.onclick = async () => {
      const plan = b.dataset.gr; b.disabled = true;
      try {
        await api('POST', '/api/admin/grant', { userId, plan });
        closeModal();
        toast(plan === 'free'
          ? `↩ @${username} снова на «Бесплатном» тарифе`
          : plan === 'yanovers'
          ? `👑 @${username} — «Яноверы» выданы: навсегда ∞, всё без ограничений`
          : `👑 @${username} — тариф «${PLAN_LABEL[plan]}» выдан бесплатно на месяц`);
        await loadAdmin();
      } catch (e) { toast(e.message, true); b.disabled = false; }
    };
  });
}

async function changePw(userId, username) {
  const pw = prompt('Новый пароль для @' + username + ' (от 4 символов):');
  if (!pw) return;
  try {
    const d = await api('POST', '/api/admin/password', { userId, password: pw });
    toast('🔑 Пароль @' + username + ': ' + d.pw);
    await loadAdmin();
  } catch (e) { toast(e.message, true); }
}

async function runAdminTests() {
  const b = adminBody(); if (!b) return;
  b.innerHTML = '<div class="admin-load">🔍 Проверяю сервер, базу, входы и связь…</div>';
  try {
    const d = await api('POST', '/api/admin/tests', {});
    b.innerHTML = `<div class="admin-note ${d.passed === d.total ? 'ok' : 'warn'}">${d.passed === d.total ? '✅ Всё работает' : '⚠ Есть замечания'}: ${d.passed} / ${d.total}</div>` +
      d.tests.map(x => `
      <div class="admin-row">
        <span class="admin-dot ${x.ok ? 'on' : 'bad'}"></span>
        <span class="admin-who"><b>${esc(x.name)}</b><br><small>${esc(x.info)}</small></span>
        <span class="admin-verdict">${x.ok ? '✓' : '✗'}</span>
      </div>`).join('') +
      '<div class="admin-center"><button class="admin-btn big" id="adminRerun">🔁 Запустить ещё раз</button></div>';
  } catch (e) { b.innerHTML = `<div class="admin-load">⚠ ${esc(e.message)}</div>`; }
}

/* ------------------------------------------- 🎉 пасхалки: сюрприз-дождь и вечеринка */
function funLabel(kind) {
  return kind === 'dance' ? '💃 Танцпол для всех! 🕺'
    : kind === 'gift' ? '🎁 Подарок для всех! 🎁'
    : '🍕 Пицца для всех! 🎉';
}
function funEmoji(kind) { return kind === 'dance' ? '💃' : kind === 'gift' ? '🎁' : '🍕'; }
function funBurst(emoji) {
  const ov = document.createElement('div');
  ov.className = 'fun-rain';
  for (let i = 0; i < 26; i++) {
    const s = document.createElement('span');
    s.textContent = emoji;
    s.style.cssText = 'left:' + (Math.random() * 100).toFixed(1) + '%;' +
      'animation-duration:' + (1.6 + Math.random() * 1.4).toFixed(2) + 's;' +
      'animation-delay:' + (Math.random() * 0.6).toFixed(2) + 's;' +
      'font-size:' + Math.round(22 + Math.random() * 26) + 'px';
    ov.appendChild(s);
  }
  document.body.appendChild(ov);
  setTimeout(() => ov.remove(), 4300);
}
function partyToggle(force) {
  const on = force !== undefined ? !!force : !document.body.classList.contains('party');
  document.body.classList.toggle('party', on);
  try { localStorage.setItem('tf_party', on ? '1' : ''); } catch (e) {}
  if (force === undefined) {
    if (on) { funBurst('🎉'); toast('🎉 Вечеринка включена! 3 тапа по аватару — выключить'); }
    else toast('Вечеринка выключена');
  }
}
/* 🎉 пасхалка №2: 3 быстрых тапа по большому аватару в профиле — режим вечеринки */
function attachPartyTaps() {
  const box = document.querySelector('.avatar-edit');
  if (!box || box.dataset.partyTaps) return;
  box.dataset.partyTaps = '1';
  let taps = 0, tapT = null;
  box.addEventListener('click', () => {
    taps++; clearTimeout(tapT);
    tapT = setTimeout(() => { taps = 0; }, 1200);
    if (taps >= 3) { taps = 0; partyToggle(); }
  });
}
/* сохранившуюся вечеринку включаем сразу при старте */
try { if (localStorage.getItem('tf_party')) partyToggle(true); } catch (e) {}

/* =================✨ СУПЕР-СООБЩЕНИЯ · 🎈 СТИКЕРЫ · 💥 ГИГАНТСКИЕ РЕАКЦИИ · 💡 УМНЫЙ ПОМОЩНИК ================= */

/* ---------- ✨ супер-сообщения: эффекты на весь экран ---------- */
const SUPER_EFFECTS = [
  ['confetti', '🎉', 'Конфетти'], ['hearts', '❤️', 'Сердца'], ['fire', '🔥', 'Огонь'],
  ['snow', '❄️', 'Снег'], ['stars', '⭐', 'Звёзды'],
];
function fxEmoji(k) { const f = SUPER_EFFECTS.find(x => x[0] === k); return f ? f[1] : '✨'; }
function fxName(k) { const f = SUPER_EFFECTS.find(x => x[0] === k); return f ? f[2] : 'Эффект'; }
function reducedMotion() { try { return window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; } }

function updateSendGlow() {
  const b = $('btnSend'); if (!b) return;
  b.classList.toggle('armed', !!pendingEffect);
  b.title = pendingEffect ? 'Отправить с эффектом «' + fxName(pendingEffect) + '»' : 'Отправить';
}

const FX_EMOJI = {
  confetti: ['🎉', '🎊', '✨', '🎈', '🥳'],
  hearts: ['❤️', '💕', '💖', '💗', '♥️'],
  fire: ['🔥', '🔥', '✨', '🔥', '💥'],
  snow: ['❄', '❅', '❆', '❄', '✦'],
  stars: ['⭐', '🌟', '✨', '💫', '⭐'],
};
function playEffect(kind) {
  if (reducedMotion() || !FX_EMOJI[kind]) return;   /* спокойный режим — только искра на сообщении */
  const layer = document.createElement('div');
  layer.className = 'fx-layer fx-' + kind;
  const set = FX_EMOJI[kind];
  const N = kind === 'snow' ? 42 : 48;
  for (let i = 0; i < N; i++) {
    const s = document.createElement('span');
    s.className = 'fx-p';
    s.textContent = set[i % set.length];
    s.style.setProperty('--x', (kind === 'stars' ? 50 : (Math.random() * 100).toFixed(1)) + 'vw');
    s.style.setProperty('--d', (kind === 'snow' ? (3.4 + Math.random() * 2.6) : kind === 'stars' ? (1.2 + Math.random() * 0.9) : (2.2 + Math.random() * 2.2)).toFixed(2) + 's');
    s.style.setProperty('--dl', (Math.random() * 1.1).toFixed(2) + 's');
    s.style.setProperty('--r', Math.round(Math.random() * 720 - 360) + 'deg');
    s.style.setProperty('--sz', Math.round(18 + Math.random() * 30) + 'px');
    if (kind === 'stars') {
      const a = Math.random() * Math.PI * 2;
      const R = (0.25 + Math.random() * 0.3) * Math.min(window.innerWidth, window.innerHeight) * 2;
      s.style.setProperty('--tx', (Math.cos(a) * R).toFixed(0) + 'px');
      s.style.setProperty('--ty', (Math.sin(a) * R).toFixed(0) + 'px');
    }
    layer.appendChild(s);
  }
  document.body.appendChild(layer);
  setTimeout(() => layer.remove(), 5400);
}

function buildSuperBar() {
  const bar = $('superBar');
  if (!bar || bar.dataset.built) return;
  bar.dataset.built = '1';
  bar.innerHTML = '<div class="bar-tip">✨ Супер-сообщение — выбери эффект</div><div class="bar-row">' +
    SUPER_EFFECTS.map(([k, e, t]) => `<button class="super-item" data-fx="${k}"><span class="si-emoji">${e}</span><span class="si-name">${t}</span></button>`).join('') + '</div>';
  bar.addEventListener('click', ev => {
    const b = ev.target.closest('[data-fx]'); if (!b) return;
    const k = b.dataset.fx;
    bar.hidden = true;
    if ($('input').value.trim()) sendText(k);
    else { pendingEffect = k; updateSendGlow(); toast('✨ Эффект «' + fxName(k) + '» применится к следующему сообщению'); }
  });
}

/* ---------- 🎈 стикеры: крупные живые эмодзи без «пузыря» ---------- */
const STICKERS = ['🚀', '🦄', '🐶', '🐱', '🦊', '🐻', '🐼', '🐨', '🐯', '🦁', '🐸', '🐵',
  '💘', '💫', '🌈', '🔥', '❄️', '🎈', '🎁', '🎉', '🥳', '😎', '🤖', '👻'];
function buildStickerBar() {
  const bar = $('stickerBar');
  if (!bar || bar.dataset.built) return;
  bar.dataset.built = '1';
  bar.innerHTML = '<div class="bar-tip">🎈 Стикеры — тапни, чтобы отправить</div><div class="st-grid">' +
    STICKERS.map(s => `<button class="st-item">${s}</button>`).join('') + '</div>';
  bar.addEventListener('click', ev => {
    const b = ev.target.closest('.st-item'); if (!b) return;
    const s = b.textContent;
    bar.hidden = true;
    const payload = { type: 'text', text: s, sticker: s };
    if (state.replyTo) payload.replyTo = state.replyTo;
    cancelReply();
    sendMessage(payload);
  });
}
$('btnSticker').addEventListener('click', () => {
  buildStickerBar();
  const bar = $('stickerBar');
  bar.hidden = !bar.hidden;
  const sb = $('superBar'); if (sb) sb.hidden = true;
});

/* ---------- 💥 гигантские реакции: залп смайликов из точки сообщения ---------- */
function giantReact(id, emoji) {
  if (reducedMotion() || !emoji) return;
  const el = document.querySelector(`.msg[data-id="${id}"]`);
  if (!el) return;
  const r = el.getBoundingClientRect();
  for (let i = 0; i < 7; i++) {
    const s = document.createElement('span');
    s.className = 'giant-react';
    s.textContent = emoji;
    s.style.left = Math.round(r.right - 46 + (Math.random() * 70 - 35)) + 'px';
    s.style.top = Math.round(r.top + (Math.random() * 24 - 12)) + 'px';
    s.style.setProperty('--d', (0.9 + Math.random() * 0.8).toFixed(2) + 's');
    s.style.setProperty('--dl', (i * 0.05).toFixed(2) + 's');
    s.style.setProperty('--tx', (Math.random() * 90 - 45).toFixed(0) + 'px');
    document.body.appendChild(s);
    setTimeout(() => s.remove(), 2300);
  }
}

/* ---------- 💡 умный помощник: контекстные быстрые ответы ---------- */
function quickReplies() {
  const msgs = state.msgs || [];
  let lastIn = null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const x = msgs[i];
    if (!x.deleted && x.userId !== ((state.me || {}).id) && x.type !== 'call') { lastIn = x; break; }
  }
  const t = ((lastIn && lastIn.text) || '').toLowerCase();
  if (!lastIn) return ['Привет! 👋', 'Как дела?', 'Рад видеться!', 'Чем занимаешься?'];
  if (t.indexOf('?') >= 0) return ['Да 👍', 'Нет 👎', 'Сейчас отвечу', 'Подумаю 🤔'];
  if (/привет|здравств|хай|добрый (день|вечер|утро)|good (morning|evening)|(^|\s)hi|\bhello\b/.test(t)) return ['Привет! 😊', 'Как дела?', 'Рад видеть тебя!', 'Чем занимаешься?'];
  if (/спасибо|благодар|\bthanks\b|\bthx\b/.test(t)) return ['Пожалуйста! 😊', 'Рад помочь', 'Обращайся 💪'];
  if (/пока|до свидан|спокойной ноч|\bbye\b|good night/.test(t)) return ['Пока! 👋', 'До завтра 🌙', 'Спокойной ночи 😴'];
  if (/как дела|как ты|что нового|чем занят/.test(t)) return ['Отлично! 😄', 'Нормально', 'А у тебя?'];
  if (/увидимся|до встречи|завтра|назнач/.test(t)) return ['До встречи! 👋', 'Обязательно 🤝', 'Жду 🤗'];
  return ['Привет! 👋', 'Как дела?', 'Отлично! 😄', 'Супер! 🎉'];
}
function renderQuick() {
  const bar = $('quickBar'); if (!bar) return;
  const inp = $('input');
  /* в канале-подписке писать нельзя — чипы ответов там нечего показывать */
  const c = state.current ? state.chatById[state.current] : null;
  const canPost = !(c && c.type === 'channel' && !chatMod(c));
  const show = !!(state.current && canPost && !state.replyTo && inp && !inp.value.trim() && document.querySelector('.chat-view:not([hidden])'));
  if (!show) { bar.hidden = true; return; }
  const chips = quickReplies().map(q => `<button class="quick-chip">${esc(q)}</button>`).join('');
  if (bar.dataset.sig !== chips) { bar.innerHTML = chips; bar.dataset.sig = chips; }
  bar.hidden = false;
}
$('quickBar').addEventListener('click', ev => {
  const b = ev.target.closest('.quick-chip'); if (!b) return;
  const text = b.textContent.trim();
  if (!text || !state.current) return;
  const payload = { type: 'text', text };
  if (state.replyTo) payload.replyTo = state.replyTo;
  cancelReply();
  wsSend({ t: 'typing', chatId: state.current, on: false });
  sendMessage(payload);
});

/* ---------- 🎭 авто-эмодзи по настроению текста ---------- */
const MOODS = [
  [/(люблю|обожаю|класс|супер|отличн|замечательн|круто|нравится|счастли|поздрав|спасибо|с новым годом|ура|весело)/i, '🥰'],
  [/(плохо|устал|грустн|обид|больно|скучно|жаль|тяжел|тяжело|проблем|хуже)/i, '🤗'],
  [/(почему|зачем|как это|что это|можешь|может быть|не знаю|\?)/i, '🤔'],
];
function moodOf(t) {
  if (!t || t.trim().length < 3) return null;
  for (let i = 0; i < MOODS.length; i++) if (MOODS[i][0].test(t)) return MOODS[i][1];
  return null;
}
function renderMood() {
  const b = $('moodBtn'); if (!b) return;
  const inp = $('input');
  const m = moodOf(inp ? inp.value : '');
  if (!m) { b.hidden = true; return; }
  b.textContent = m; b.hidden = false;
}
$('moodBtn').addEventListener('click', () => {
  const inp = $('input'); const e = $('moodBtn').textContent;
  inp.value = (inp.value.replace(/\s+$/, '') + ' ' + e).trim();
  autoGrow(); saveDraft(); renderMood(); renderQuick();
  try { inp.focus(); } catch (err) {}
});

/* ---------- 🌈 живой фон входа: аврора следует за курсором ---------- */
try {
  const abg = document.querySelector('.auth-bg');
  if (abg && !reducedMotion()) {
    document.addEventListener('pointermove', ev => {
      const auth = $('auth');
      if (!auth || auth.hidden) return;
      abg.style.setProperty('--px', ((ev.clientX / Math.max(1, window.innerWidth) - 0.5) * 22).toFixed(1) + 'px');
      abg.style.setProperty('--py', ((ev.clientY / Math.max(1, window.innerHeight) - 0.5) * 16).toFixed(1) + 'px');
    }, { passive: true });
  }
} catch (e) {}
