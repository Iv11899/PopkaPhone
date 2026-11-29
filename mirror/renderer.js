// НаомиФон Mirror — страница окна (docs/STREAM.md, «Окно на Mac»; рабочий стол — docs/DESKTOP.md):
//  • что смотреть — рабочий стол (по умолчанию: второй экран телефона, 16:9, мышь как мышь) или экран телефона
//    (мышь как палец); ⌘1 / ⌘2 (меню «Вид»), выбор помнится;
//  • связь — `ssh -W 127.0.0.1:8478` на телефон ключом разработчика (private/ssh), сразу два пути — по кабелю и по
//    Wi-Fi, видео по одному; кабель вставили или вынули — переход без шва (keepRoute, «Пути» ниже);
//    служба трансляции слушает только у себя, открытого порта у телефона нет;
//  • видео — H.264 Annex B, аппаратный декодер (WebCodecs → VideoToolbox на Mac), кадр — на холст в обновление
//    экрана, каждый в своё (после провала связи — догоняет, не больше чем на 3 кадра);
//  • ввод — мышь (на экране телефона — как палец), прокрутка трекпадом — колесо, клавиатура — текст и клавиши;
//    у экрана телефона Esc — «назад», ⌘↑ — «домой», ⌘↓ — шторка; ⌘V — вставить текст с Mac, ⌘I — цифры.
//  • NAOMI_MIRROR_VIA=wifi — по Wi-Fi, даже когда есть кабель;
//  • экраны (docs/SCREENS.md): окно — один из экранов стола («mac»). Стол на него не выведен или выключен (Switch 0)
//    — заставка без дока: обои стола и часы, как у приставки, один тихий путь (пинг раз в 30 с), ввод не идёт; щелчок
//    или клавиша — «стол сюда» (Wake). Вывели (Switch 1) — подключиться заново сразу, заставка тает в картинку;
//    мышь другого экрана (приставки) видна стрелкой (CursorAt).
//  • тумблер менюбара (main.js, «Подключено»): выключен — ни одного пути к телефону; включён — связь как всегда
//    и стол просится сюда сам (авто-Wake, щелчок по заставке не нужен).
// Протокол — shell/stream/stream_protocol.h.
const { execFile, spawn } = require('child_process');
const { pathToFileURL } = require('url');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { ipcRenderer } = require('electron');

// репозиторий (ключ SSH, адрес Wi-Fi): у собранного приложения — из home.json (его пишет build.sh), из репозитория — папка выше
const ROOT = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'home.json'), 'utf8')).root; } catch { return path.resolve(__dirname, '..'); }
})();
const SSH_DIR = path.join(ROOT, 'private', 'ssh');
// ssh отказывается от ключа со «слишком открытыми» правами (после копирования/распаковки пакета бывает) — чиним сами,
// иначе связь молча не поднимается и в окне вечное «подключаюсь…»
try { fs.chmodSync(path.join(SSH_DIR, 'naomiphone_ed25519'), 0o600); } catch {}
const CABLE = '10.77.0.1';
const PORT = 8478;
const T = { HELLO: 1, VIDEO: 2, PONG: 3, ROUTE: 4, SWITCH: 9, PING: 10, TOUCH: 11, SCROLL: 12, KEY: 13, KEYFRAME: 14,
  NAV: 15, VIEWER: 16, MODE: 17, POINTER: 18, JOIN: 19, USE: 20, INPUT: 21, DESKSIZE: 22, WANT: 23, AWAY: 27,
  REVEAL: 28, AWAYSHOWN: 29, WAKE: 30, SCREEN: 32, CURSOR: 34, LAYOUT: 36, SCREENS: 38, SHOW: 39, CURSORAT: 40,
  WALLPAPER: 41 };
// форма курсора стола (Cursor, stream_protocol.h CursorShape) — системным курсором macOS: края окон, текст, ссылки
const CURSOR_CSS = ['default', 'pointer', 'text', 'ew-resize', 'ns-resize', 'nwse-resize', 'nesw-resize', 'move',
  'grabbing', 'progress', 'not-allowed', 'crosshair', 'none'];
