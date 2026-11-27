#!/bin/bash
# naomi-shell-watchdog v2 (28.11.2026):
# 1) UT останавливает (SIGSTOP) приложения не на переднем плане и при гашении экрана —
#    возвращаем процессы naomi-shell из T в работу (раз в 2 с).
# 2) Автозапуск: если naomi-shell не запущен, а сессия Lomiri жива (сокет wayland-0),
#    запускаем через lomiri-app-launch (pid-авторизация Mir), не чаще раза в 20 с.
# Остановить всё (и автозапуск тоже): systemctl --user stop naomi-shell-watchdog
RT="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export XDG_RUNTIME_DIR="$RT"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$RT/bus}"
LAUNCH_TS=0
while true; do
    for p in $(pgrep -x naomi-shell 2>/dev/null); do
        st=$(awk '{print $3}' /proc/"$p"/stat 2>/dev/null)
        [ "$st" = "T" ] && kill -CONT "$p" 2>/dev/null
    done
    if ! pgrep -x naomi-shell >/dev/null 2>&1 && [ -S "$RT/wayland-0" ]; then
        now=$(date +%s)
        if [ $((now - LAUNCH_TS)) -ge 20 ]; then
            LAUNCH_TS=$now
            lomiri-app-launch naomi-shell >/dev/null 2>&1 &
        fi
    fi
    sleep 2
done
