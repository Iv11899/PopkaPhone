// НаомиФон Mirror — окно с рабочим столом телефона или его экраном (docs/STREAM.md, «Окно на Mac»; docs/DESKTOP.md).
// Electron: то же приложение запускается на Linux. Всё содержательное — в renderer.js (связь по SSH, декодер, ввод);
// здесь — окно, меню «Вид» (⌘1 — рабочий стол, ⌘2 — экран телефона) и тумблер в менюбаре (значок-телефон):
// включить/выключить связь, статус, автозапуск; на Mac — AWDL выключен, пока приложение запущено.
//   tools/mirror        — запустить из репозитория (Electron — mirror/node_modules: npm install)
//   mirror/build.sh     — NaomiPhone Mirror.app со своим значком, в /Applications
// Для проверок: NAOMI_MIRROR_SHOT=файл.png — снимок окна раз в 2 с; NAOMI_MIRROR_HUD=1 — цифры сразу и в журнал
// (ELECTRON_ENABLE_LOGGING=1); NAOMI_MIRROR_INPUT=файл.json — сценарий ввода: окно подаёт в страницу события
// ([{wait: мс, event: {...}}], как webContents.sendInputEvent) каждый раз, когда файл меняется, — тот же путь, что
// у мыши и клавиатуры; ещё — размер окна и полный экран (windowSize, fullscreen: форма стола). NAOMI_MIRROR_TRACE=файл.csv — времена каждого кадра (renderer.js, «Плавность по Wi-Fi»);
// NAOMI_MIRROR_DUMP=файл.h264 — принятый поток (разбор качества: ffmpeg -debug qp, docs/STREAM.md, «Качество»).
const { app, BrowserWindow, Menu, Tray, clipboard, ipcMain, screen, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

// AWDL (docs/STREAM.md, «Плавность по Wi-Fi»): радио AirDrop, Handoff, AirPlay раз в полсекунды уводит Wi-Fi Mac с
// канала роутера на 90–190 мс — главная причина рывков трансляции по Wi-Fi. Пока приложение запущено, AWDL выключен,
// и раз в 2 с — проверка: macOS включает его сама (просят AirDrop, Handoff…) — снова выключить. Вышли — включить
// обратно: AirDrop и Handoff снова работают. Права — одно разрешение sudo без пароля ровно на эти две команды,
// пользователь ставит его сам (/etc/sudoers.d/naomiphone-awdl, там же в STREAM.md); без него всё работает как раньше.
const awdl = {
  allowed: process.platform === 'darwin',
  set(up, sync) {
    if (!this.allowed) return;
    const args = ['-n', '/sbin/ifconfig', 'awdl0', up ? 'up' : 'down'];
    if (sync) {
      try { execFileSync('/usr/bin/sudo', args); } catch {}
      return;
    }
    execFile('/usr/bin/sudo', args, (e) => {
      if (!e) return;
      this.allowed = false;   // разрешения нет — больше не пробовать
      console.log('AWDL: нет разрешения sudo (docs/STREAM.md) — остаётся как есть');
    });
  },
  check() {
    execFile('/sbin/ifconfig', ['awdl0'], (e, out) => {
      if (!e && /status: active/.test(out)) {
        console.log('AWDL: включился — выключаю');
        this.set(false);
      }
    });
  },
  start() {
    if (!this.allowed) return;
    this.check();
    setInterval(() => this.check(), 2000);
  },
};

// Окно — то, что смотрим: рабочий стол (docs/DESKTOP.md) — 1280 × 720 точек, точка в точку со столом; экран телефона
// 720 × 1560 — 360 × 780 точек (на Retina с двойной плотностью — пиксель в пиксель). Не помещается (у Mac пользователя
// экран «как 1352 × 878», с Dock — 793 точки вместе с заголовком) — меньше, в тех же пропорциях.
const TITLE = 32;   // заголовок окна macOS, точек
const VIEW = { desktop: { w: 1280, h: 720 }, phone: { w: 360, h: 780 } };

function fitSize(mode) {
  const v = VIEW[mode] || VIEW.desktop;
  const area = screen.getPrimaryDisplay().workAreaSize;
  const k = Math.min(1, (area.width - 16) / v.w, (area.height - TITLE - 8) / v.h);
  return { width: Math.round(v.w * k), height: Math.round(v.h * k) };
}

let win = null;
let quitting = false;   // app.quit(): окну позволено закрыться по-настоящему
let shownMode = 'desktop', via = '';

function updateTitle() {
  if (!win || win.isDestroyed()) return;
  win.setTitle(`${shownMode === 'phone' ? 'NaomiPhone' : 'NaomiPhone — рабочий стол'}`
    + (via ? ` · ${via === 'кабель' ? 'по кабелю' : 'по Wi-Fi'}` : ''));
}

function createWindow() {
  const { width, height } = fitSize('desktop');
  win = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    minWidth: 180,
    minHeight: 180,
    title: 'NaomiPhone',
    backgroundColor: '#000000',
    webPreferences: {
      // страница своя, из репозитория: ей нужен Node (ssh, файлы ключей)
      nodeIntegration: true,
      contextIsolation: false,
      backgroundThrottling: false,   // скрытое окно продолжает сеанс: кадры, часы, ввод
    },
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  // закрытие окна — не выход: приложение живёт в менюбаре. «Держать связь…» выключена — закрытие окна
  // выключает и связь (тумблер), телефон перестаёт гнать стол и кодер
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    if (!settings.keep && st.on) setOn(false);
    win.hide();
  });
  win.on('closed', () => { win = null; });
  return win;
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  win.show();
  win.focus();
}