const PARKED_PING_MS = 30000, PARKED_SILENT_MS = 95000;   // тихий путь (stream_protocol.h: kParkedPingS, kParkedSilentS)
const NAV = { BACK: 1, HOME: 2, SHADE: 3 };

const canvas = document.getElementById('screen');
// без desynchronized: с ним Chromium рисует холст своим слоем, и на кадре 1920 × 1080 окно застревало на первом
// кадре (кадры распаковывались, на экране — старый; 13 ноября 2026)
const ctx = canvas.getContext('2d', { alpha: false });
const statusEl = document.getElementById('status');
const hudEl = document.getElementById('hud');

const nowUs = () => Math.round(performance.now() * 1000);
let via = '';
let hello = null, decoder = null, waitingKey = true, shown = false;
let entering = false;               // поток начался: его первый кадр на экране — заставка тает (и Reveal телефону)
const awayMarks = new Map();        // метка захвата → фаза ухода стола (Away), до её кадра
let clockLater = null;              // часы ждут, вернётся ли стол сам (метка AwayBack)
let lostSince = 0;                  // связи нет с этого времени: дольше 1,5 с — заставка
const pending = new Map();          // метка захвата (часы телефона) → когда пришёл кадр, когда сжат
let pongs = [], offsetUs = null;    // часы телефона − часы Mac (лучший из последних пингов)
// что смотрим: 'desktop' — рабочий стол, 'phone' — экран телефона
let mode = (() => { try { return localStorage.getItem('mode') || 'desktop'; } catch { return 'desktop'; } })();
const desktop = () => mode === 'desktop';
function setMode(m) {
  mode = m;
  try { localStorage.setItem('mode', m); } catch {}
  send(T.MODE, Buffer.from([m === 'desktop' ? 1 : 0]));
  traySend();
}
ipcRenderer.on('mode', (_e, m) => setMode(m));

// Форма стола — под окно (docs/DESKTOP.md, «Форма стола»): ширина стола та же (1280 точек, кадр 1920), высота — по
// окну, от 16:9 до 4:3, кратная 4. Окно поменяли (тянут край, полный экран) — через 250 мс после последнего
// изменения телефон перестраивает стол и шлёт новый Hello; пока тянут — полосы, как раньше.
function deskHeight() {
  const h = Math.round(1280 * innerHeight / innerWidth / 4) * 4;
  return Math.min(960, Math.max(720, h));
}
function syncDesk(force) {
  if (!desktop()) return;
  const h = deskHeight();
  if (!force && hello && hello.mode === 'desktop' && hello.height === h * 3 / 2) return;   // уже такой
  const b = Buffer.alloc(2);
  b.writeUInt16LE(h, 0);
  send(T.DESKSIZE, b);
}
let deskLater = null;
addEventListener('resize', () => {
  clearTimeout(deskLater);
  deskLater = setTimeout(() => syncDesk(false), 250);
});

function status(text) {
  statusEl.textContent = text || '';
  statusEl.style.display = text ? 'flex' : 'none';
}

