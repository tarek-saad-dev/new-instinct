#!/usr/bin/env python3
"""phoned: connects one Android phone over Tailscale and drives it with adb.

The phone joins the owner's private Tailscale network; this container joins the same network in
userspace (no extra privileges, nothing can connect in). adb talks to a local port that is
forwarded through Tailscale to the phone's wireless debugging port.

There is no route here that runs a shell command chosen by the caller: every adb call below has a
fixed shape and validated arguments. Which apps may be opened is decided here as well, so the rule
holds whatever the model asks for.
"""
import base64, hmac, io, ipaddress, json, os, re, shlex, signal, socket, struct, subprocess, threading, time
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from PIL import Image

TOKEN = os.environ.get("PHONE_TOKEN", "")
STATE = Path(os.environ.get("PHONE_STATE", "/state"))
DIRECT = os.environ.get("PHONE_DIRECT") == "1"  # CI only: dial the address without Tailscale
SOCK = str(STATE / "tailscaled.sock")
SCRCPY = os.environ.get("SCRCPY_SERVER", "/opt/phone/scrcpy-server")
SCRCPY_VERSION = "3.3.4"
ENV = {k: v for k, v in os.environ.items() if k != "PHONE_TOKEN"}
MAX_W, MAX_H = 720, 1280

# Money, passwords and the phone's own security. Never opened, read or touched.
LOCKED = re.compile(
    r"bank|instapay|egyptianbanks|vodafone.*cash|vfcash|fawry|paymob|telda|mnzl|khazna|wallet|walletnfcrel|paypal|binance|coinbase|bybit|okx|metamask|trustwallet|"
    r"authenticator|authy|1password|bitwarden|lastpass|dashlane|keepass|nordpass|"
    r"^com\.(cib|nbe|alexbank|qnb|hsbc|adib|aaib|emiratesnbd|banquemisr|bm)\b|^com\.android\.settings$|packageinstaller|permissioncontroller|^com\.tailscale\.", re.I)
LAUNCHER_HINT = re.compile(r"launcher|\.home$|nexuslauncher|trebuchet", re.I)
PACKAGE = re.compile(r"^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$")


class PhoneError(Exception):
    pass


class Config:
    def __init__(self):
        self.file = STATE / "phone.json"
        self.lock = threading.RLock()
        try:
            self.data = json.loads(self.file.read_text())
        except (OSError, ValueError):
            self.data = {}
        self.data.setdefault("allowed", [])

    def save(self, **changes):
        with self.lock:
            self.data.update(changes)
            tmp = self.file.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.data))
            tmp.chmod(0o600)
            tmp.replace(self.file)


# ---------------------------------------------------------------- Tailscale

def ts(*args, timeout=15):
    p = subprocess.run(["tailscale", f"--socket={SOCK}", *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, env=ENV)
    if p.returncode:
        raise PhoneError(p.stderr.decode(errors="replace").strip()[:200] or "tailscale failed")
    return p.stdout.decode()


def ts_status():
    if DIRECT:
        return {"state": "Running", "phones": []}
    try:
        s = json.loads(ts("status", "--json"))
    except (PhoneError, ValueError, subprocess.TimeoutExpired):
        return {"state": "Starting", "phones": []}
    phones = []
    for p in (s.get("Peer") or {}).values():
        if (p.get("OS") or "").lower() == "android":
            ip = next((i for i in p.get("TailscaleIPs") or [] if "." in i), None)
            if ip:
                phones.append({"name": p.get("HostName") or ip, "ip": ip, "online": bool(p.get("Online"))})
    url = s.get("AuthURL") or None
    return {"state": s.get("BackendState"), "authUrl": url if url and url.startswith("https://login.tailscale.com/") else None, "phones": phones}


def ts_login():
    # Returns at once; the link appears in the status and the command ends when the owner approves.
    # Shields up: other machines on the owner's network cannot connect to this container.
    subprocess.Popen(["tailscale", f"--socket={SOCK}", "up", "--hostname=instinct-phone", "--shields-up", "--accept-dns=false", "--accept-routes=false", "--timeout=10m"],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=ENV)
    for _ in range(40):
        s = ts_status()
        if s.get("authUrl") or s["state"] == "Running":
            return s
        time.sleep(0.5)
    raise PhoneError("Tailscale did not answer; try again")


# ---------------------------------------------------------------- port forward

def dial(host, port):
    if DIRECT:
        return socket.create_connection((host, port), 10)
    s = socket.create_connection(("127.0.0.1", 1055), 10)
    s.settimeout(15)
    s.sendall(b"\x05\x01\x00")
    if s.recv(2) != b"\x05\x00":
        raise OSError("socks")
    s.sendall(b"\x05\x01\x00\x01" + socket.inet_aton(host) + struct.pack(">H", port))
    r = b""
    while len(r) < 10:
        c = s.recv(10 - len(r))
        if not c:
            raise OSError("socks closed")
        r += c
    if r[1] != 0:
        raise OSError("phone not reachable")
    s.settimeout(None)
    return s


class Forward:
    """127.0.0.1:<port> -> the phone, one instance per target."""

    def __init__(self, host, port):
        self.target = (host, port)
        self.sock = socket.create_server(("127.0.0.1", 0))
        self.port = self.sock.getsockname()[1]
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            try:
                c, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self.pipe, args=(c,), daemon=True).start()

    def pipe(self, c):
        try:
            u = dial(*self.target)
        except OSError:
            c.close()
            return
        for s in (c, u):
            s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

        def copy(a, b):
            try:
                while d := a.recv(65536):
                    b.sendall(d)
            except OSError:
                pass
            for s in (a, b):
                try:
                    s.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
        t = threading.Thread(target=copy, args=(u, c), daemon=True)
        t.start()
        copy(c, u)
        t.join()
        c.close()
        u.close()

    def close(self):
        # shutdown wakes the accept call; close alone would leave it waiting.
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self.sock.close()


