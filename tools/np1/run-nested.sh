#!/bin/bash
# Запуск naomi-shell вложенно под Lomiri на Nothing Phone 1 (UT 24.04).
# Ставится на телефон как /home/phablet/src/popkaphone/run-nested.sh,
# вызывается из ~/.local/share/applications/naomi-shell.desktop (X-Lomiri-Touch).
export HOME=/home/phablet
export XDG_RUNTIME_DIR=/run/user/32011
export WAYLAND_DISPLAY=wayland-0
export QT_QPA_PLATFORM="wayland-egl;wayland"
export QT_WAYLAND_DISABLE_WINDOWDECORATION=1
export QT_QPA_GENERIC_PLUGINS=""
export NAOMI_GPU_PRIORITY=0
# NP1 nested: панелью владеет Lomiri (repowerd), а не оболочка — свой таймер сна у неё выключаем (иначе оболочка
# «гасила экран» сама, в своём состоянии оставалась выключенной после пробуждения Lomiri: часы главного замирали,
# и она писала подсветку 0 поверх решений системы)
export NAOMI_SCREEN_TIMEOUT=0
exec /home/phablet/src/popkaphone/shell/build/app/naomi-shell >>/home/phablet/src/popkaphone/naomi-nested.log 2>&1