// ---------- заставка без дока (docs/SCREENS.md) ----------
// Пока стол на это окно не выведен — обои стола во всё окно и часы с датой: тот же вид и то же место, что у приставки
// (pi/dock/clock.cpp: цифры Google Sans Flex 150 точек стола, тонкие, скруглённые; дата капсом 19 точек; место —
// левый верх чернил в долях экрана из настроек «Без дока», сообщение Screen). Обои телефон присылает сам (Wallpaper),
// они и настройки помнятся до следующего запуска. Обои и часы проявляются и тают порознь: стол уходит с экрана —
// сначала часы (в те же кадры, что панель и окна, — метки Away), потом обои; приходит — наоборот.
const wallEl = document.getElementById('wall'), clockEl = document.getElementById('clock');
const inkEl = document.getElementById('clockInk'), timeEl = document.getElementById('time'), dateEl = document.getElementById('date');
const guestEl = document.getElementById('guest');
const USER_DATA = ipcRenderer.sendSync('user-data');
const WALL_FILE = path.join(USER_DATA, 'wall.jpg');
const EASE = 'cubic-bezier(0.33, 1, 0.68, 1)';   // OutCubic, как анимации стола
const DAYS = ['ВОСКРЕСЕНЬЕ', 'ПОНЕДЕЛЬНИК', 'ВТОРНИК', 'СРЕДА', 'ЧЕТВЕРГ', 'ПЯТНИЦА', 'СУББОТА'];
const MONTHS = ['ЯНВАРЯ', 'ФЕВРАЛЯ', 'МАРТА', 'АПРЕЛЯ', 'МАЯ', 'ИЮНЯ', 'ИЮЛЯ', 'АВГУСТА', 'СЕНТЯБРЯ', 'ОКТЯБРЯ', 'НОЯБРЯ', 'ДЕКАБРЯ'];
const stored = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; } };
// настройки экрана стола (Screen): часы есть, где они (1/10000 экрана), ширина стола в точках — размер часов
let screenCfg = stored('screenCfg', { clock: 1, clockX: 275, clockY: 378, width: 1600 });
let wallHash = '';
try { wallHash = localStorage.getItem('wall') || ''; } catch {}

function applyWall(jpeg) {
  wallEl.style.backgroundImage = jpeg && jpeg.length
    ? `url(${URL.createObjectURL(new Blob([jpeg], { type: 'image/jpeg' }))})` : 'linear-gradient(#1b1424, #08070b)';
}
if (wallHash && wallHash !== 'none') {
  try { applyWall(fs.readFileSync(WALL_FILE)); } catch { wallHash = ''; }
}

// шрифты часов — те же файлы, что у телефона и приставки (downloads/fonts); нет их — системный
for (const [family, file] of [['Google Sans Flex', 'GoogleSansFlex[ROND,opsz,slnt,wdth,wght].ttf'],
  ['Google Sans', 'GoogleSans[GRAD,opsz,wght].ttf']]) {
  const f = path.join(ROOT, 'downloads', 'fonts', file);
  if (fs.existsSync(f))
    new FontFace(family, `url("${pathToFileURL(f).href}")`, { weight: '100 1000' }).load()
      .then((face) => { document.fonts.add(face); layoutClock(); }).catch(() => {});
}

const measureCtx = document.createElement('canvas').getContext('2d');
function ink(font, text, spacing) {
  measureCtx.font = font;
  measureCtx.letterSpacing = `${spacing || 0}px`;
  return measureCtx.measureText(text);
}
let clockMinute = -1, clockShift = 8;
function layoutClock() {
  const now = new Date();
  clockMinute = now.getHours() * 60 + now.getMinutes();
  const W = innerWidth, H = innerHeight, pt = W / (screenCfg.width || 1600);
  const tpx = 150 * pt, dpx = 19 * pt, opsz = (v) => Math.min(144, Math.max(6, v));
  const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const date = `${DAYS[now.getDay()]} · ${now.getDate()} ${MONTHS[now.getMonth()]}`;
  timeEl.textContent = hm;
  dateEl.textContent = date;
  timeEl.style.fontSize = `${tpx}px`;
  timeEl.style.fontVariationSettings = `"ROND" 100, "opsz" ${opsz(tpx)}`;
  dateEl.style.fontSize = `${dpx}px`;
  dateEl.style.letterSpacing = `${0.1 * dpx}px`;
  dateEl.style.fontVariationSettings = `"opsz" ${opsz(dpx)}`;
  // место — по чернилам: левый верх чернил цифр — доля окна; дата — под цифрами через 16 точек
  const t = ink(`300 ${tpx}px "Google Sans Flex"`, hm), d = ink(`500 ${dpx}px "Google Sans"`, date, 0.1 * dpx);
  const left = screenCfg.clockX / 10000 * W, top = screenCfg.clockY / 10000 * H;
  const timeH = t.actualBoundingBoxAscent + t.actualBoundingBoxDescent;
  timeEl.setAttribute('x', left + t.actualBoundingBoxLeft);
  timeEl.setAttribute('y', top + t.actualBoundingBoxAscent);
  dateEl.setAttribute('x', left + d.actualBoundingBoxLeft);
  dateEl.setAttribute('y', top + timeH + 16 * pt + d.actualBoundingBoxAscent);
  inkEl.style.filter = `drop-shadow(0 ${2 * pt}px ${4 * pt}px rgba(0, 0, 0, .42))`;
  clockShift = 0.04 * (timeH + 16 * pt + d.actualBoundingBoxAscent + d.actualBoundingBoxDescent);
  if (!clockOn) clockEl.style.transform = `translateY(${-clockShift}px)`;
}
setInterval(() => {
  const now = new Date();
  if (now.getHours() * 60 + now.getMinutes() !== clockMinute) layoutClock();
}, 1000);
addEventListener('resize', layoutClock);

