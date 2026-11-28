// НаомиФон — корень: Wayland-композитор. Программы — отдельные процессы (клиенты Wayland на сокете
// naomiWaylandSocket); их окна оболочка (ShellView.qml) показывает в своём единственном окне на экране.
// Ввод текста в программы — протоколы text-input: клавиатура оболочки (Keyboard.qml) печатает в окно
// программы так же, как в свои поля.
import QtQuick
import QtQuick.Window
import QtWayland.Compositor
import QtWayland.Compositor.XdgShell
import Naomi.Ui
import Naomi.Shell

// ShellCompositor — WaylandCompositor Qt с общим буфером обмена оболочки и программ (shell_compositor.h)
ShellCompositor {
    id: compositor
    socketName: naomiWaylandSocket

    WaylandOutput {
        sizeFollowsWindow: true
        window: Window {
            id: win
            visible: true
            visibility: Window.FullScreen   // NP1 nested: без полноэкранного окна UT шлёт SIGSTOP, окно 0x0
            color: Theme.canvas
            // NP1 nested: eglfs-драйвер даёт плотность 2,75 (экран оболочки 393×851 точки, docs/DISPLAY.md), а
            // вложенное окно под Lomiri — плотность 1 (1080×2328 пикселя): всё в 2,75 раза мельче дизайна.
            // Масштаб ставим сами: оболочку — в точки дизайна (393 точки по ширине), растянутую на окно (как
            // QT_SCALE_FACTOR, но только для этого окна — стол и его трансляцию трогать нельзя)
            readonly property bool nested: Screen.devicePixelRatio === 1
            readonly property real designScale: nested ? win.width / 393 : 1
            ShellView {
                id: shell
                width: win.width / win.designScale
                height: win.height / win.designScale
                scale: win.designScale
                transformOrigin: Item.TopLeft
                density: win.nested ? win.designScale : naomiDensity
            }
        }
    }

    XdgShell {
        // окно Android (docs/ANDROID.md) — столу; окно программы стола (браузер) — столу, остальные — экрану телефона
        onToplevelCreated: (toplevel, xdgSurface) => {
            const pid = xdgSurface.surface.client.processId
            if (naomiAndroid.isAndroid(pid))
                naomiAndroid.window(toplevel, xdgSurface)
            else if (naomiApps.onDesk(pid))
                naomiApps.deskWindow(toplevel, xdgSurface)
            else
                shell.addWindow(toplevel, xdgSurface)
        }
    }
    TextInputManager {}
    TextInputManagerV3 {}
    QtTextInputMethodManager {}
}
