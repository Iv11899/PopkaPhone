#!/usr/bin/env python3
"""НаомиФон — ретранслятор стола для Android TV / планшета (замена naomi-dock с Pi, запуск на самом телефоне).

Телефон 127.0.0.1:8478 (stream_protocol.h)  <──  naomi-relay  ──►  TLS 1.3, порты 8490/8491/8492 (pi/dock/tablet.h)
                                                                приложение NaomiTablet.apk (планшет / Android TV)

Ретранслятор — «зритель» телефона с экранами «tv» (Телевизор) и «projector» (Проектор), как приставка Pi: кадры HEVC отдаёт
подключённым приложениям без пересжатия, их касания превращает в мышь стола, телевизор умеет будить (Launch
дежурному на 8492, Wake-on-LAN по запомненному MAC).

Ключи и состояние — в ~/.local/share/naomi/relay/ (cert.pem, key.pem, token.tv, token.projector, tv/mac, state.json).
Порты слушаются только на адресе Wi-Fi домашней сети и 127.0.0.1 (никогда не 0.0.0.0); сменился адрес — перепривязка.
"""

import json
import os
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time

# ── протокол телефона (shell/stream/stream_protocol.h) ───────────────────────
P_PORT = 8478
P_PING, P_TOUCH, P_SCROLL, P_KEYFRAME, P_POINTER = 10, 11, 12, 14, 18
P_JOIN, P_INPUT, P_DESKSIZE, P_WANT, P_TICK, P_WAKE, P_SCREENS = 19, 21, 22, 23, 24, 30, 38
# телефон → зритель
S_HELLO, S_VIDEO, S_PONG, S_SWITCH, S_AWAY = 1, 2, 3, 9, 27
S_SCREEN, S_CURSOR, S_SCREENS_LIGHT, S_SHOW, S_CURSORAT, S_WALLPAPER, S_SCREENWAKE = 32, 34, 42, 39, 40, 41, 46

# ── протокол приложения (pi/dock/tablet.h, tablet/src/.../Link.java) ─────────
T_PORT_TABLET, T_PORT_TV, T_PORT_TV_AGENT = 8490, 8491, 8492
T_HELLO, T_VIDEO, T_PONG, T_CURSOR, T_CURSOR_IMAGE = 1, 2, 3, 4, 5
T_SPLASH, T_WALLPAPER, T_LIGHT, T_LEAVE, T_LAUNCH = 6, 7, 8, 9, 20
# приложение → ретранслятор
T_AUTH, T_PING, T_POINTER, T_SCROLL, T_KEYFRAME, T_VIEW, T_WAKE, T_SCREEN = 10, 11, 12, 13, 14, 15, 16, 17

RELAY_DIR = os.path.expanduser("~/.local/share/naomi/relay")
STATE_FILE = os.path.join(RELAY_DIR, "state.json")
TV_MAC_FILE = os.path.join(RELAY_DIR, "tv", "mac")

MAX_FRAMES = 6                 # очередь кадров клиента (pi/dock/tablet.cpp: kMaxFrames)
MAX_FRAME_BYTES = 3 << 20      # и не больше 3 МБ
CLIENT_SILENT_S = 3.0          # молчит — отключить (у приложения пинг раз в 0,5 с)
HANDSHAKE_S = 3.0              # TLS + ключ — не дольше
TV_WAKE_S = 45.0               # столько будим телевизор (pi/dock/main.cpp: kTvWakeUs)
KEYFRAME_MIN_S = 0.5           # просьба опорного кадра телефону — не чаще

DESK_W, DESK_H, DESK_SCALE = 1280, 720, 1875   # форма стола, когда главный — наш экран (16:9, кадр 2400×1350)


def mono_us():
    return time.monotonic_ns() // 1000


def msg(mtype, body=b""):
    return struct.pack("<IB", 4 if body is None else 1 + len(body), mtype) + body


def log(text):
    print(time.strftime("%H:%M:%S"), text, flush=True)


