# tools/np1 — запуск naomi-shell на Nothing Phone 1 (UT 24.04) поверх Lomiri

Nested-путь: Lomiri остаётся системной оболочкой (click-приложения, индикаторы, maliit
сохраняются), naomi-shell живёт вложенным Wayland-композитором и стримит свой стол
(TCP 127.0.0.1:8478). Полная замена Lomiri (eglfs/shell.service из docs/INSTALL.md) на NP1
не используется — история чёрного экрана, потеря интеграций UT.

## Файлы и куда они ставятся

- `naomi-shell.desktop` → `~/.local/share/applications/` — ярлык; запуск через
  `lomiri-app-launch naomi-shell` (Mir пускает только клиентов с pid-авторизацией).
- `run-nested.sh` → `/home/phablet/src/popkaphone/` — окружение вложенного запуска
  (wayland-0 сессии Lomiri, wayland-egl, без декораций). Путь к бинарю — сборка репо
  `shell/build/app/naomi-shell`.
- `naomi-shell-watchdog.sh` → `~/.local/bin/` + user-сервис `naomi-shell-watchdog.service`:
  1) anti-SIGSTOP — UT останавливает фоновые приложения, watchdog возвращает процесс из T;
  2) автозапуск — если shell не запущен, а сокет `wayland-0` жив, запускает через
  `lomiri-app-launch` (не чаще раза в 20 с). Отключить всё:
  `systemctl --user stop naomi-shell-watchdog`.
- `naomi-kimi` → `~/.local/bin/` — запускалка Kimi на столе (docs/KIMI.md): `exec naomi-web
  --app https://www.kimi.com --name Kimi`. Плитка KIMI в меню N запускает её
  (`naomiApps.run("kimi", …, freeze=false)`).

## Android (WayDroid) во вложенном режиме

Сессия WayDroid привязана к Wayland-дисплею при старте и не перепривязывается. Служба
`waydroid-session.service` с `WAYLAND_DISPLAY=wayland-0` выводит окна Android в Lomiri — стол
их не видит (щелчок по приложению в «03 ANDROID» зависал на «ОТКРЫВАЕТСЯ», а приложение
открывалось на экране Lomiri). Поэтому автозапуск сессии выключен, а 28 ноября 2026 меры усилены — простого disable
оказалось мало: системный таймер `waydroid-watchdog.timer` (эпохи Lomiri, скрипт
`/usr/local/bin/waydroid-watchdog.sh` v4) периодически делал `systemctl --user start
waydroid-session.service` (а в ветке «вылечения» готов рестартовать контейнер), и чужая
сессия возвращалась. Сделано:

```
sudo systemctl disable --now waydroid-watchdog.timer        # сторож старой схемы убран
systemctl --user stop waydroid-session.service
mv ~/.config/systemd/user/waydroid-session.service{,.off}   # mask не срабатывал — файл на месте
systemctl --user daemon-reload
```

Вернуть старую схему (Android в Lomiri): переименовать `.off` обратно и
`sudo systemctl enable --now waydroid-watchdog.timer`, зная, что тогда стол окна не увидит.

Сессию теперь запускает сама оболочка при первом щелчке по приложению
(`AndroidApps::startSession` с `WAYLAND_DISPLAY=wayland-naomi` — сокет стола; контейнер
поднимает системная служба `waydroid-container.service`, она включена). Первый запуск после
старта оболочки — секунды; в меню видно «ANDROID ВКЛЮЧАЕТСЯ». Службу оболочки остановили —
сессия умрёт с ней (дочерний процесс), контейнер останется. Если когда-нибудь понадобится
Android из Lomiri — запустить сессию вручную с `WAYLAND_DISPLAY=wayland-0`, зная, что тогда
стол её не увидит.

Кнопка магазина в шильдике «03 ANDROID» — Aurora Store (`com.aurora.store`): на телефоне
microG, Google Play нет.

## Экраны стола

Список «Экраны» (монитор системы) живёт в `~/.config/naomi/shell.conf` (`screens/known`,
`screens/order`): id появляются при подключении зрителей и помнятся. Хвосты тестов
(Sandbox/screen) и старого «Планшета» вычищены 28 ноября 2026; добавлен `monitor`
(«Монитор» 1920×1080) — строка-заготовка под внешний монитор: зритель, объявивший экран
с id `monitor`, оживит её. Чистить/править — при остановленной оболочке (shell.conf пишется
на выходе).

## Зависимости на телефоне

`qml6-module-qt5compat-graphicaleffects`, шрифты в `~/.local/share/fonts/naomi`,
naomid (см. shell/naomid), TLS-фикс UT (GLIBC_TUNABLES static_tls=8192 — уже в сессии).
