#!/bin/bash
# naomi-shell-watchdog v3 (29.11.2026):
# 1) UT останавливает (SIGSTOP) приложения не на переднем плане и при гашении экрана —
#    возвращаем процессы naomi-shell из T в работу (раз в 2 с): трансляция стола живёт и при погашенном экране.
# 2) Автозапуск: если naomi-shell не запущен, а сессия Lomiri жива (сокет wayland-0),
#    запускаем через lomiri-app-launch (pid-авторизация Mir), не чаще раза в 20 с.
# 3) Пробуждение в naomi: подсветка 0 → >0 (экран включили); ждём 4 с — Lomiri сама возобновляет
#    приложение переднего плана; если naomi-shell всё ещё в T (была свёрнута в переключатель) —
#    перезапускаем (pkill + lomiri-app-launch): включил экран — сразу оболочка, как у автора.
#    AppMan такой процесс «не управляет» (запущен мимо его модели), поэтому lomiri-app-stop/повторный
#    lomiri-app-launch на живом процессе не фокусируют — только убить и запустить заново.
# Остановить всё (и автозапуск тоже): systemctl --user stop naomi-shell-watchdog
RT="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export XDG_RUNTIME_DIR="$RT"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$RT/bus}"
BR=/sys/class/backlight/panel0-backlight/brightness
LAUNCH_TS=0
PREV_BL=$(cat "$BR" 2>/dev/null || echo 0)
while true; do
    for p in $(pgrep -x naomi-shell 2>/dev/null); do
        st=$(awk '{print $3}' /proc/"$p"/stat 2>/dev/null)
        [ "$st" = "T" ] && kill -CONT "$p" 2>/dev/null
    done
    BL=$(cat "$BR" 2>/dev/null || echo 0)
    if [ "$PREV_BL" = "0" ] && [ "$BL" != "0" ]; then
        sleep 4   # Lomiri возобновляет foreground-приложение сама — не мешаем
        p=$(pgrep -x naomi-shell 2>/dev/null | head -1)
        if [ -n "$p" ] && [ "$(awk '{print $3}' /proc/"$p"/stat 2>/dev/null)" = "T" ]; then
            echo "$(date '+%F %T') экран включён, оболочка была свёрнута — перезапуск" >>/home/phablet/src/popkaphone/naomi-nested.log
            pkill -x naomi-shell
            sleep 2
            lomiri-app-launch naomi-shell >/dev/null 2>&1 &
        fi
    fi
    PREV_BL=$BL
    if ! pgrep -x naomi-shell >/dev/null 2>&1 && [ -S "$RT/wayland-0" ]; then
        now=$(date +%s)
        if [ $((now - LAUNCH_TS)) -ge 20 ]; then
            LAUNCH_TS=$now
            lomiri-app-launch naomi-shell >/dev/null 2>&1 &
        fi
    fi
    sleep 2
done