# Курсор по умолчанию (приложение без CursorImage курсор не рисует): стрелка 24×24 ARGB, острие (2, 2)
def default_cursor_image():
    n = 24
    shape = [  # строки стрелки: '#' — заливка
        "#", "##", "###", "####", "#####", "######", "#######", "########",
        "#########", "##########", "###########", "############", "#############",
        "##############", "###############", "################", "#########",
        "#####", "#### ####", "###  ####", "##    ####", "#     ####", "      ####", "       ##",
    ]
    px = []
    for y in range(n):
        row = shape[y] if y < len(shape) else ""
        for x in range(n):
            inside = x < len(row)
            edge = (not inside and x > 0 and x - 1 < len(row)) or \
                   (inside and (x + 1 >= len(row) or y + 1 >= len(shape) or x + 1 >= len(shape[y + 1])))
            px.append(0xFFFFFFFF if inside else (0xFF000000 if edge else 0))
    body = struct.pack("<HHH", n, 2, 2) + struct.pack("<%dI" % (n * n), *px)
    return msg(T_CURSOR_IMAGE, body)


CURSOR_IMAGE_MSG = default_cursor_image()


class Client:
    """Одно подключение приложения (планшет, экран ТВ или дежурный ТВ)."""

    def __init__(self, relay, sock, addr, role):
        self.relay, self.sock, self.addr, self.role = relay, sock, addr, role
        self.name = addr[0]
        self.screen_id = {"projector": "projector", "tv": "tv"}.get(role)   # у дежурного экрана нет
        self.ctrl = []               # Hello, Pong, курсор — вперёд кадров (как m_ctrl в tablet.cpp)
        self.frames = []
        self.frame_bytes = 0
        self.lock = threading.Lock()
        self.event = threading.Event()
        self.alive = True
        self.last_in = mono_us()
        self.wait_key = True
        self.key_asked = 0
        self.told_desk = False        # ему показывали стол (Hello desk:1) — снятие: Leave
        self.said_hello = None
        self.wall_hash = ""
        self.got_screen = False
        self.scroll_gesture = False
        self.w = self.h = 0

    def send(self, data):
        with self.lock:
            if not self.alive:
                return
            self.ctrl.append(data)
        self.event.set()

    def drop(self, why):
        if not self.alive:
            return
        self.alive = False
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass
        self.event.set()
        log(f"{self.role} {self.name}: {why} — отключён")
        self.relay.client_gone(self)

    def sender(self):
        while self.alive:
            self.event.wait(0.5)
            self.event.clear()
            while True:
                with self.lock:
                    if self.ctrl:
                        data = self.ctrl.pop(0)
                    elif self.frames:
                        data = self.frames.pop(0)
                        self.frame_bytes -= len(data)
                    else:
                        data = None
                if data is None:
                    break
                try:
                    self.sock.sendall(data)
                except OSError:
                    self.drop("не отправить")
                    return

    def frame(self, data, key):
        """Кадр от телефона (уже в формате приложения). Очередь переполнена — ждём опорный."""
        with self.lock:
            if not self.alive:
                return
            if self.wait_key and not key:
                return
            if len(self.frames) >= MAX_FRAMES or self.frame_bytes > MAX_FRAME_BYTES:
                self.frames.clear()
                self.frame_bytes = 0
                if not key:
                    self.wait_key = True
                    self.relay.ask_keyframe(self)
                    return
            self.wait_key = False
            self.frames.append(data)
            self.frame_bytes += len(data)
        self.event.set()


