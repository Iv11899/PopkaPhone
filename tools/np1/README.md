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

## Зависимости на телефоне

`qml6-module-qt5compat-graphicaleffects`, шрифты в `~/.local/share/fonts/naomi`,
naomid (см. shell/naomid), TLS-фикс UT (GLIBC_TUNABLES static_tls=8192 — уже в сессии).