// обои и часы: показать или убрать за ms (0 — сразу). Часы проявляются, съезжая на место сверху на 4 % своей высоты
// за 180 мс, уходят вверх и тают за 140 — как у приставки (pi/dock/lock.cpp)
let wallOn = true, clockOn = true;
function setWall(on, ms) {
  wallOn = on;
  wallEl.style.transition = ms ? `opacity ${ms}ms ${EASE}` : 'none';
  wallEl.style.opacity = on ? 1 : 0;
  if (on) guestEl.style.display = 'none';
}
function setClock(on, ms) {
  clockOn = on;
  clockEl.style.transition = ms ? `opacity ${ms}ms ${EASE}, transform ${ms}ms ${EASE}` : 'none';
  clockEl.style.opacity = on && screenCfg.clock ? 1 : 0;
  clockEl.style.transform = on ? 'none' : `translateY(${-clockShift}px)`;
}
const splash = (on, wallMs, clockMs) => { setWall(on, wallMs); setClock(on, clockMs); };
layoutClock();
splash(true, 0, 0);

// ---------- связь ----------

function cableUp() {
  return new Promise((done) => {
    const s = net.connect({ host: CABLE, port: 22, timeout: 700 });
    s.on('connect', () => { s.destroy(); done(true); });
    s.on('error', () => done(false));
    s.on('timeout', () => { s.destroy(); done(false); });
  });
}

// Пути. Окно держит сразу два подключения к телефону — по кабелю и по Wi-Fi — с одним билетом сеанса (Join), и всё
// идёт по обоим: каждый кадр телефон шлёт по всем путям (здесь берётся копия, пришедшая первой, повтор — по метке
// захвата — выбрасывается), ввод отсюда — по всем живым путям в Input с номером (телефон выполняет один раз). Обрыв
// пути ничего не прерывает: следующий кадр уже идёт по другому, в том же потоке, декодер его просто продолжает
// (docs/STREAM.md, «Кабель или Wi-Fi»). Основной путь (active, сообщение Use) — для значка и цифр. Каждые 0,1 с (keepRoute):
//  • кабель вынут (у Mac пропал адрес сети кабеля 10.77.0.x) — его путь закрыть, основной — Wi-Fi;
//  • кабель вставлен (адрес появился, телефон по нему отвечает) — открыть путь по кабелю и, как заговорил, основной — он;
//  • основной молчит (пинг — каждые 0,1 с; по кабелю ответ — за 1–2 мс, тишина 0,3 с — обрыв; по Wi-Fi бывают
//    всплески до 0,1 с, там — 0,6 с), а другой живой — основной он. macOS убирает адрес вынутого кабеля не сразу
//    (≈ 0,8 с), но кадры и ввод всё это время и так шли по обоим путям.
// По чему идёт на самом деле, говорит телефон (Route: интерфейс, на который пришло подключение, — по его ядру), — это и в
// заголовке окна, и значком на панели стола.
const TOKEN = crypto.randomBytes(8);     // билет сеанса: у окна свой
const ONLY_WIFI = process.env.NAOMI_MIRROR_VIA === 'wifi';   // только по Wi-Fi (кабель тоже подключён)
// «Wi-Fi» — два пути: через Tailscale (работает из любой сети) и напрямую по домашней, её адресу от роутера
// (private/device.json, lan_ip): короче и не зависит от Tailscale на Mac, который бывает отломан другим VPN'ом.
// Дома выбирается домашняя, вне дома (она молчит) — Tailscale.
const paths = new Map();                 // 'кабель' | 'wi-fi' | 'дом.сеть' → подключение (процесс ssh)
let active = null;                       // путь видео и ввода
const retryAt = { 'кабель': 0, 'wi-fi': 0, 'дом.сеть': 0 };
let lanDeadTil = 0;                  // домашняя сеть молчала (Mac не дома): не долбимся в неё, пока ходит Tailscale
const lastErr = {};                // путь → последняя строка stderr ssh: если связи нет долго, показываем её в статусе
const lastHost = {};               // путь → куда подключались (для строки ошибки: видно, по какому адресу отказ)
let probing = false;
let off = false;                         // телефон сказал: трансляция выключена (Switch 0) — ждём на одном тихом пути