class PhoneLink:
    """Соединение с телефоном (127.0.0.1:8478) — зритель с экранами tv/projector."""

    def __init__(self, relay):
        self.relay = relay
        self.sock = None
        self.wlock = threading.Lock()
        self.buf = b""
        self.streaming = False
        self.parked = False
        self.hello = {}
        self.show = {"live": [], "main": "", "desk": 0}
        self.screen_cfg = {}
        self.wall_hash = ""
        self.wall_body = b""
        self.ticket = struct.unpack("<Q", os.urandom(8))[0]
        self.seq = 0
        self.last_ping = 0
        self.last_tick = 0
        self.tick_value = 0

    def send(self, mtype, body=b""):
        with self.wlock:
            if self.sock:
                try:
                    self.sock.sendall(msg(mtype, body))
                except OSError:
                    pass

    def send_input(self, inner, body=b""):
        self.seq = (self.seq + 1) & 0xFFFFFFFF
        self.send(P_INPUT, struct.pack("<IB", self.seq, inner) + body)

    def screens_json(self):
        screens = []
        for sid, st in self.relay.screens_state().items():
            e = {"id": sid, "name": st["name"], "kind": st["kind"], "w": st["w"], "h": st["h"]}
            if st.get("wake"):
                e["wake"] = 1
            if st.get("light"):
                e["light"] = 1
            screens.append(e)
        return json.dumps({"viewer": "relay", "input": 1, "wall": self.wall_hash,
                           "screens": screens}, separators=(",", ":")).encode()

    def connect(self):
        sock = socket.create_connection(("127.0.0.1", P_PORT), timeout=3)
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        sock.settimeout(1.0)
        with self.wlock:
            self.sock = sock
        self.buf = b""
        self.streaming = False
        self.parked = False
        self.send(P_JOIN, struct.pack("<QB", self.ticket, 1))
        self.send(P_SCREENS, self.screens_json())
        self.send(P_WANT, json.dumps({"codec": "hevc", "fps": 60, "encodeFps": 60}).encode())
        self.send_input(16, b"relay")                 # Viewer
        self.send_input(17, b"\x01")                   # Mode: рабочий стол
        self.last_ping = self.last_tick = mono_us()
        log("телефон: подключён")

    def close(self):
        with self.wlock:
            s, self.sock = self.sock, None
        if s:
            try:
                s.close()
            except OSError:
                pass

    def run(self):
        while True:
            try:
                self.connect()
                self.loop()
            except (OSError, ConnectionError) as e:
                log(f"телефон: связь оборвалась ({e})")
            finally:
                was = self.streaming
                self.close()
                self.streaming = False
                if was:
                    self.relay.phone_gone()
            time.sleep(2)

    def loop(self):
        while True:
            now = mono_us()
            ping_every = 30_000_000 if self.parked else 500_000
            if now - self.last_ping >= ping_every:
                self.send(P_PING, struct.pack("<Q", now))
                self.last_ping = now
            if (self.streaming and self.relay.wants_frames()
                    and self.show.get("main") in ("tv", "projector") and now - self.last_tick >= 16_666):
                self.tick_value += 1
                self.send(P_TICK, struct.pack("<Q", self.tick_value))
                self.last_tick = now
            self.relay.tv_wake_tick()
            sock = self.sock
            if sock is None:
                raise ConnectionError("переподключение")
            try:
                chunk = sock.recv(1 << 16)
            except socket.timeout:
                continue
            if not chunk:
                raise ConnectionError("поток закрыт")
            self.buf += chunk
            self.buf = self.parse(self.buf)

    def parse(self, buf):
        while len(buf) >= 5:
            ln = struct.unpack_from("<I", buf, 0)[0]
            if ln < 1 or ln > (64 << 20):
                raise ConnectionError("сообщение не по протоколу")
            if len(buf) < 4 + ln:
                break
            mtype, body = buf[4], buf[5:4 + ln]
            self.handle(mtype, body)
            buf = buf[4 + ln:]
        return buf

    def handle(self, mtype, body):
        r = self.relay
        if mtype == S_HELLO:
            try:
                self.hello = json.loads(body.decode())
            except (ValueError, UnicodeDecodeError):
                self.hello = {}
            self.streaming = True
            self.parked = False
            log(f"телефон: Hello — стол {self.hello.get('width')}×{self.hello.get('height')}, gen {self.hello.get('gen')}")
            r.hello_changed()
        elif mtype == S_VIDEO and len(body) >= 17:
            r.video(body)
        elif mtype == S_SWITCH and body:
            if body[0]:
                log("телефон: трансляция включилась — переподключение")
                self.close()
            else:
                self.parked = True
                self.streaming = False
                log("телефон: трансляция выключена, путь тихий")
                r.hello_changed()
        elif mtype == S_SHOW:
            try:
                show = json.loads(body.decode())
            except (ValueError, UnicodeDecodeError):
                return
            if show != self.show:
                self.show = show
                log(f"телефон: стол показывают {show.get('live')}, главный — {show.get('main') or 'нет'}")
                r.show_changed()
        elif mtype == S_SCREEN:
            try:
                self.screen_cfg = json.loads(body.decode())
            except (ValueError, UnicodeDecodeError):
                pass
            r.splash_changed()
        elif mtype == S_WALLPAPER and len(body) >= 16:
            self.wall_hash = body[:16].split(b"\0")[0].decode("ascii", "replace")
            self.wall_body = body
            r.wallpaper_changed()
        elif mtype == S_SCREENS_LIGHT:
            try:
                j = json.loads(body.decode())
                r.screen_light(str(j.get("id")), bool(j.get("auto", 1)), int(j.get("level", 60)))
            except (ValueError, UnicodeDecodeError):
                pass
        elif mtype == S_CURSORAT and len(body) >= 9:
            r.cursor(body)                      # тот же формат, что Cursor у приложения
        elif mtype == S_SCREENWAKE:
            try:
                j = json.loads(body.decode())
            except (ValueError, UnicodeDecodeError):
                return
            if str(j.get("id")) == "tv":
                if int(j.get("on", 1)):
                    log("телефон: просит включить телевизор")
                    r.tv_wake_start()
                else:
                    r.tv_wake_stop()