// заголовок: что смотрим и по чему идёт (кабель или Wi-Fi — окно переходит само, docs/STREAM.md)
ipcMain.on('fit', (_e, mode) => {
  if (!win || win.isDestroyed()) return;
  const { width: w, height: h } = fitSize(mode);
  win.setContentSize(w, h);
  shownMode = mode;
  updateTitle();
});
ipcMain.on('via', (_e, v) => {
  via = v;
  updateTitle();
});

// ⌘V: текст буфера Mac — странице (у неё модуля clipboard нет)
ipcMain.handle('clipboard-text', () => clipboard.readText());
// где хранить обои заставки (docs/SCREENS.md) и какая частота у экрана — странице
ipcMain.on('user-data', (e) => { e.returnValue = app.getPath('userData'); });
ipcMain.on('screen-hz', (e) => { e.returnValue = screen.getPrimaryDisplay().displayFrequency || 60; });

// ---------- тумблер в менюбаре ----------
// Значок в менюбаре Mac — управление всем зеркалом без окна: главный выключатель связи («Подключено»: выключен —
// все пути к телефону закрыты, стол и кодер на телефоне останавливаются; включен — страница подключается и сама
// просит стол на этот Mac), статус связи и стола, режим (стол / экран телефона), автозапуск, выход. Иконки —
// контур телефона: пустой — связи нет (или выключено), с залитым экраном — картинка идёт. Template-изображения
// (чёрный силуэт): macOS сама инвертирует под тёмный/светлый менюбар.
const TRAY_ICON = {
  off: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABIAAAASCAYAAABWzo5XAAAA4klEQVR4nO3UMS6FQRQF4O//nw6NBShVGjagVL9FsAydBViELdAoVAqFHSjxSoUIL94/Clfe/JMZiXilk0xu5pw552YmN8OK0FX2CUeYYh19cAmvuMIZFuFJZegk6nFmnOEp1mPGnxaeEfqo15jjsHJmH8+4r19wHHQT3Ut0mf5QimuN0GT5Nl2xr6IVBEMRnApuhL4l/Bb/QX8LqmnN8z8FDaHna9AYgVrQHFvYC9Mi6ge2sYP30pQP5HfHCxzgFneW05ywiw2cBzeJRqNvpMvEE1/fyGbGJ7zgMvS3jF8dPgG5STbcKf8+7wAAAABJRU5ErkJggg==',
  on: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABIAAAASCAYAAABWzo5XAAABDUlEQVR4nNXUvy4EURQG8N/ubKNBQU20Wo3GK4hWpeExFBKJkoexGhGJhDeQqDQqkfgT4u9axZyxd8fMWsk2vmQyc7/vni/nzDn3MiI0KtZdrGMF42iG1sUDDrGHTsL3IYv3RohdXOA8eQp+uxTTl1ETnzjGIpZj41Toj7jCAe4wl2bRqih3DJd4j6AUqzjDQjmoyqgRJjOR4UeU08JscOV/W2lUmL3Jy83CKMNrzf7vjtSZDcP9avQn/H+jH1NcoK5rhdbRa//A/YPafyNveZbwt/I5GsroGfO4xhqmI6MnnGIrvmuNirO2jyWc4EjvlMMOJrAb66zQ0wFrJOKm/BqZ1H+N3KMd+kvCjw5flok7vl2noucAAAAASUVORK5CYII=',
};
if (process.platform === 'darwin') {   // Retina: двойная плотность — чёткий силуэт
  TRAY_ICON.off = { v1: TRAY_ICON.off, v2: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACQAAAAkCAYAAADhAJiYAAAB9ElEQVR4nO3Yv4oUQRDH8c/+UZQTVEwUsxNMxEgMfAEjEV/BzMDHUQQjH0BMBCNRTtTASBMzAwVTQfE49/afwdQ447qz3bO7ZvODZmZ2uqq/29XTVHVPvnrox7WtppivYbcSZlP1tzVQT/XvbuI6dhL2Zf+feIvHGC/4WktliM7ieThbp73Dbs3nRkB9vAzHhxhhlgkyCps5PuKExDpcFbKBYjHewFPFlA/DZh/vYzD+DkMvbC/jdMBPcQR3cT/8TFaMvVTDuD4Ip79i4Ne4kGF/Dk9UMzXFs3g3aAtTB3oUTif4gfO19/2GVg54HF9UIX4Rvzeuo5wFNovrQBGmr3E/iXfLWhmiA+yplkbpq1E5QPV1dij/051H33GDr7WB6mq7j5RQ2dpoT/gf6oBS6oBS6oBS6oBS6oBS6oBS6oBSWgeoTX7TusDMAaonZH35SVeZzLWCGqa7/IGeKUqbk/iuyJmbsscyde3hWg1sKynsQTgc44yiCjkVz5OGNsYx3MPFeJ4rSqkSeKlyZmgPd1ThuoUreKOot/i3UBziasDUZ+dVCmiVyuOXo4ryZ7E0zi2lR3H/WVHJZoWuSWVId/GhBchi+4RLCz6Xqs3XsoPb8o5jhM2+4jjmIb4FTLJYzNE2NtCtHVjV+w5UYci16WlxpPcb4QWk+1Fp0/oAAAAASUVORK5CYII=' };
  TRAY_ICON.on = { v1: TRAY_ICON.on, v2: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACQAAAAkCAYAAADhAJiYAAACKklEQVR4nO3YPYsUQRAG4Gfv9kQ5QQ0EwcjDzEhU0D9gJGIoGJmJmIo/QlMVDAyN/AgEowNR1MBIDfxCAxNDIz9uvbtdg6lm5vZ2d3pm12xfaGamu7r67eqaoqo78tHBQjybYhODFvMmkpkWC7NaqKPc3VmcxnLN/CT/E69wH+tDulohHdEBrIayNu01Vio6pyK0gKeh+C966GcS6cWcAd5jtxo/nHRkiwpnPIPHCpN3Y85vvIsFKY8h6eviCPbG2AaWcAU3Y3xjwtoj0Y3nbYVF1kL5CxzKmL8fD5WW2sSTGFusW3QSdil23lU46Xl8x3UcjwWTZZKlPuEaLuAzDobMziG5Rkhk7yp94mX03VDvPw9C9l6lbzX6xjp2joWqftaL75MKH+jbbv5+yByL59oYXa0JDZNLf1tX4RfDhFJEX7f1OLPQNibkBtTGmCpI/Q/MCdVhTqgOc0J1mBOqw5xQHeaE6tCWUE7GN1VW2AQdRcK+qUzGqkgVydKIsVrkWKi608X4/hjvS8pSKbVujH0J2bEJ/SjkWCiR7itLm6vYg6PKrDBlk4Mgczn6Tg3JtMa4MuiRouCrQwe3lGVQ34zKoGe4pLDUAOfwQVGz/7HdeTvYgRM4bKt1nldkGiMl6zvwxvbSOLeU7sX7N+wz5dEl/1nB2wZEhttXhf9VdY5Ek+uYZVyUdx0j5vxSHO0d/Agy/Yw1azGLiD6zC6uqbIpDuVE4+Uv2ld4/PQCw9d6fO5AAAAAASUVORK5CYII=' };
}
function trayImage(kind) {
  const entry = TRAY_ICON[kind];
  if (typeof entry === 'string') {
    const img = nativeImage.createFromDataURL(entry);
    img.setTemplateImage(true);
    return img;
  }
  const img = nativeImage.createFromDataURL(entry.v1);
  img.addRepresentation({ scaleFactor: 2, dataURL: entry.v2 });
  img.setTemplateImage(true);
  return img;
}

// настройки приложения (userData/naomi-mirror.json): login — открывать при входе в Mac; keep — держать связь,
// когда окно закрыто (иначе закрытие окна выключает тумблер)
const SETTINGS = path.join(app.getPath('userData'), 'naomi-mirror.json');
const settings = (() => {
  try { return { login: false, keep: true, ...JSON.parse(fs.readFileSync(SETTINGS, 'utf8')) }; }
  catch { return { login: false, keep: true }; }
})();
function saveSettings() {
  try { fs.writeFileSync(SETTINGS, JSON.stringify(settings)); } catch {}
}

// состояние — словами страницы (renderer.js шлёт tray-state при каждом изменении); пока молчит — дефолт
const st = { on: true, via: '', mode: 'desktop', off: false, liveMac: false, desk: null };
let tray = null;

function setOn(on) {
  st.on = on;
  if (win && !win.isDestroyed()) win.webContents.send('desk', on);
  if (on) showWindow();   // включили — сразу показать, что происходит
  refreshTray();
}

function linkLine() {
  if (!st.on) return 'Связь: выключена';
  return `Связь: ${st.via ? (st.via === 'кабель' ? 'по кабелю' : 'по Wi-Fi') : 'подключение…'}`;
}
function deskLine() {
  if (!st.on) return 'Стол: выключен';
  if (!st.via) return 'Стол: ждёт связи';
  if (st.mode === 'phone') return 'Стол: смотрим экран телефона';
  if (st.liveMac) return 'Стол: идёт на этот Mac';
  if (st.desk === 0) return 'Стол: выключен на телефоне — включаю…';
  return 'Стол: не выведен сюда — включаю…';
}

function refreshTray() {
  if (!tray) return;
  const live = st.on && st.via && !st.off && (st.liveMac || st.mode === 'phone');
  tray.setImage(trayImage(live ? 'on' : 'off'));
  tray.setToolTip(`NaomiPhone — ${linkLine().slice(7)}`);
}

function trayMenu() {
  return Menu.buildFromTemplate([
    { label: 'NaomiPhone', enabled: false },
    { type: 'separator' },
    { label: linkLine(), enabled: false },
    { label: deskLine(), enabled: false },
    { type: 'separator' },
    { label: 'Подключено', type: 'checkbox', checked: st.on, click: (item) => setOn(item.checked) },
    {
      label: 'Экран телефона вместо стола', type: 'checkbox', checked: st.mode === 'phone', enabled: st.on,
      click: (item) => {
        st.mode = item.checked ? 'phone' : 'desktop';
        if (win && !win.isDestroyed()) win.webContents.send('mode', st.mode);
        showWindow();
      },
    },
    { type: 'separator' },
    { label: 'Показать окно', click: showWindow },
    {
      label: 'Переподключиться', enabled: st.on,
      click: () => { if (win && !win.isDestroyed()) win.webContents.send('reconnect'); },
    },
    { type: 'separator' },
    {
      label: 'Держать связь при закрытом окне', type: 'checkbox', checked: settings.keep,
      click: (item) => { settings.keep = item.checked; saveSettings(); },
    },
    {
      label: 'Открывать при входе в Mac', type: 'checkbox', checked: settings.login,
      click: (item) => {
        settings.login = item.checked;
        saveSettings();
        if (process.platform === 'darwin') app.setLoginItemSettings({ openAtLogin: settings.login });
      },
    },
    { type: 'separator' },
    { label: 'Выйти', click: () => app.quit() },
  ]);
}

// страница сообщает состояние: {on, via, mode, off, liveMac, desk} — значок и строки меню
ipcMain.on('tray-state', (_e, s) => {
  Object.assign(st, s);
  via = st.via || via;
  refreshTray();
});

app.whenReady().then(() => {
  awdl.start();
  if (process.platform === 'darwin') app.setLoginItemSettings({ openAtLogin: settings.login });
  createWindow();
  // значок в менюбаре: меню строится заново при каждом открытии — строки статуса всегда свежие
  tray = new Tray(trayImage('off'));
  tray.on('click', () => tray.popUpContextMenu(trayMenu()));
  tray.on('right-click', () => tray.popUpContextMenu(trayMenu()));
  refreshTray();
  // своё меню без «Правка»: ⌘C, ⌘V, ⌘A и прочие клавиши уходят в окно телефона, а не в Electron
  const show = (mode) => win && !win.isDestroyed() && win.webContents.send('mode', mode);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    {
      label: 'Вид',
      submenu: [
        { label: 'Рабочий стол', accelerator: 'Cmd+1', click: () => show('desktop') },
        { label: 'Экран телефона', accelerator: 'Cmd+2', click: () => show('phone') },
        { type: 'separator' },
        { role: 'reload', label: 'Переподключить' },
        { role: 'toggleDevTools' },
      ],
    },
    { role: 'windowMenu' },
  ]));
  const shot = process.env.NAOMI_MIRROR_SHOT;
  if (shot)
    setInterval(() => win && !win.isDestroyed()
      && win.webContents.capturePage().then((img) => fs.writeFileSync(shot, img.toPNG())), 2000);
  const script = process.env.NAOMI_MIRROR_INPUT;
  let played = '';
  if (script)
    setInterval(() => {
      let text = '';
      try { text = fs.readFileSync(script, 'utf8'); } catch { return; }
      if (!text || text === played) return;
      played = text;
      let at = 0;
      for (const step of JSON.parse(text)) {
        at += step.wait || 0;
        // {type: 'windowSize', width, height} — размер окна (проверка формы стола), {type: 'fullscreen', on}
        const e = step.event;
        setTimeout(() => {
          if (!win || win.isDestroyed()) return;
          e.type === 'windowSize' ? win.setContentSize(e.width, e.height)
            : e.type === 'fullscreen' ? win.setFullScreen(!!e.on) : win.webContents.sendInputEvent(e);
        }, at);
      }
    }, 200);
});

// окна нет — приложение не уходит: оно живёт в менюбаре (выход — пункт «Выйти» там или ⌘Q)
app.on('window-all-closed', () => {});
app.on('activate', () => { if (!win || win.isDestroyed() || !win.isVisible()) showWindow(); });
app.on('before-quit', () => { quitting = true; });
app.on('will-quit', () => awdl.set(true, true));