// тумблер менюбара (main.js): «Подключено». Выключен — ни одного пути к телефону (он не тратит батарею на сеанс
// и кодер), окно — заставка с часами. Включён (умолчание) — связь как всегда, и стол просим сюда сами (авто-Wake:
// как щелчок по заставке, только без щелчка). Помнится между запусками.
let trayOn = (() => { try { return localStorage.getItem('naomi.trayOn') !== '0'; } catch { return true; } })();
let showInfo = null;                     // последний Show телефона: {live: [id экранов со столом], main, desk}

function traySend() {
  ipcRenderer.send('tray-state', {
    on: trayOn, via, mode, off,
    liveMac: !!(showInfo && Array.isArray(showInfo.live) && showInfo.live.includes(SCREEN_ID)),
    desk: showInfo ? (showInfo.desk ? 1 : 0) : null,
  });
}

function setTrayOn(on) {
  if (trayOn === on) return;
  trayOn = on;
  try { localStorage.setItem('naomi.trayOn', on ? '1' : '0'); } catch {}
  if (!on) {
    paths.forEach((p) => { p.dropped = true; p.kill(); });
    paths.clear();
    active = null;
    lostSince = 0;
    showVia();
    status('выключено — включить: значок в менюбаре');
    splash(true, 250, 180);
  } else {
    status('');
    retryAt['кабель'] = retryAt['wi-fi'] = retryAt['дом.сеть'] = 0;
    keepRoute();
  }
  traySend();
}
ipcRenderer.on('desk', (_e, on) => setTrayOn(!!on));
ipcRenderer.on('reconnect', () => {
  paths.forEach((p) => { p.dropped = true; p.kill(); });
  paths.clear();
  active = null;
  retryAt['кабель'] = retryAt['wi-fi'] = retryAt['дом.сеть'] = 0;
  keepRoute();
});

function wifiHost() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'private', 'device.json'), 'utf8')).wifi_ip; } catch { return null; }
}

function lanHost() {   // адрес телефона в домашней сети (выдал роутер)
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'private', 'device.json'), 'utf8')).lan_ip; } catch { return null; }
}

// Свежий адрес телефона в домашней сети — по mDNS (на телефоне avahi «ubuntu-phablet.local»): роутер мог выдать
// другой, а по чужому адресу отвечает чужая машина (тогда ssh честно скажет «host key verification failed»).
// mDNS не прошёл (Mac в другой сети, VPN режет) — запасной адрес из device.json. Ответ помним минуту.
let lanIp = null, lanIpAt = 0, lanResolving = false;
const lanKnown = () => lanIp || lanHost();
function lanHostFresh(cb) {
  if (lanIp && Date.now() - lanIpAt < 60000) return cb(lanIp);
  if (lanResolving) return;
  lanResolving = true;
  if (os.platform() !== 'darwin') { lanResolving = false; return cb(lanHost()); }
  execFile('/usr/bin/dns-sd', ['-G', 'v4', 'ubuntu-phablet.local'], { timeout: 2500 }, (_err, out) => {
    lanResolving = false;
    const ips = (out || '').match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) || [];
    const ip = ips.find((a) => !a.startsWith('169.254.'));
    if (ip) { lanIp = ip; lanIpAt = Date.now(); }
    cb(lanIp || lanHost());
  });
}