# ---------------------------------------------------------------- phone

def adb(*args, timeout=20, serial=None, binary=False):
    cmd = ["adb", *(["-s", serial] if serial else []), *args]
    try:
        p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT if not binary else subprocess.PIPE, stdin=subprocess.DEVNULL, timeout=timeout, env=ENV)
    except subprocess.TimeoutExpired:
        raise PhoneError("the phone did not answer in time")
    if binary:
        if p.returncode:
            raise PhoneError("the phone is not connected")
        return p.stdout
    out = p.stdout.decode(errors="replace").strip()
    if p.returncode:
        raise PhoneError(out[-300:] or "adb failed")
    return out


KEYS = {"back": 4, "home": 3, "recent": 187, "enter": 66, "delete": 67, "tab": 61, "wake": 224, "volume_up": 24, "volume_down": 25, "search": 84}


class Scrcpy:
    """One run of scrcpy's server on the phone: a control socket and, when asked, the screen as H.264."""
    pushed = set()

    def __init__(self, serial, rate=0, size=1280):
        self.serial, self.video, self.control, self.port = serial, None, None, None
        self.lock = threading.Lock()
        remote = f"/data/local/tmp/instinct-scrcpy-{SCRCPY_VERSION}.jar"
        if serial not in Scrcpy.pushed:  # replacing the file would break a run that is using it
            adb("push", SCRCPY, remote, serial=serial)
            Scrcpy.pushed.add(serial)
        scid = f"{int.from_bytes(os.urandom(4), 'big') & 0x7fffffff:08x}"
        video = f"video=true video_codec=h264 max_size={size} max_fps=30 video_bit_rate={rate} send_codec_meta=true send_frame_meta=true" if rate else "video=false"
        self.server = subprocess.Popen(["adb", "-s", serial, "shell", f"CLASSPATH={remote} app_process / com.genymobile.scrcpy.Server {SCRCPY_VERSION} scid={scid} log_level=warn "
                                        f"tunnel_forward=true {video} audio=false control=true cleanup=false send_device_meta=false send_dummy_byte=true clipboard_autosync=false power_on=false"],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, env=ENV)
        try:
            self.port = adb("forward", "tcp:0", f"localabstract:scrcpy_{scid}", serial=serial)
            deadline = time.time() + 15
            while True:
                first = None
                try:
                    first = socket.create_connection(("127.0.0.1", int(self.port)), 5)
                    first.settimeout(5)
                    # The byte proves the server is there: adb accepts before the phone side exists.
                    if first.recv(1) == b"\x00":
                        break
                except OSError:
                    pass
                if first:
                    first.close()
                if time.time() > deadline or self.server.poll() is not None:
                    raise PhoneError("could not reach the phone's screen helper")
                time.sleep(0.3)
            if rate:
                self.video = first
                self.control = socket.create_connection(("127.0.0.1", int(self.port)), 5)
                self.video.settimeout(None)  # a still screen sends nothing
            else:
                self.control = first
            self.control.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except BaseException:
            self.close()
            raise

    def read(self, n):
        out = bytearray()
        while len(out) < n:
            d = self.video.recv(n - len(out))
            if not d:
                raise EOFError
            out += d
        return bytes(out)

    def touch(self, action, x, y, w, h):
        with self.lock:
            self.control.sendall(struct.pack(">BBqiiHHHII", 2, action, -2, x, y, w, h, 0 if action == 1 else 0xFFFF, 0, 0))

    def close(self):
        for s in (self.video, self.control):
            if s:
                try:
                    s.shutdown(socket.SHUT_RDWR)  # wakes a reader; close alone would leave it waiting
                except OSError:
                    pass
                s.close()
        self.server.kill()
        if self.port:
            try:
                adb("forward", "--remove", f"tcp:{self.port}", serial=self.serial, timeout=5)
            except PhoneError:
                pass
            self.port = None