class Relay:
    def __init__(self):
        os.makedirs(RELAY_DIR, exist_ok=True)
        os.makedirs(os.path.join(RELAY_DIR, "tv"), exist_ok=True)
        self.ensure_keys()
        self.clients = []
        self.clock = threading.Lock()
        self.phone = PhoneLink(self)
        self.listeners = {}          # (port, ip) -> socket
        self.bound_ips = set()
        self.state = self.load_state()
        if self.state.pop("_dirty", None):
            self.save_state()
        self.tv_wake_until = 0
        self.tv_launch_next = 0
        self.tv_wol_next = 0
        self.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.tls.minimum_version = ssl.TLSVersion.TLSv1_3
        self.tls.load_cert_chain(os.path.join(RELAY_DIR, "cert.pem"), os.path.join(RELAY_DIR, "key.pem"))
        self.tokens = {"projector": self.read_token("projector"), "tv": self.read_token("tv")}

    # ── ключи и состояние ────────────────────────────────────────────────────
    def ensure_keys(self):
        cert, key = (os.path.join(RELAY_DIR, f) for f in ("cert.pem", "key.pem"))
        if not (os.path.exists(cert) and os.path.exists(key)):
            subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt",
                            "ec_paramgen_curve:prime256v1", "-nodes", "-days", "36500", "-subj", "/CN=naomi-phone",
                            "-keyout", key, "-out", cert], check=True, capture_output=True)
            os.chmod(key, 0o600)
            log("сертификат ретранслятора создан")
        for who in ("projector", "tv"):
            t = os.path.join(RELAY_DIR, f"token.{who}")
            if not os.path.exists(t):
                with open(t, "w") as f:
                    f.write(os.urandom(32).hex())
                os.chmod(t, 0o600)
                log(f"ключ {who} создан")

    def read_token(self, who):
        with open(os.path.join(RELAY_DIR, f"token.{who}")) as f:
            return bytes.fromhex(f.read().strip())

    def fingerprint(self):
        out = subprocess.run(["openssl", "x509", "-in", os.path.join(RELAY_DIR, "cert.pem"),
                              "-noout", "-fingerprint", "-sha256"], check=True, capture_output=True, text=True)
        return out.stdout.split("=", 1)[1].strip()

    def load_state(self):
        try:
            with open(STATE_FILE) as f:
                st = json.load(f)
        except (OSError, ValueError):
            st = {}
        st.setdefault("screens", {
            "tv": {"name": "Телевизор", "kind": "tv", "wake": 1, "w": 1920, "h": 1080},
            "projector": {"name": "Проектор", "kind": "tv", "w": 1920, "h": 1080},
        })
        if "tablet" in st["screens"]:   # переименование прошлой версии
            st["screens"]["projector"] = {"name": "Проектор", "kind": "tv",
                                          "w": st["screens"]["tablet"].get("w", 1920),
                                          "h": st["screens"]["tablet"].get("h", 1080)}
            del st["screens"]["tablet"]
            st["_dirty"] = True
        return st

    def save_state(self):
        tmp = STATE_FILE + ".new"
        with open(tmp, "w") as f:
            json.dump(self.state, f)
        os.replace(tmp, STATE_FILE)

    def screens_state(self):
        return self.state["screens"]

    # ── клиенты ──────────────────────────────────────────────────────────────
    def clients_of(self, *roles):
        with self.clock:
            return [c for c in self.clients if c.role in roles and c.alive]

    def wants_frames(self):
        return any(c.screen_id in self.phone.show.get("live", []) for c in self.clients_of("projector", "tv"))

    def client_gone(self, c):
        with self.clock:
            if c in self.clients:
                self.clients.remove(c)
        if c.role in ("tv", "projector"):
            # экран отключился — телефону скажем, когда переотправим Screens (по таймеру привязки не надо:
            # размеры запомнены в state, экран в «Экранах» останется «спит»)
            pass
        if c.role == "tv":
            self.tv_wake_until = 0

    def ask_keyframe(self, c):
        now = mono_us()
        if now - c.key_asked >= KEYFRAME_MIN_S * 1_000_000:
            c.key_asked = now
            self.phone.send_input(P_KEYFRAME)

    # ── события от телефона ──────────────────────────────────────────────────
    def hello_json(self, c):
        live = c.screen_id in self.phone.show.get("live", [])
        if self.phone.streaming and live and self.phone.show.get("desk", 1):
            h = self.phone.hello
            return json.dumps({"desk": 1, "width": h.get("width", 2400), "height": h.get("height", 1350),
                               "codec": "hevc", "gen": h.get("gen", 0)}, separators=(",", ":"))
        return '{"desk":0}'

    def hello_changed(self):
        for c in self.clients_of("projector", "tv"):
            self.hello_to(c)

    def hello_to(self, c):
        j = self.hello_json(c)
        if j == c.said_hello:
            return
        live = '"desk":1' in j
        if live:
            with c.lock:                        # новый сеанс декодера: кадры прежнего потока не годятся
                c.frames.clear()
                c.frame_bytes = 0
            c.wait_key = True
            self.ask_keyframe(c)
        if c.told_desk and not live and c.role == "tv":
            c.send(msg(T_LEAVE))                # стол сняли — приложение ТВ уходит с экрана
            c.told_desk = False
        c.said_hello = j
        c.send(msg(T_HELLO, j.encode()))
        if live:
            c.told_desk = True

    def show_changed(self):
        for c in self.clients_of("projector", "tv"):
            self.hello_to(c)
        # главный — наш экран: форма стола — наша
        if self.phone.show.get("main") in ("tv", "projector"):
            self.phone.send(P_DESKSIZE, struct.pack("<HHH", DESK_H, DESK_W, DESK_SCALE)
                            + self.phone.show["main"].encode())

    def video(self, body):
        # тело Video приложения: u64 захват (часы телефона), i64 часы ретранслятора (0 — часы не сверены), флаги, HEVC
        data = msg(T_VIDEO, body[:8] + b"\0" * 8 + body[16:])
        key = bool(body[16] & 1)
        for c in self.clients_of("projector", "tv"):
            if c.screen_id in self.phone.show.get("live", []):
                c.frame(data, key)

    def splash_changed(self):
        cfg = self.phone.screen_cfg
        if not cfg:
            return
        j = json.dumps({"clock": cfg.get("clock", 1), "clockX": cfg.get("clockX", 500),
                        "clockY": cfg.get("clockY", 500), "width": cfg.get("width", DESK_W)},
                       separators=(",", ":")).encode()
        for c in self.clients_of("projector", "tv"):
            c.send(msg(T_SPLASH, j))

    def wallpaper_changed(self):
        for c in self.clients_of("projector", "tv"):
            if c.wall_hash != self.phone.wall_hash:
                c.send(msg(T_WALLPAPER, self.phone.wall_body))
                c.wall_hash = self.phone.wall_hash

    def screen_light(self, sid, auto, level):
        for c in self.clients_of("projector", "tv"):
            if c.screen_id == sid:
                c.send(msg(T_LIGHT, bytes([1 if auto else 0, max(1, min(100, level))])))

    def cursor(self, body):
        for c in self.clients_of("projector", "tv"):
            if c.screen_id in self.phone.show.get("live", []):
                c.send(msg(T_CURSOR, body))

    def phone_gone(self):
        for c in self.clients_of("projector", "tv"):
            c.said_hello = None
            self.hello_to(c)

    # ── включение телевизора (ScreenWake от телефона) ────────────────────────
    def tv_wake_start(self):
        self.tv_wake_until = time.monotonic() + TV_WAKE_S
        self.tv_launch_next = self.tv_wol_next = 0

    def tv_wake_stop(self):
        if self.tv_wake_until:
            log("ТВ: включать уже не надо")
        self.tv_wake_until = 0

    def tv_wake_tick(self):
        if not self.tv_wake_until:
            return
        now = time.monotonic()
        if self.clients_of("tv") or now > self.tv_wake_until:
            self.tv_wake_until = 0
            return
        if self.clients_of("tv_agent"):
            if now >= self.tv_launch_next:
                self.tv_launch_next = now + 3
                for a in self.clients_of("tv_agent"):
                    a.send(msg(T_LAUNCH))
                log("ТВ: дежурному — Launch")
        elif now >= self.tv_wol_next:
            self.tv_wol_next = now + 1
            mac = self.tv_mac()
            if mac:
                self.wol(mac)
                log("ТВ: Wake-on-LAN")
            else:
                log("ТВ: дежурного нет и MAC неизвестен (телевизор ещё не подключался)")
                self.tv_wake_until = 0

    def tv_mac(self):
        try:
            with open(TV_MAC_FILE) as f:
                return f.read().strip()
        except OSError:
            return ""

    def learn_tv_mac(self, ip):
        try:
            with open("/proc/net/arp") as f:
                for line in f.readlines()[1:]:
                    parts = line.split()
                    if len(parts) >= 4 and parts[0] == ip and parts[3] != "00:00:00:00:00:00":
                        os.makedirs(os.path.dirname(TV_MAC_FILE), exist_ok=True)
                        with open(TV_MAC_FILE, "w") as f:
                            f.write(parts[3])
                        log(f"ТВ: запомнил MAC {parts[3]} ({ip})")
                        return
        except OSError:
            pass

    @staticmethod
    def wol(mac):
        raw = bytes.fromhex(mac.replace(":", ""))
        packet = b"\xff" * 6 + raw * 16
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        try:
            s.sendto(packet, ("255.255.255.255", 9))
        finally:
            s.close()

    # ── сообщения от приложения ──────────────────────────────────────────────
    def from_client(self, c, mtype, body):
        if mtype == T_PING and len(body) >= 8:
            c.send(msg(T_PONG, body[:8] + struct.pack("<q", mono_us())))
        elif mtype == T_KEYFRAME:
            c.wait_key = True
            self.ask_keyframe(c)
        elif mtype == T_VIEW and len(body) >= 4:
            pass                                        # размер картинки на экране (масштаб курсора) — не ведём
        elif mtype == T_WAKE:
            sid = c.screen_id or "tv"
            log(f"{c.name}: «стол сюда» ({sid})")
            self.phone.send(P_WAKE, sid.encode())
        elif mtype == T_SCREEN and len(body) >= 20:
            w, h = struct.unpack_from("<HH", body, 0)
            c.w, c.h = w, h
            whash = body[4:20].split(b"\0")[0].decode("ascii", "replace")
            c.wall_hash = whash
            c.got_screen = True
            if c.screen_id:
                st = self.state["screens"].setdefault(c.screen_id, {})
                if st.get("w") != w or st.get("h") != h:
                    st.update({"w": w, "h": h})
                    self.save_state()
                self.phone.send(P_SCREENS, self.phone.screens_json())
                log(f"{c.name}: экран {w}×{h}")
            if self.phone.wall_body and whash != self.phone.wall_hash:
                c.send(msg(T_WALLPAPER, self.phone.wall_body))
                c.wall_hash = self.phone.wall_hash
        elif mtype == T_POINTER and len(body) >= 17:
            self.phone.send_input(P_POINTER, body[:9])  # u8 кнопки, f32 x, f32 y (время касания телефону не нужно)
        elif mtype == T_SCROLL and len(body) >= 25:
            x, y, dx, dy = struct.unpack_from("<ffff", body, 0)
            fingers = body[16]
            if fingers and not c.scroll_gesture:
                phase = 0                               # начало жеста
            elif fingers:
                phase = 1                               # ведёт
            else:
                phase = 2                               # конец (дальше инерция)
            c.scroll_gesture = bool(fingers)
            self.phone.send_input(P_SCROLL, struct.pack("<ffffB", x, y, -dx, -dy, phase))

    # ── приём подключений ────────────────────────────────────────────────────
    @staticmethod
    def lan_ips():
        ips = []
        try:
            out = subprocess.run(["ip", "-4", "-o", "addr", "show", "scope", "global"],
                                 capture_output=True, text=True).stdout
            for line in out.splitlines():
                parts = line.split()
                if len(parts) >= 4 and parts[1] not in ("lo", "tailscale0"):
                    ips.append(parts[3].split("/")[0])
        except OSError:
            pass
        return sorted(set(ips))

    def bind_all(self):
        want = {"127.0.0.1"} | set(self.lan_ips())
        if want == self.bound_ips and self.listeners:
            return
        for (port, ip), s in list(self.listeners.items()):
            if ip not in want:
                try:
                    s.close()
                except OSError:
                    pass
                del self.listeners[(port, ip)]
                log(f"порт {port} на {ip} закрыт (адрес ушёл)")
        bound = {ip for (_, ip) in self.listeners}
        for ip in want - bound:
            for port in (T_PORT_TABLET, T_PORT_TV, T_PORT_TV_AGENT):
                s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                try:
                    s.bind((ip, port))
                    s.listen(4)
                    s.settimeout(1.0)
                except OSError as e:
                    log(f"порт {port} на {ip} не открыть ({e})")
                    s.close()
                    continue
                self.listeners[(port, ip)] = s
                threading.Thread(target=self.accept_loop, args=(s, port), daemon=True).start()
                log(f"жду на {ip}:{port}")
        self.bound_ips = want

    def accept_loop(self, listen_sock, port):
        role = {T_PORT_TABLET: "projector", T_PORT_TV: "tv", T_PORT_TV_AGENT: "tv_agent"}[port]
        while True:
            try:
                conn, addr = listen_sock.accept()
            except socket.timeout:
                try:
                    gone = self.listeners.get((port, listen_sock.getsockname()[0])) is not listen_sock
                except OSError:
                    gone = True
                if gone:
                    return                            # сокет закрыт при перепривязке
                continue
            except OSError:
                return
            threading.Thread(target=self.handshake, args=(conn, addr, role), daemon=True).start()

    def handshake(self, conn, addr, role):
        conn.settimeout(HANDSHAKE_S)
        deadline = time.monotonic() + HANDSHAKE_S
        try:
            tls_conn = self.tls.wrap_socket(conn, server_side=True)
            head = self.read_exact(tls_conn, 5, deadline)
            if not head:
                raise ConnectionError("пусто")
            ln = struct.unpack_from("<I", head, 0)[0]
            if ln < 33 or ln > 1024 or head[4] != T_AUTH:
                raise ConnectionError("первое слово — не ключ")
            body = self.read_exact(tls_conn, ln - 1, deadline)
            if body is None or len(body) != ln - 1:
                raise ConnectionError("ключ не договорён")
            want = "projector" if role == "projector" else "tv"
            token = body[:32]
            diff = 0
            for a, b in zip(token, self.tokens[want]):
                diff |= a ^ b
            if diff:
                raise ConnectionError("чужой ключ")
            name = body[32:].decode("utf-8", "replace") or addr[0]
        except (ssl.SSLError, OSError, ConnectionError) as e:
            log(f"{role} {addr[0]}: {e} — закрыто")
            try:
                conn.close()
            except OSError:
                pass
            return
        c = Client(self, tls_conn, addr, role)
        c.name = f"{name} ({addr[0]})"
        # один клиент на роль: новый сменяет старого
        for old in self.clients_of(role):
            old.drop("пришёл новый")
        with self.clock:
            self.clients.append(c)
        tls_conn.settimeout(1.0)
        c.sock = tls_conn
        threading.Thread(target=c.sender, daemon=True).start()
        log(f"{role} {c.name}: подключён")
        if role == "tv_agent":
            self.learn_tv_mac(addr[0])
        else:
            c.send(CURSOR_IMAGE_MSG)
            self.splash_to(c)
            self.hello_to(c)
        self.reader(c)

    def splash_to(self, c):
        cfg = self.phone.screen_cfg
        if cfg:
            j = json.dumps({"clock": cfg.get("clock", 1), "clockX": cfg.get("clockX", 500),
                            "clockY": cfg.get("clockY", 500), "width": cfg.get("width", DESK_W)},
                           separators=(",", ":")).encode()
            c.send(msg(T_SPLASH, j))

    @staticmethod
    def read_exact(sock, n, deadline=None):
        buf = b""
        while len(buf) < n:
            if deadline and time.monotonic() > deadline:
                return None
            try:
                chunk = sock.recv(n - len(buf))
            except socket.timeout:
                continue
            if not chunk:
                return None
            buf += chunk
        return buf

    def reader(self, c):
        buf = b""
        while c.alive:
            try:
                chunk = c.sock.recv(16384)
                if not chunk:
                    break
            except socket.timeout:
                if mono_us() - c.last_in > CLIENT_SILENT_S * 1_000_000:
                    c.drop("молчит 3 с")
                    return
                continue
            except (ssl.SSLError, OSError):
                break
            c.last_in = mono_us()
            buf += chunk
            while len(buf) >= 5:
                ln = struct.unpack_from("<I", buf, 0)[0]
                if ln < 1 or ln > (1 << 20):
                    c.drop("сообщение не по протоколу")
                    return
                if len(buf) < 4 + ln:
                    break
                self.from_client(c, buf[4], buf[5:4 + ln])
                buf = buf[4 + ln:]
        c.drop("связь закрыта")

    # ── главный цикл ─────────────────────────────────────────────────────────
    def run(self):
        threading.Thread(target=self.phone.run, daemon=True).start()
        self.bind_all()
        log(f"ретранслятор запущен (ключи — {RELAY_DIR})")
        while True:
            time.sleep(15)
            self.bind_all()                           # адрес Wi-Fi мог смениться


if __name__ == "__main__":
    if "--fingerprint" in sys.argv:                   # для сопряжения: отпечаток, ключи и адреса (wlan — первыми)
        r = Relay.__new__(Relay)
        Relay.ensure_keys(r)
        print("fingerprint=" + subprocess.run(
            ["openssl", "x509", "-in", os.path.join(RELAY_DIR, "cert.pem"), "-noout", "-fingerprint", "-sha256"],
            check=True, capture_output=True, text=True).stdout.split("=", 1)[1].strip())
        print("token_tv=" + open(os.path.join(RELAY_DIR, "token.tv")).read().strip())
        print("token_projector=" + open(os.path.join(RELAY_DIR, "token.projector")).read().strip())
        wlan, other = [], []
        out = subprocess.run(["ip", "-4", "-o", "addr", "show", "scope", "global"],
                             capture_output=True, text=True).stdout
        for line in out.splitlines():
            parts = line.split()
            if len(parts) >= 4 and parts[1] not in ("lo", "tailscale0"):
                (wlan if parts[1].startswith("wlan") else other).append(parts[3].split("/")[0])
        print("addrs=" + " ".join(wlan + other))
        sys.exit(0)
    Relay().run()