function cableLink() {   // у Mac есть адрес сети кабеля: кабель вставлен, телефон раздал адрес
  return Object.values(os.networkInterfaces()).flat().some((a) => a && a.family === 'IPv4' && a.address.startsWith('10.77.0.'));
}

function open(way, use, host) {
  host = host || (way === 'кабель' ? CABLE : way === 'wi-fi' ? wifiHost() : lanKnown());
  if (!host) return;
  lastHost[way] = host;
  const quiet = off;   // тихий путь: SSH проверяет связь раз в 30 с, а не раз в 2 с — Wi-Fi телефона не будится зря
  const me = spawn('ssh', [
    '-i', path.join(SSH_DIR, 'naomiphone_ed25519'),
    '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=4',
    '-o', `ServerAliveInterval=${quiet ? PARKED_PING_MS / 1000 : 2}`, '-o', 'ServerAliveCountMax=3',
    '-o', `UserKnownHostsFile=${path.join(SSH_DIR, 'known_hosts')}`, '-o', 'HostKeyAlias=naomiphone',
    '-W', `127.0.0.1:${PORT}`, `phablet@${host}`,
  ]);
  Object.assign(me, { way, inbuf: Buffer.alloc(0), lastData: 0, ready: false, route: 0, rtt: 0, quiet, opened: Date.now() });
  paths.set(way, me);
  me.stdin.on('error', () => {});   // путь оборвался — пишем в закрытую трубу: не страшно, он закроется
  me.stdout.on('data', (d) => {
    me.lastData = Date.now();
    me.ready = true;
    delete lastErr[way];
    onData(me, d);
  });
  me.stderr.on('data', (d) => {
    const line = d.toString().trim().split('\n').pop();
    console.warn(`ssh (${way}):`, line);
    if (line) lastErr[way] = line;
  });
  me.on('exit', () => {
    if (paths.get(way) === me) paths.delete(way);
    if (!me.dropped) retryAt[way] = Date.now() + 1500;   // закрыли сами (Switch) — заново сразу
    if (way === 'дом.сеть' && !me.ready && !me.dropped) {
      lanDeadTil = Date.now() + 20000;   // не дома: дальше — Tailscale
      lanIp = null;   // адрес мог быть чужим (host key failed) — в следующий раз спросить mDNS заново
    }
    if (active === me) {
      active = null;
      showVia();
    }
  });
  const join = Buffer.alloc(9);
  TOKEN.copy(join, 0);
  join[8] = use ? 1 : 0;
  sendOn(me, T.JOIN, join);
  sendOn(me, T.SCREENS, screensJson());   // кто мы и какой у нас экран — вторым словом каждого пути, и тихого
  if (use && !quiet) {
    setActive(me);
    // HEVC, как у приставки: стол один на всех, кодер у телефона один (docs/SCREENS.md); частота — экрана Mac
    send(T.WANT, Buffer.from(JSON.stringify({ codec: 'hevc', fps: screenHz(), lock: true })));
    syncDesk(true);   // форма стола — раньше выбора стола: телефон пришлёт один Hello уже нужного размера
    send(T.MODE, Buffer.from([mode === 'desktop' ? 1 : 0]));
    send(T.LAYOUT, Buffer.from([deskLayout]));   // раскладка клавиатуры стола — её держит это окно (Layout)
  }
  pingOn(me);
}