class Phone:
    def __init__(self):
        self.cfg = Config()
        self.lock = threading.RLock()
        self.forward = None
        self.info = {}
        self.connected = False
        self.mode = "agent"
        self.reason = ""
        self.size = None
        self.labels = {}
        self.locked_seen = (0, False)
        self.viewers = 0     # pages of the owner showing the live screen
        self.active = 0      # when the agent last did something
        self.unlock_after = 0
        self.after = None  # the app in front when the agent's last step ended
        self.work = None   # the allowed app the agent is working in
        threading.Thread(target=self.watch, daemon=True).start()

    # connection ------------------------------------------------------------
    @staticmethod
    def address(host, port):
        try:
            ip = ipaddress.IPv4Address(str(host).strip())
        except ValueError:
            raise PhoneError("the phone address is not valid")
        if not DIRECT and ip not in ipaddress.IPv4Network("100.64.0.0/10"):
            raise PhoneError("the address must be the phone's Tailscale address (100.x.y.z)")
        port = int(port)
        if not 1024 <= port <= 65535:
            raise PhoneError("the port is not valid")
        return str(ip), port

    @property
    def serial(self):
        if not self.forward:
            raise PhoneError("no phone is connected")
        return f"127.0.0.1:{self.forward.port}"

    def pair(self, host, port, code):
        host, port = self.address(host, port)
        code = re.sub(r"\s", "", str(code))
        if not re.fullmatch(r"\d{6}", code):
            raise PhoneError("the pairing code has 6 digits")
        f = Forward(host, port)
        try:
            out = adb("pair", f"127.0.0.1:{f.port}", code, timeout=40)
        finally:
            f.close()
        if "Successfully paired" not in out:
            raise PhoneError("pairing failed: check the port and code; the code changes when the window closes")
        self.cfg.save(host=host)

    def connect(self, host, port, save=True):
        host, port = self.address(host, port)
        with self.lock:
            self.drop()
            f = Forward(host, port)
            self.forward = f
            out = ""
            try:
                out = adb("connect", self.serial, timeout=30)
                for _ in range(20):
                    if self.alive():
                        break
                    time.sleep(0.5)
                else:
                    raise PhoneError("unauthorized: accept the message on the phone, then try again" if "unauthorized" in self.raw_state() else "could not connect: check the port under Wireless debugging")
            except PhoneError as e:
                self.drop()
                raise PhoneError(str(e) if "unauthorized" in str(e) or "could not" in str(e) else f"could not connect: {out or e}"[:200])
            self.connected = True
            self.load_info()
        if save:
            self.cfg.save(host=host, port=port, auto=True)

    def raw_state(self):
        try:
            return adb("get-state", serial=self.serial, timeout=6)
        except PhoneError as e:
            return str(e)

    def alive(self):
        return self.raw_state() == "device"

    def drop(self):
        if self.forward:
            try:
                adb("disconnect", self.serial, timeout=5)
            except PhoneError:
                pass
            self.forward.close()
        self.forward = None
        self.connected = False
        self.size = None

    def disconnect(self):
        with self.lock:
            try:
                self.tend_timeout(False)
            except PhoneError:
                pass
            self.drop()
        self.cfg.save(auto=False)

    def keep(self):
        """Fix the port at 5555 until the phone restarts, so leaving the Wi-Fi does not end the connection."""
        host, port = self.cfg.data["host"], self.cfg.data["port"]
        adb("tcpip", "5555", serial=self.serial)
        time.sleep(3)
        try:
            self.connect(host, 5555)
        except PhoneError:
            self.connect(host, port)
            raise PhoneError("this phone refused the fixed port; the normal connection is still on")

    def watch(self):
        while True:
            time.sleep(15)
            try:
                if self.connected:
                    if not self.alive():
                        self.connected = False
                    else:
                        self.tend_timeout()
                elif self.cfg.data.get("auto") and self.cfg.data.get("port"):
                    self.connect(self.cfg.data["host"], self.cfg.data["port"], save=False)
            except Exception:
                pass

    def load_info(self):
        self.info = {"model": self.sh("getprop", "ro.product.marketname") or self.sh("getprop", "ro.product.model"), "android": self.sh("getprop", "ro.build.version.release")}

    def sh(self, *args, timeout=20):
        # adb joins its arguments and the phone's shell parses the line, so every one is quoted.
        return adb("shell", " ".join(shlex.quote(str(a)) for a in args), serial=self.serial, timeout=timeout)

    # what is on screen -----------------------------------------------------
    def foreground(self):
        out = self.sh("dumpsys", "window")
        focus = re.findall(r"mCurrentFocus=Window\{\S+ \S+ ([^\s}]+)", out)
        app = re.findall(r"mFocusedApp=.*?\s([A-Za-z0-9_.]+)/", out)
        locked = bool(re.search(r"(mDreamingLockscreen|isKeyguardShowing|mShowingLockscreen|KeyguardShowing)=true", out))
        name = focus[-1] if focus else ""
        if re.match(r"NotificationShade|StatusBar|VolumeDialog", name):
            return "com.android.systemui", locked
        if "/" in name:
            return name.split("/")[0], locked
        return (app[-1] if app else ""), locked

    def launcher(self):
        if "launcher" not in self.info:
            try:
                out = self.sh("cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.HOME")
                self.info["launcher"] = out.splitlines()[-1].split("/")[0]
            except PhoneError:
                self.info["launcher"] = ""
        return self.info["launcher"]

    def verdict(self, package):
        """allowed, locked (never) or ask (only after the owner adds it)."""
        if not PACKAGE.match(package or ""):
            return "ask"
        if LOCKED.search(package):
            return "locked"
        if package == self.launcher() or package in self.cfg.data["allowed"]:
            return "allowed"
        return "ask"

    def check_screen(self):
        package, locked = self.foreground()
        if locked:
            raise PhoneError("phone_locked: the phone is locked. It needs its PIN or pattern, which only the owner has. Call phone_takeover and say it must be unlocked.")
        v = self.verdict(package)
        if "permissioncontroller" in package:
            raise PhoneError("permission_request: Android is asking for a permission, which only the owner can answer. Call phone_takeover and say so.")
        if v == "locked":
            raise PhoneError(f"app_locked: {package} is closed to you for good (money, passwords or phone security). Press home; do not try again.")
        if v == "ask":
            raise PhoneError(f"app_not_allowed: {package or 'this screen'} is not on the owner's list, so you cannot see or touch it. Press home, or call phone_request_app.")
        return package

    def grab(self):
        raw = adb("exec-out", "screencap", "-p", serial=self.serial, binary=True)
        try:
            im = Image.open(io.BytesIO(raw)).convert("RGB")
        except Exception:
            raise PhoneError("the screen could not be read")
        scale = min(1, MAX_W / im.width, MAX_H / im.height)
        frame = (round(im.width * scale), round(im.height * scale))
        self.size = (im.size, frame)
        buf = io.BytesIO()
        im.resize(frame, Image.LANCZOS).save(buf, "JPEG", quality=70)
        return buf.getvalue(), frame

    def elements(self):
        try:
            out = self.sh("uiautomator", "dump", "/data/local/tmp/instinct.xml", timeout=15)
            if "dumped" not in out:
                return []
            xml = adb("exec-out", "cat /data/local/tmp/instinct.xml", serial=self.serial, binary=True)
            if len(xml) > 3_000_000 or b"<!DOCTYPE" in xml:
                return []
            root = ET.fromstring(xml)
        except (PhoneError, ET.ParseError):
            return []
        real, frame = self.size
        items = []
        for n in root.iter("node"):
            text = (n.get("text") or n.get("content-desc") or "").strip()
            clickable = n.get("clickable") == "true"
            m = re.findall(r"-?\d+", n.get("bounds") or "")
            if len(m) != 4 or not (text or clickable):
                continue
            x0, y0, x1, y1 = map(int, m)
            if x1 <= x0 or y1 <= y0:
                continue
            label = text or (n.get("resource-id") or "").split("/")[-1]
            if not label:
                continue
            if n.get("password") == "true":
                label = "(password field)"
            kind = (n.get("class") or "").split(".")[-1]
            items.append({"text": label[:120], "type": kind, "at": [round((x0 + x1) / 2 * frame[0] / real[0]), round((y0 + y1) / 2 * frame[1] / real[1])], **({"tap": True} if clickable else {})})
        return items[:80]

    def look(self, elements=True):
        for _ in range(4):
            package = self.check_screen()
            jpg, frame = self.grab()
            items = self.elements() if elements else []
            # An app that opened while the screen was read would mix two apps in one answer.
            if self.check_screen() == package:
                break
            time.sleep(1)
        else:
            raise PhoneError("the screen keeps changing; wait a few seconds and look again")
        return {"ok": True, "app": package, "image_b64": base64.b64encode(jpg).decode(), "format": "jpeg", "mime": "image/jpeg", "width": frame[0], "height": frame[1], "elements": items}

    # acting ----------------------------------------------------------------
    def unlock(self):
        """Light the screen, and pass the lock only when Android says it has no PIN or pattern. Any doubt leaves it locked."""
        for left in range(12, -1, -1):
            try:
                power = self.sh("dumpsys", "power")
                break
            except PhoneError as e:
                # A sleeping phone can drop its Wi-Fi for a moment; the link comes back by itself.
                if not left or not re.search(r"offline|not found|closed|no phone is connected", str(e)):
                    raise
                time.sleep(1.5)
        if "mWakefulness=Awake" not in power:
            self.sh("input", "keyevent", KEYS["wake"])
            time.sleep(1.5)
        if self.foreground()[1] and set(re.findall(r"\bsecure=(true|false)", self.sh("dumpsys", "window", "policy"))) == {"false"}:
            self.sh("wm", "dismiss-keyguard")
            time.sleep(1.5)
        elif (saved := self.cfg.data.get("unlock")) and self.foreground()[1]:
            # The owner saved it for exactly this. A wrong one is forgotten at once, so it is never tried again.
            try:
                self.open_lock(saved["kind"], saved["value"])
            except PhoneError as e:
                if str(e).startswith("lock_wrong"):
                    self.cfg.save(unlock=None)

    def regain(self):
        """Someone opened another app between two steps: bring the agent's own app back, and say which it was."""
        now, locked = self.foreground()
        if locked or self.after is None or now == self.after or self.verdict(now) == "allowed" or "permissioncontroller" in now:
            return None
        self.sh("cmd", "statusbar", "collapse")
        if self.work and self.verdict(self.work) == "allowed":
            self.sh("monkey", "-p", self.work, "-c", "android.intent.category.LAUNCHER", "1")
        else:
            self.sh("input", "keyevent", KEYS["home"])
        time.sleep(2)
        return now

    def settle(self):
        try:
            self.after = self.foreground()[0]
            if self.verdict(self.after) == "allowed":
                self.work = None if self.after == self.launcher() else self.after
        except PhoneError:
            self.after = None

    def point(self, v):
        if not (isinstance(v, list) and len(v) == 2 and all(isinstance(i, (int, float)) for i in v)):
            raise PhoneError("a position must be [x, y]")
        if not self.size:
            self.grab()
        real, frame = self.size
        if not (0 <= v[0] <= frame[0] and 0 <= v[1] <= frame[1]):
            raise PhoneError(f"the position is outside the {frame[0]}x{frame[1]} screen")
        return min(real[0] - 1, round(v[0] * real[0] / frame[0])), min(real[1] - 1, round(v[1] * real[1] / frame[1]))

    def type_text(self, text):
        if not isinstance(text, str) or not text or len(text) > 5000:
            raise PhoneError("text is required, up to 5000 characters")
        if re.fullmatch(r"[A-Za-z0-9 .,@_+:/=\-]{1,200}", text):
            self.sh("input", "text", text.replace(" ", "%s"))
            return
        self.paste(text)

    def paste(self, text):
        """Arabic and symbols: `input text` cannot type them, so scrcpy's server pastes them."""
        c = Scrcpy(self.serial)
        try:
            raw = text.encode()
            c.control.settimeout(5)
            c.control.sendall(struct.pack(">BQ?I", 9, 1, True, len(raw)) + raw)
            # Wait for the acknowledgement (type 1 + the same sequence number).
            ack = b""
            try:
                while len(ack) < 9 and (d := c.control.recv(9 - len(ack))):
                    ack += d
            except OSError:
                pass
            time.sleep(0.5)
            if ack != struct.pack(">BQ", 1, 1):
                raise PhoneError("the phone did not confirm the text; check the field before typing again")
        finally:
            c.close()

    # the lock ---------------------------------------------------------------
    def nodes(self):
        out = self.sh("uiautomator", "dump", "/data/local/tmp/instinct.xml", timeout=15)
        if "dumped" not in out:
            return []
        xml = adb("exec-out", "cat /data/local/tmp/instinct.xml", serial=self.serial, binary=True)
        if len(xml) > 3_000_000 or b"<!DOCTYPE" in xml:
            return []
        try:
            return list(ET.fromstring(xml).iter("node"))
        except ET.ParseError:
            return []

    def pattern_box(self):
        """Where the 3x3 dots are, in the phone's own pixels."""
        boxes = []
        for n in self.nodes():
            if re.search(r"pattern_?view|lock_?pattern", f"{n.get('resource-id')} {n.get('class')}", re.I):
                m = [int(v) for v in re.findall(r"-?\d+", n.get("bounds") or "")]
                if len(m) == 4 and m[2] - m[0] > 150 and m[3] - m[1] > 150:
                    boxes.append(m)
        return min(boxes, key=lambda b: (b[2] - b[0]) * (b[3] - b[1]), default=None)

    def lift(self):
        """Swipe the lock screen's clock away, to get to the pattern or PIN."""
        w, h = (int(v) for v in re.findall(r"(\d+)x(\d+)", self.sh("wm", "size"))[-1])
        self.sh("input", "swipe", w // 2, h * 8 // 10, w // 2, h * 2 // 10, 250)
        time.sleep(1.5)

    def pin_keys(self):
        """The lock screen's own number keys, in the phone's own pixels."""
        keys = {}
        for n in self.nodes():
            m = [int(v) for v in re.findall(r"-?\d+", n.get("bounds") or "")]
            name = (n.get("resource-id") or "").split("/")[-1]
            d = re.fullmatch(r"(?:key|num|digit|button|btn)_?(\d)", name, re.I)
            text = (n.get("text") or n.get("content-desc") or "").strip()
            key = d[1] if d else text if re.fullmatch(r"\d", text) else "enter" if re.search(r"key_?enter", name, re.I) else None
            if key and len(m) == 4 and m[2] > m[0] and m[3] > m[1]:
                keys.setdefault(key, ((m[0] + m[2]) // 2, (m[1] + m[3]) // 2))
        return keys if all(str(i) in keys for i in range(10)) else None

    def open_lock(self, kind, value):
        """Unlock with the owner's own pattern or PIN. One try per call: phones punish wrong ones."""
        with self.lock:
            self.light()
            if not self.foreground()[1]:
                return False
            self.sh("wm", "dismiss-keyguard")
            time.sleep(1.5)
            if kind == "pattern":
                box = self.pattern_box() or self.lift() or self.pattern_box()
                if not box:
                    raise PhoneError("lock_unseen: the pattern is not on the screen")
                dots = [(box[0] + (box[2] - box[0]) * (2 * ((int(d) - 1) % 3) + 1) // 6, box[1] + (box[3] - box[1]) * (2 * ((int(d) - 1) // 3) + 1) // 6) for d in value]
                w, h = (int(v) for v in re.findall(r"(\d+)x(\d+)", self.sh("wm", "size"))[-1])
                c = Scrcpy(self.serial)
                try:
                    c.touch(0, *dots[0], w, h)
                    for a, b in zip(dots, dots[1:]):
                        for k in range(1, 9):
                            time.sleep(0.012)
                            c.touch(2, a[0] + (b[0] - a[0]) * k // 8, a[1] + (b[1] - a[1]) * k // 8, w, h)
                    time.sleep(0.05)
                    c.touch(1, *dots[-1], w, h)
                    time.sleep(0.5)
                finally:
                    c.close()
            else:
                keys = value.isdigit() and (self.pin_keys() or self.lift() or self.pin_keys())
                if keys:
                    for d in value:
                        self.sh("input", "tap", *keys[d])
                        time.sleep(0.15)
                else:
                    self.sh("input", "text", value)
                time.sleep(0.6)
                if self.foreground()[1]:
                    if keys and "enter" in keys:
                        self.sh("input", "tap", *keys["enter"])
                    else:
                        self.sh("input", "keyevent", KEYS["enter"])
            for _ in range(14):
                time.sleep(0.5)
                if not self.foreground()[1]:
                    return True
            raise PhoneError("lock_wrong: the phone did not open with this pattern or PIN")

    def unlock_with(self, kind, value, remember):
        value = str(value or "")
        if not kind:
            saved = self.cfg.data.get("unlock")
            if not saved:
                raise PhoneError("no pattern or PIN is saved")
            kind, value = saved["kind"], saved["value"]
        elif not (kind == "pattern" and re.fullmatch(r"[1-9]{4,9}", value) and len(set(value)) == len(value)) and not (kind == "pin" and re.fullmatch(r"[A-Za-z0-9]{4,16}", value)):
            raise PhoneError("lock_format: a pattern joins 4 dots or more; a PIN has 4 characters or more")
        if not self.connected:
            raise PhoneError("phone_offline: the phone is not connected right now")
        with self.lock:
            if remember and not self.foreground()[1]:
                # Saving something wrong would fail later, when nobody is looking: lock the phone and try it.
                self.sh("input", "keyevent", 223)
                time.sleep(2)
            self.open_lock(kind, value)
        self.locked_seen = (0, False)
        if remember:
            self.cfg.save(unlock={"kind": kind, "value": value})

    def light(self):
        if "mWakefulness=Awake" not in self.sh("dumpsys", "power"):
            self.sh("input", "keyevent", KEYS["wake"])
            time.sleep(1.5)

    def tend_timeout(self, want=None):
        """Keep the screen from timing out while it is in use from here, and put the owner's setting back after."""
        keep = self.cfg.data.get("keep_open")
        if want is None:
            want = keep or self.viewers > 0 or self.mode == "human" or time.time() - self.active < 600
        was = self.cfg.data.get("timeout_was")
        # Half an hour limits the harm if this service goes away meanwhile; only the owner's switch asks for more.
        goal = (86_400_000 if keep else 1_800_000) if want else None
        if goal == self.cfg.data.get("timeout_set"):
            return
        if goal is None:
            self.sh("settings", "put", "system", "screen_off_timeout", was)
            self.cfg.save(timeout_was=None, timeout_set=None)
            return
        if not was:
            was = self.sh("settings", "get", "system", "screen_off_timeout")
            if not was.isdigit():
                return
        self.cfg.save(timeout_was=was, timeout_set=goal)  # first, so it is put back even after a crash
        self.sh("settings", "put", "system", "screen_off_timeout", max(goal, int(was)))

    def attend(self):
        """The owner is looking at the screen: keep it lit and open."""
        if not self.connected or time.time() < self.unlock_after or not self.lock.acquire(blocking=False):
            return
        try:
            self.tend_timeout()
            self.unlock()
            if self.cfg.data.get("unlock") and self.foreground()[1]:
                self.unlock_after = time.time() + 60  # could not open it; do not keep trying
            self.locked_seen = (0, False)
        except PhoneError:
            self.unlock_after = time.time() + 15
        finally:
            self.lock.release()

    def keep_open(self, on):
        self.cfg.save(keep_open=on)
        if self.connected:
            with self.lock:
                self.tend_timeout()

    def is_locked(self):
        """For the owner's page; asked of the phone at most every five seconds."""
        if self.connected and time.time() - self.locked_seen[0] > 5:
            try:
                self.locked_seen = (time.time(), self.foreground()[1])
            except PhoneError:
                self.locked_seen = (time.time(), False)
        return self.connected and self.locked_seen[1]

    def act(self, a, owner=False):
        name = a.get("action")
        if not self.connected:
            raise PhoneError("phone_offline: the phone is not connected right now")
        if not owner and self.mode == "human":
            raise PhoneError("human_in_control: the owner holds the phone. End your turn; you will be told when they finish.")
        with self.lock:
            if owner:
                return self.step(name, a, True)
            self.active = time.time()
            try:
                self.unlock()
                other = None if name == "open_app" or (name == "key" and a.get("key") in ("home", "wake")) else self.regain()
                if other:
                    # The step was meant for the screen before that, so show the screen instead of guessing.
                    return {**self.look(), "note": f"{other} had come to the front and your app was brought back. Your step was NOT done: look at this screen and do it again if it still fits."}
                return self.step(name, a, False)
            finally:
                self.settle()

    def step(self, name, a, owner):
        if name == "key" and a.get("key") in ("home", "wake"):
            self.sh("input", "keyevent", KEYS[a["key"]])
        elif name == "open_app":
            package = str(a.get("package") or "")
            if not PACKAGE.match(package):
                raise PhoneError("package must look like com.example.app")
            v = self.verdict(package)
            if not owner and v != "allowed":
                raise PhoneError(f"app_locked: {package} can never be opened" if v == "locked" else f"app_not_allowed: ask with phone_request_app for {package} first")
            if self.foreground()[1] and not owner:
                raise PhoneError("phone_locked: the phone is locked. Call phone_takeover so the owner unlocks it.")
            out = self.sh("monkey", "-p", package, "-c", "android.intent.category.LAUNCHER", "1")
            if "No activities found" in out or "aborted" in out:
                raise PhoneError("that app is not installed or has no screen")
            time.sleep(1.5)
        else:
            if not owner:
                self.check_screen()
            if name == "screenshot":
                pass
            elif name == "tap":
                self.sh("input", "tap", *self.point(a.get("at")))
            elif name == "long_press":
                p = self.point(a.get("at"))
                self.sh("input", "swipe", *p, *p, 800)
            elif name == "swipe":
                ms = max(100, min(3000, int(a.get("ms") or 400)))
                self.sh("input", "swipe", *self.point(a.get("from")), *self.point(a.get("to")), ms)
            elif name == "type":
                self.type_text(a.get("text"))
            elif name == "key":
                if a.get("key") not in KEYS:
                    raise PhoneError(f"key must be one of {', '.join(KEYS)}")
                self.sh("input", "keyevent", KEYS[a["key"]])
            elif name == "wait":
                time.sleep(max(0, min(30, float(a.get("seconds") or 1))))
            else:
                raise PhoneError("unknown action")
        if owner:
            return {"ok": True}
        if name not in ("screenshot", "wait"):
            time.sleep(1)
        return self.look()

    def apps(self):
        out = self.sh("cmd", "package", "query-activities", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER")
        packages = sorted({l.strip().split("/")[0] for l in out.splitlines() if "/" in l and PACKAGE.match(l.strip().split("/")[0])})
        return [{"package": p, "access": self.verdict(p)} for p in packages]

    def allow(self, package, allowed):
        if not PACKAGE.match(package or ""):
            raise PhoneError("package must look like com.example.app")
        if allowed and LOCKED.search(package):
            raise PhoneError("this kind of app stays locked")
        now = set(self.cfg.data["allowed"])
        (now.add if allowed else now.discard)(package)
        self.cfg.save(allowed=sorted(now))

    def status(self):
        c = self.cfg.data
        return {"tailscale": ts_status(), "connected": self.connected, "mode": self.mode, "reason": self.reason, "host": c.get("host"), "port": c.get("port"),
                "locked": self.is_locked(), "unlock": (c.get("unlock") or {}).get("kind"), "keep_open": bool(c.get("keep_open")), "allowed": c["allowed"], **{k: self.info.get(k) for k in ("model", "android")}}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def reply(self, body, status=200, mime="application/json"):
        raw = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", mime)
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def allowed(self):
        return bool(TOKEN) and hmac.compare_digest(self.headers.get("authorization", "").encode(), f"Bearer {TOKEN}".encode())

    def run(self, fn):
        try:
            r = fn()
            self.reply(r if isinstance(r, dict) else {"ok": True})
        except (PhoneError, OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError) as e:
            self.reply({"error": str(e)[:400] or type(e).__name__, "is_error": True})

    def do_GET(self):
        path = urlparse(self.path).path
        if not self.allowed():
            return self.reply({"error": "unauthorized"}, 401)
        if path == "/health":
            return self.reply({"ok": True})
        if path == "/status":
            return self.run(phone.status)
        if path == "/apps":
            return self.run(lambda: {"apps": phone.apps()})
        if path == "/live":
            return self.live()
        if path == "/screen":  # the owner's live view; the agent uses /action
            try:
                if not phone.connected:
                    raise PhoneError("offline")
                return self.reply(phone.grab()[0], mime="image/jpeg")
            except PhoneError as e:
                return self.reply({"error": str(e)}, 503)
        self.reply({"error": "not found"}, 404)

    def live(self):
        """The screen as H.264 and the owner's fingers back, over one upgraded connection.
        Out: length, a flag byte (1 configuration, 2 key frame, 0 other), the data. In: a JSON line per message."""
        self.close_connection = True
        if not phone.connected or self.headers.get("upgrade") != "instinct-live":
            return self.reply({"error": "offline"}, 503)
        self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self.wfile.write(b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: instinct-live\r\n\r\n")
        box = {"cast": None, "open": True}

        def listen():
            try:
                while line := self.rfile.readline(2048):
                    m, c = json.loads(line), box["cast"]
                    if not c:
                        continue
                    if m.get("reset"):
                        c.control.sendall(b"\x11")
                    elif "touch" in m and phone.mode == "human":
                        a, x, y, w, h = (int(v) for v in m["touch"])
                        if a in (0, 1, 2) and 0 < w < 10000 and 0 < h < 10000 and 0 <= x < w and 0 <= y < h:
                            c.touch(a, x, y, w, h)
            except (OSError, ValueError, TypeError, struct.error):
                pass
            box["open"] = False
            if box["cast"]:
                box["cast"].close()
        threading.Thread(target=listen, daemon=True).start()

        def attend():
            while box["open"]:
                phone.attend()
                time.sleep(4)
        phone.viewers += 1
        phone.unlock_after = 0
        threading.Thread(target=attend, daemon=True).start()
        rate, size = 3_000_000, 1280
        try:
            while box["open"]:
                c = box["cast"] = Scrcpy(phone.serial, rate, size)
                base = None
                try:
                    c.read(12)  # codec and size; every frame carries its own size
                    while True:
                        pts, n = struct.unpack(">QI", c.read(12))
                        data = c.read(n)
                        config = pts >> 63
                        self.wfile.write(struct.pack(">IB", n + 1, 1 if config else 2 if pts >> 62 & 1 else 0) + data)
                        if config:
                            continue
                        # Falling behind means the link is slower than the picture: send a lighter one.
                        drift = time.monotonic() - (pts & (1 << 62) - 1) / 1e6
                        base = drift if base is None else min(base, drift)
                        if drift - base > 2 and rate > 400_000:
                            rate, size = rate // 2, 960
                            break
                finally:
                    c.close()
        except (OSError, PhoneError, EOFError):
            pass
        finally:
            box["open"] = False
            phone.viewers -= 1

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        if not self.allowed() or length > 65536:
            self.close_connection = True
            return self.reply({"error": "unauthorized"}, 401)
        try:
            b = json.loads(self.rfile.read(length) or b"{}")
            assert isinstance(b, dict)
        except (ValueError, AssertionError):
            return self.reply({"error": "invalid JSON"}, 400)
        path = urlparse(self.path).path
        routes = {
            "/tailscale/login": ts_login,
            "/tailscale/logout": lambda: (phone.disconnect(), ts("logout")) and None,
            "/pair": lambda: phone.pair(b.get("host"), b.get("port"), b.get("code")),
            "/connect": lambda: phone.connect(b.get("host"), b.get("port")),
            "/disconnect": phone.disconnect,
            "/keep": phone.keep,
            "/action": lambda: phone.act(b),
            "/owner/action": lambda: phone.act(b, owner=True),
            "/allow": lambda: phone.allow(b.get("package"), b.get("allowed") is True),
            "/unlock": lambda: phone.unlock_with(b.get("kind"), b.get("value"), b.get("remember") is True),
            "/keep-open": lambda: phone.keep_open(b.get("on") is True),
            "/unlock/forget": lambda: phone.cfg.save(unlock=None),
            "/takeover": lambda: self.mode("human", str(b.get("reason") or "")[:300]),
            "/release": lambda: self.mode("agent", ""),
        }
        fn = routes.get(path)
        return self.run(fn) if fn else self.reply({"error": "not found"}, 404)

    @staticmethod
    def mode(mode, reason):
        phone.mode, phone.reason = mode, reason


if __name__ == "__main__":
    if not TOKEN:
        raise SystemExit("PHONE_TOKEN is required")
    STATE.mkdir(parents=True, exist_ok=True)
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
    subprocess.run(["adb", "start-server"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=ENV)
    phone = Phone()
    print("[phone] ready", flush=True)
    ThreadingHTTPServer((os.environ.get("PHONED_HOST", "0.0.0.0"), int(os.environ.get("PHONED_PORT", "5921"))), Handler).serve_forever()