// Экран этого окна для «Экранов» телефона (Screens): id — один на этот Mac, размер — окна в пикселях
const SCREEN_ID = os.platform() === 'darwin' ? 'mac' : 'linux';
function screensJson() {
  return Buffer.from(JSON.stringify({
    viewer: SCREEN_ID,
    wall: wallHash,
    screens: [{ id: SCREEN_ID, name: os.platform() === 'darwin' ? 'Mac' : 'Linux', kind: 'window',
      w: Math.round(innerWidth * devicePixelRatio), h: Math.round(innerHeight * devicePixelRatio) }],
  }));
}
// частота стола, когда главный экран — это окно: частота экрана Mac, но не больше 60 (стол и кодер настроены под 60)
const SCREEN_HZ = Math.min(60, Math.max(30, Math.round(ipcRenderer.sendSync('screen-hz'))));
const screenHz = () => SCREEN_HZ;

function setActive(me) {
  active = me;
  pongs = [];          // задержка — уже этого пути (сдвиг часов остаётся: часы телефона те же)
  showVia();
  console.log(`связь: ${me.way}`);
}

function use(me) {
  if (active === me) return;
  sendOn(me, T.USE);
  setActive(me);
}

// по чему идёт: со слов телефона (Route), пока он не сказал — как подключались
function currentVia() {
  if (!active) return '';
  return active.route === 1 ? 'кабель' : active.route === 2 ? 'wi-fi' : active.way;
}
let shownVia = null;
function showVia() {
  via = currentVia();
  if (via === shownVia) return;
  shownVia = via;
  ipcRenderer.send('via', via);
  checkAwdl();
  traySend();
}

// Стол на это окно не выведен (или выключен) либо выведен (Switch): все пути закрыть — откроются заново, тихим или
// обычными. Не выведен — заставка (стол ушёл с экрана сам — часы и обои уже проявились по меткам Away: это не меняется)
function setOff(on) {
  if (on === off && on) return;
  off = on;
  console.log(on ? 'телефон: стол сюда не выведен — заставка, жду тихо' : 'телефон: стол выведен сюда — подключаюсь');
  paths.forEach((p) => { p.dropped = true; p.kill(); });
  paths.clear();
  active = null;
  retryAt['кабель'] = retryAt['wi-fi'] = retryAt['дом.сеть'] = 0;
  showVia();
  status('');
  if (on) {
    clearTimeout(clockLater);
    entering = false;
    splash(true, wallOn ? 0 : 250, clockOn ? 0 : 180);
  }
  traySend();
}

// «Стол сюда» (Wake): щелчок или клавиша на заставке — по тихому пути; что это значит (включить, перенести, добавить),
// решает телефон (docs/SCREENS.md, «Пробуждение»)
let wakeAt = 0;
function wake() {
  if (!off) return false;
  if (Date.now() - wakeAt < 1000) return true;
  const p = [...paths.values()].find((x) => x.ready);
  if (!p) return true;
  wakeAt = Date.now();
  sendOn(p, T.WAKE, Buffer.from(SCREEN_ID));
  console.log('щелчок на заставке — прошу стол сюда');
  return true;
}

// Авто-Wake (тумблер менюбара «Подключено»): щелчок по заставке не нужен — стол просим сами. Заставка (Switch 0,
// стол выключен или выведен не сюда) — Wake по тихому пути раз в 5 с, пока телефон не включит; сеанс идёт, но среди
// показывающих нашего экрана нет (Show) — Wake в сеанс, не чаще раза в 10 с. Выключили тумблер — не будим вовсе.
let autoWakeAt = 0;
setInterval(() => {
  if (!trayOn) return;
  const p = [...paths.values()].find((x) => x.ready);
  if (!p) return;
  if (off) {
    if (Date.now() - wakeAt > 5000) wake();
    return;
  }
  if (showInfo && showInfo.desk && !(Array.isArray(showInfo.live) && showInfo.live.includes(SCREEN_ID))
      && Date.now() - autoWakeAt > 10000) {
    autoWakeAt = Date.now();
    sendOn(p, T.WAKE, Buffer.from(SCREEN_ID));
  }
}, 2000);
