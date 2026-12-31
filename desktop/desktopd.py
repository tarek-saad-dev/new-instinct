#!/usr/bin/env python3
"""desktopd: a small HTTP API that drives one X display with xdotool.

Implements the REST contract packages/computer/src/desktopd.ts expects (/health, /action,
/batch, /mode, /takeover, /takeover/wait, /fs/read, /fs/write) and adds two routes of our own:
/takeover/finish (the owner hands the desktop back) and /exec (the agent's shell, which runs
here because this container holds no credentials).

Every route needs the shared token. Pages open in the browser on this same machine could
otherwise call the API on loopback.
"""
import base64, hashlib, hmac, http.client, io, json, os, re, shutil, signal, socket, struct, subprocess, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from PIL import Image, ImageDraw

import page

TOKEN = os.environ.get("DESKTOP_TOKEN", "")
W, H = 1280, 800
FW, FH = 1200, 750
FRAME_SEQ = 0
ROOTS = [Path("/data/workspace"), Path("/home/desk")]
MAX_FILE = 8 * 1024 * 1024
MAX_OUTPUT = 48_000
SAFE_ENV = {k: v for k, v in os.environ.items() if k not in ("DESKTOP_TOKEN", "VNC_PASSWORD")}

# W15.3 — Multi-Browser Isolated Runtime Manager (runs inside existing desktop container)
ACCOUNT_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{1,48}$")
MAX_DYNAMIC_RUNTIMES = max(1, int(os.environ.get("MAX_DYNAMIC_RUNTIMES", "2")))
RUNTIME_IDLE_SEC = max(60, int(os.environ.get("RUNTIME_IDLE_SEC", "900")))
MIN_FREE_RAM_MB = max(256, int(os.environ.get("RUNTIME_MIN_FREE_RAM_MB", "512")))
PROFILES_ROOT = Path("/home/desk/profiles")
DOWNLOADS_ROOT = Path("/data/workspace/downloads")
DYNAMIC_DISPLAY_BASE = 10   # :10 .. :19 (legacy default stays on :1)
DYNAMIC_VNC_BASE = 5930     # 5930 .. 5939 (legacy default stays on 5901; desktopd is on 5911)
DYNAMIC_CDP_BASE = 9230     # 9230 .. 9239 (legacy default stays on 9222)
DYNAMIC_SLOTS = 10

rt_lock = threading.RLock()
RUNTIMES = {}

lock = threading.RLock()
cond = threading.Condition()
state = {"mode": "agent", "reason": None, "since": time.time(), "result": None}


def free_ram_mb():
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) // 1024
    except Exception:
        pass
    return 2048


def proc_rss_mb(pid):
    if not pid:
        return 0
    total_kb = 0
    try:
        # Read self + direct child Chromium processes quickly from /proc
        status_p = Path(f"/proc/{pid}/status")
        if status_p.exists():
            for line in status_p.read_text().splitlines():
                if line.startswith("VmRSS:"):
                    total_kb += int(line.split()[1])
    except Exception:
        pass
    return total_kb // 1024


def _write_profile_download_pref(profile_dir, download_dir):
    default_dir = Path(profile_dir) / "Default"
    default_dir.mkdir(parents=True, exist_ok=True)
    pref_path = default_dir / "Preferences"
    prefs = {}
    if pref_path.exists():
        try:
            prefs = json.loads(pref_path.read_text(encoding="utf-8"))
        except Exception:
            prefs = {}
    dl = prefs.get("download") if isinstance(prefs.get("download"), dict) else {}
    dl["default_directory"] = str(download_dir)
    dl["prompt_for_download"] = False
    dl["directory_upgrade"] = True
    prefs["download"] = dl
    prefs.setdefault("savefile", {})["default_directory"] = str(download_dir)
    pref_path.write_text(json.dumps(prefs), encoding="utf-8")


def _cdp_get_targets(cdp_port, timeout=2.5):
    c = http.client.HTTPConnection("127.0.0.1", int(cdp_port), timeout=timeout)
    try:
        c.request("GET", "/json/list")
        raw = c.getresponse().read()
        return [t for t in json.loads(raw) if t.get("type") == "page"]
    finally:
        c.close()


def _cdp_send_one(cdp_port, method, params=None, target_ws_url=None, timeout=4.0):
    if target_ws_url:
        ws_path = "/" + target_ws_url.split("/", 3)[3]
    else:
        c = http.client.HTTPConnection("127.0.0.1", int(cdp_port), timeout=timeout)
        try:
            c.request("GET", "/json/version")
            info = json.loads(c.getresponse().read())
            ws_url = info.get("webSocketDebuggerUrl", "")
            if not ws_url:
                return None
            ws_path = "/" + ws_url.split("/", 3)[3]
        finally:
            c.close()
    s = socket.create_connection(("127.0.0.1", int(cdp_port)), timeout=timeout)
    try:
        key = base64.b64encode(os.urandom(16)).decode()
        s.sendall(
            f"GET {ws_path} HTTP/1.1\r\nHost: 127.0.0.1:{cdp_port}\r\n"
            f"Upgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode()
        )
        f = s.makefile("rb")
        if b" 101 " not in f.readline():
            return None
        while f.readline() not in (b"\r\n", b""):
            pass
        data = json.dumps({"id": 1, "method": method, "params": params or {}}).encode()
        mask = os.urandom(4)
        n = len(data)
        head = bytes([0x81]) + (
            bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack(">H", n) if n < 65536 else bytes([0x80 | 127]) + struct.pack(">Q", n)
        )
        s.sendall(head + mask + (int.from_bytes(data, "big") ^ int.from_bytes((mask * (n // 4 + 1))[:n], "big")).to_bytes(n, "big"))
        deadline = time.time() + timeout
        while time.time() < deadline:
            s.settimeout(max(0.1, deadline - time.time()))
            ab = f.read(2)
            if len(ab) != 2:
                break
            length = ab[1] & 127
            if length == 126:
                length = struct.unpack(">H", f.read(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", f.read(8))[0]
            payload = f.read(length)
            if (ab[0] & 15) == 1:
                msg = json.loads(payload)
                if msg.get("id") == 1:
                    return msg
        return None
    finally:
        try:
            s.close()
        except OSError:
            pass


def _allocate_slot():
    used = {r["slot"] for r in RUNTIMES.values() if r.get("state") in ("starting", "running")}
    for i in range(DYNAMIC_SLOTS):
        if i not in used:
            return i
    return None


def _kill_proc(proc):
    if not proc:
        return
    try:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
    except Exception:
        pass


def _serialize_runtime(r):
    chrome_alive = bool(r.get("chrome_proc") and r["chrome_proc"].poll() is None)
    xvnc_alive = bool(r.get("xvnc_proc") and r["xvnc_proc"].poll() is None)
    st = r.get("state", "stopped")
    if st == "running" and (not chrome_alive or not xvnc_alive):
        st = "crashed"
        r["state"] = "crashed"
    ram_mb = (proc_rss_mb(r["chrome_proc"].pid) if chrome_alive else 0) + (proc_rss_mb(r["xvnc_proc"].pid) if xvnc_alive else 0)
    return {
        "accountId": r["accountId"],
        "isLegacyDefault": False,
        "displayNum": r["displayNum"],
        "display": f":{r['displayNum']}",
        "vncPort": r["vncPort"],
        "cdpPort": r["cdpPort"],
        "profileDir": str(r["profileDir"]),
        "downloadDir": str(r["downloadDir"]),
        "state": st,
        "mode": r.get("mode", "agent"),
        "reason": r.get("reason", ""),
        "pid": r["chrome_proc"].pid if chrome_alive else None,
        "ramMb": ram_mb,
        "startedAt": r.get("startedAt"),
        "lastActivityAt": r.get("lastActivityAt"),
        "lastError": r.get("lastError", ""),
    }


def _legacy_default_runtime():
    alive = False
    try:
        _cdp_get_targets(int(os.environ.get("BROWSER_DEBUG_PORT", "9222")), timeout=1.5)
        alive = True
    except Exception:
        alive = False
    return {
        "accountId": "default",
        "isLegacyDefault": True,
        "displayNum": 1,
        "display": ":1",
        "vncPort": 5901,
        "cdpPort": int(os.environ.get("BROWSER_DEBUG_PORT", "9222")),
        "profileDir": "/home/desk/chrome",
        "downloadDir": "/data/workspace/downloads",
        "state": "running" if alive else "stopped",
        "mode": state["mode"],
        "reason": state["reason"] or "",
        "pid": None,
        "ramMb": 0,
        "startedAt": None,
        "lastActivityAt": None,
        "lastError": "",
    }


def ensure_runtime(account_id, start_url="about:blank"):
    if not ACCOUNT_ID_RE.match(str(account_id or "")):
        raise ActionError("invalid accountId")
    url = str(start_url or "about:blank").strip() or "about:blank"
    if not (url == "about:blank" or url.startswith("http://") or url.startswith("https://")):
        url = "about:blank"

    with rt_lock:
        existing = RUNTIMES.get(account_id)
        if existing:
            chrome_ok = existing.get("chrome_proc") and existing["chrome_proc"].poll() is None
            xvnc_ok = existing.get("xvnc_proc") and existing["xvnc_proc"].poll() is None
            if chrome_ok and xvnc_ok:
                existing["lastActivityAt"] = time.time()
                existing["state"] = "running"
                if url != "about:blank":
                    try:
                        _cdp_send_one(existing["cdpPort"], "Target.createTarget", {"url": url})
                    except Exception:
                        pass
                return _serialize_runtime(existing)
            # Recover crashed runtime cleanly without deleting profile data!
            _kill_proc(existing.get("chrome_proc"))
            _kill_proc(existing.get("openbox_proc"))
            _kill_proc(existing.get("xvnc_proc"))
            RUNTIMES.pop(account_id, None)

        active_count = sum(
            1 for r in RUNTIMES.values()
            if r.get("state") == "running" and r.get("chrome_proc") and r["chrome_proc"].poll() is None
        )
        if active_count >= MAX_DYNAMIC_RUNTIMES:
            raise ActionError(f"max_dynamic_runtimes_reached ({active_count}/{MAX_DYNAMIC_RUNTIMES}). Stop an idle account browser first.")

        avail_mb = free_ram_mb()
        if avail_mb < MIN_FREE_RAM_MB:
            raise ActionError(f"ram_guard_blocked ({avail_mb} MB free < {MIN_FREE_RAM_MB} MB required)")

        slot = _allocate_slot()
        if slot is None:
            raise ActionError("no_free_runtime_slot")

        display_num = DYNAMIC_DISPLAY_BASE + slot
        vnc_port = DYNAMIC_VNC_BASE + slot
        cdp_port = DYNAMIC_CDP_BASE + slot
        profile_dir = PROFILES_ROOT / account_id
        download_dir = DOWNLOADS_ROOT / account_id
        profile_dir.mkdir(parents=True, exist_ok=True)
        download_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(profile_dir, 0o700)
        except OSError:
            pass
        for stale in ("SingletonLock", "SingletonSocket", "SingletonCookie"):
            sp = profile_dir / stale
            if sp.exists() or sp.is_symlink():
                try:
                    sp.unlink()
                except OSError:
                    pass
        for stale_x in (f"/tmp/.X{display_num}-lock", f"/tmp/.X11-unix/X{display_num}"):
            if os.path.exists(stale_x):
                try:
                    os.unlink(stale_x)
                except OSError:
                    pass

        _write_profile_download_pref(profile_dir, download_dir)

        passwd_file = Path("/home/desk/.vnc/passwd")
        xvnc_cmd = [
            "Xvnc", f":{display_num}", "-geometry", f"{W}x{H}", "-depth", "24",
            "-rfbport", str(vnc_port), "-SecurityTypes", "VncAuth",
            "-PasswordFile", str(passwd_file), "-AlwaysShared", "-AcceptSetDesktopSize=0", "-localhost=0",
        ]
        xvnc_proc = subprocess.Popen(xvnc_cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=SAFE_ENV)
        rt_env = {**SAFE_ENV, "DISPLAY": f":{display_num}", "HOME": "/home/desk", "LANG": "C.UTF-8"}

        ready_x = False
        for _ in range(40):
            if subprocess.run(["xdotool", "getdisplaygeometry"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=rt_env).returncode == 0:
                ready_x = True
                break
            time.sleep(0.15)
        if not ready_x:
            _kill_proc(xvnc_proc)
            raise ActionError(f"Xvnc :{display_num} failed to start")

        openbox_proc = subprocess.Popen(["openbox"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=rt_env)

        browser_bin = shutil.which("chromium") or shutil.which("google-chrome")
        if not browser_bin:
            _kill_proc(openbox_proc)
            _kill_proc(xvnc_proc)
            raise ActionError("chromium binary not found")

        sandbox_args = ["--no-sandbox", "--test-type"]
        # Use identical flags to start.sh so Google/Cloudflare/Muse verification matches Instinct's verified Chrome!
        chrome_cmd = [
            browser_bin, *sandbox_args,
            f"--user-data-dir={profile_dir}",
            "--no-first-run", "--no-default-browser-check",
            "--start-maximized", "--window-position=0,0", f"--window-size={W},{H}",
            "--disable-dev-shm-usage", "--disable-gpu",
            "--password-store=basic", "--hide-crash-restore-bubble",
            f"--lang={os.environ.get('BROWSER_LANG', 'ar')}",
            f"--remote-debugging-port={cdp_port}",
            "--webrtc-ip-handling-policy=disable_non_proxied_udp",
        ]
        if os.environ.get("BROWSER_PROXY"):
            chrome_cmd.append(f"--proxy-server={os.environ['BROWSER_PROXY']}")
        chrome_cmd.append(url)

        log_f = open(f"/tmp/chrome-{account_id}.log", "ab")
        chrome_proc = subprocess.Popen(chrome_cmd, stdout=log_f, stderr=log_f, env=rt_env)
        log_f.close()

        # Wait for CDP port readiness (up to 10s)
        cdp_ready = False
        for _ in range(50):
            if chrome_proc.poll() is not None:
                break
            try:
                _cdp_get_targets(cdp_port, timeout=1.0)
                cdp_ready = True
                break
            except Exception:
                time.sleep(0.2)

        if cdp_ready:
            # Enforce isolated per-account download directory via CDP as well!
            try:
                _cdp_send_one(cdp_port, "Browser.setDownloadBehavior", {
                    "behavior": "allow",
                    "downloadPath": str(download_dir),
                    "eventsEnabled": True,
                })
            except Exception:
                pass

        rec = {
            "accountId": account_id,
            "slot": slot,
            "displayNum": display_num,
            "vncPort": vnc_port,
            "cdpPort": cdp_port,
            "profileDir": profile_dir,
            "downloadDir": download_dir,
            "xvnc_proc": xvnc_proc,
            "openbox_proc": openbox_proc,
            "chrome_proc": chrome_proc,
            "state": "running" if cdp_ready else "error",
            "mode": "agent",
            "reason": "",
            "startedAt": time.time(),
            "lastActivityAt": time.time(),
            "lastError": "" if cdp_ready else "CDP port failed to become ready",
        }
        RUNTIMES[account_id] = rec
        return _serialize_runtime(rec)


def stop_runtime(account_id):
    with rt_lock:
        rec = RUNTIMES.pop(account_id, None)
        if not rec:
            return {"ok": True, "stopped": False, "accountId": account_id}
        rec["state"] = "idle_stopping"
        _kill_proc(rec.get("chrome_proc"))
        _kill_proc(rec.get("openbox_proc"))
        _kill_proc(rec.get("xvnc_proc"))
        return {"ok": True, "stopped": True, "accountId": account_id}


def _idle_reaper():
    while True:
        time.sleep(60)
        now = time.time()
        to_stop = []
        with rt_lock:
            for acc_id, r in list(RUNTIMES.items()):
                if r.get("mode") == "human":
                    continue
                if now - r.get("lastActivityAt", now) > RUNTIME_IDLE_SEC:
                    to_stop.append(acc_id)
        for acc_id in to_stop:
            stop_runtime(acc_id)


class ActionError(Exception):
    pass


def run(*args, data=None, timeout=20):
    p = subprocess.run(args, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, env=SAFE_ENV)
    if p.returncode != 0:
        raise ActionError(p.stderr.decode(errors="replace").strip()[:300] or f"{args[0]} failed")
    return p.stdout


def xdo(*args, timeout=20):
    return run("xdotool", *[str(a) for a in args], timeout=timeout)


def grab():
    raw = run("scrot", "-z", "-o", "-p", "-q", "90", "-F", "/tmp/shot.png")
    del raw
    with Image.open("/tmp/shot.png") as im:
        return im.convert("RGB")


def encode(im, size=(FW, FH)):
    global FRAME_SEQ
    FRAME_SEQ += 1
    im = im.resize(size, Image.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=72)
    return {
        "image_b64": base64.b64encode(buf.getvalue()).decode(),
        "format": "jpeg",
        "mime": "image/jpeg",
        "width": size[0],
        "height": size[1],
        "frame_id": f"f_{FRAME_SEQ}",
        "coordinate_space": "frame",
        "frame_width": size[0],
        "frame_height": size[1],
        "display_width": W,
        "display_height": H,
    }


def screenshot(som=False):
    im = grab()
    if som:
        try:
            boxes = page.som_boxes()
            if boxes:
                draw = ImageDraw.Draw(im)
                # Chrome viewport top offset (tab + omnibox bar ~ 88px on 1280x800)
                top_offset = 88
                for b in boxes[:80]:
                    bx = max(0, min(W - 2, round(b["x"])))
                    by = max(0, min(H - 2, round(b["y"] + top_offset)))
                    bw = max(8, min(W - bx, round(b["w"])))
                    bh = max(8, min(H - by, round(b["h"])))
                    draw.rectangle([bx, by, bx + bw, by + bh], outline=(255, 80, 40), width=2)
                    tag = str(b["ref"])
                    tw = max(16, len(tag) * 7 + 6)
                    draw.rectangle([bx, max(0, by - 14), min(W - 1, bx + tw), by + 1], fill=(220, 38, 38))
                    draw.text((bx + 3, max(0, by - 13)), tag, fill=(255, 255, 255))
        except Exception:
            pass
    return encode(im)


def point(value, name="coordinate", space="frame"):
    if not (isinstance(value, list) and len(value) == 2 and all(isinstance(v, (int, float)) for v in value)):
        raise ActionError(f"{name} must be [x, y]")
    x, y = float(value[0]), float(value[1])
    sp = (space or "frame").strip().lower()
    if sp == "normalized_1000":
        if not (0 <= x <= 1000 and 0 <= y <= 1000):
            raise ActionError(f"{name} [{x}, {y}] is outside normalized_1000 bounds (0..1000)")
        return min(W - 1, round(x * W / 1000.0)), min(H - 1, round(y * H / 1000.0))
    if sp == "display":
        if not (0 <= x <= W and 0 <= y <= H):
            raise ActionError(f"{name} [{x}, {y}] is outside display bounds ({W}x{H})")
        return min(W - 1, round(x)), min(H - 1, round(y))
    if sp != "frame":
        raise ActionError(f"unsupported coordinate_space {space!r}; use 'frame', 'normalized_1000', or 'display'")
    if not (0 <= x <= FW and 0 <= y <= FH):
        raise ActionError(
            f"{name} is outside the {FW}x{FH} frame (got [{round(x)}, {round(y)}]). "
            f"Pass coordinate_space='normalized_1000' if using 0..1000 coordinates, or use browser_read + browser_click."
        )
    return min(W - 1, round(x * W / FW)), min(H - 1, round(y * H / FH))


KEY = re.compile(r"^[A-Za-z0-9_]+(\+[A-Za-z0-9_]+)*$")
ALIASES = {"enter": "Return", "return": "Return", "esc": "Escape", "escape": "Escape", "backspace": "BackSpace",
           "tab": "Tab", "space": "space", "delete": "Delete", "pagedown": "Next", "pageup": "Prior", "page_down": "Next",
           "page_up": "Prior", "arrowdown": "Down", "arrowup": "Up", "arrowleft": "Left", "arrowright": "Right",
           "up": "Up", "down": "Down", "left": "Left", "right": "Right", "home": "Home", "end": "End",
           "control": "ctrl", "cmd": "ctrl", "meta": "super"}


def keyname(value):
    if not isinstance(value, str) or not KEY.match(value.strip()):
        raise ActionError("key must be an xdotool key name such as Return or ctrl+l")
    return "+".join(ALIASES.get(p.lower(), p) for p in value.strip().split("+"))


def type_text(text):
    if not isinstance(text, str) or not text:
        raise ActionError("text is required")
    if text.isascii() and len(text) <= 400:
        for i, line in enumerate(text.split("\n")):
            if i:
                xdo("key", "Return")
            if line:
                run("xdotool", "type", "--delay", "12", "--", line, timeout=60)
        return
    # xdotool remaps the keyboard for characters outside the layout and drops some of them
    # (Arabic in particular), so anything else is pasted.
    p = subprocess.Popen(["xclip", "-selection", "clipboard", "-i"], stdin=subprocess.PIPE,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=SAFE_ENV)
    p.communicate(text.encode(), timeout=5)
    xdo("key", "--clearmodifiers", "ctrl+v")


def act(a):
    name = a.get("action")
    if str(name).startswith("page_"):
        return page.do(a)
    repeat = max(1, min(100, int(a.get("repeat") or 1)))
    mods = [keyname(a["modifier"])] if a.get("modifier") else []
    space = a.get("coordinate_space") or "frame"
    if a.get("coordinate") is not None and name not in ("left_click_drag",):
        x, y = point(a["coordinate"], "coordinate", space)
        xdo("mousemove", "--sync", x, y)
    for m in mods:
        for k in m.split("+"):
            xdo("keydown", k)
    try:
        if name in ("left_click", "right_click", "middle_click", "double_click", "triple_click"):
            button = {"right_click": 3, "middle_click": 2}.get(name, 1)
            count = {"double_click": 2, "triple_click": 3}.get(name, repeat)
            xdo("click", "--repeat", count, "--delay", 60, button)
        elif name == "mouse_move":
            pass
        elif name == "left_click_drag":
            if a.get("start_coordinate") is not None:
                xdo("mousemove", "--sync", *point(a["start_coordinate"], "start_coordinate", space))
            x, y = point(a.get("coordinate"), "coordinate", space)
            xdo("mousedown", 1)
            time.sleep(0.1)
            xdo("mousemove", "--sync", x, y)
            time.sleep(0.1)
            xdo("mouseup", 1)
        elif name == "left_mouse_down":
            xdo("mousedown", 1)
        elif name == "left_mouse_up":
            xdo("mouseup", 1)
        elif name == "scroll":
            button = {"up": 4, "down": 5, "left": 6, "right": 7}.get(a.get("scroll_direction") or "down")
            if not button:
                raise ActionError("scroll_direction must be up, down, left or right")
            xdo("click", "--repeat", max(1, min(100, int(a.get("scroll_amount") or 5))), "--delay", 20, button)
        elif name == "type":
            type_text(a.get("text"))
        elif name == "key":
            for _ in range(repeat):
                xdo("key", "--clearmodifiers", keyname(a.get("text") or a.get("key")))
        elif name == "hold_key":
            k = keyname(a.get("text") or a.get("key"))
            xdo("keydown", k)
            time.sleep(max(0, min(10, float(a.get("duration") or 1))))
            xdo("keyup", k)
        elif name == "wait":
            time.sleep(max(0, min(30, float(a.get("duration") or 1))))
        elif name == "cursor_position":
            out = dict(l.split("=") for l in xdo("getmouselocation", "--shell").decode().split() if "=" in l)
            return {"ok": True, "x": round(int(out["X"]) * FW / W), "y": round(int(out["Y"]) * FH / H)}
        elif name == "zoom":
            r = a.get("region")
            if not (isinstance(r, list) and len(r) == 4):
                raise ActionError("region must be [x0, y0, x1, y1]")
            x0, y0 = point(r[:2], "region")
            x1, y1 = point(r[2:], "region")
            if x1 - x0 < 4 or y1 - y0 < 4:
                raise ActionError("region is too small")
            im = grab().crop((x0, y0, x1, y1))
            scale = min(FW / im.width, FH / im.height)
            return {"ok": True, **encode(im, (round(im.width * scale), round(im.height * scale))),
                    "note": "zoomed view; click coordinates still use the full screenshot frame"}
        elif name == "som_screenshot":
            return {"ok": True, **screenshot(som=True)}
        elif name != "screenshot":
            raise ActionError(f"unknown action {name!r}")
    finally:
        for m in reversed(mods):
            for k in reversed(m.split("+")):
                xdo("keyup", k)
    if a.get("no_screenshot"):
        if a.get("_batch_intermediate") and name not in ("screenshot", "wait", "cursor_position", "zoom"):
            time.sleep(0.12)
        return {"ok": True}
    if name not in ("screenshot", "wait"):
        time.sleep(0.55 if name in ("left_click", "double_click") else 0.35 if name in ("key", "type") else 0.25)
    return {"ok": True, **screenshot()}


def guarded(a):
    if not isinstance(a, dict):
        return {"error": "expected an action object", "is_error": True}
    with cond:
        if state["mode"] == "human":
            return {"error": "human_in_control", "is_error": True, "reason": state["reason"],
                    "blocked": True, "hint": "The owner holds the desktop. End your turn; you will be told when they finish."}
    try:
        with lock:
            return act(a)
    except (ActionError, page.PageError, ValueError, KeyError, subprocess.TimeoutExpired) as e:
        return {"error": str(e)[:300], "is_error": True}


def safe_path(raw):
    p = Path(raw or "")
    if not p.is_absolute():
        raise ActionError("path must be absolute")
    real = p.resolve()
    if not any(real == r.resolve() or r.resolve() in real.parents for r in ROOTS):
        raise ActionError("path must be under /data/workspace or /home/desk")
    return real


def shell(body):
    command = body.get("command")
    if not isinstance(command, str) or not command.strip():
        return {"error": "command is required", "is_error": True}
    timeout = max(1, min(600, int(body.get("timeout") or 120)))
    p = subprocess.Popen(["bash", "-lc", command], cwd="/data/workspace", stdin=subprocess.DEVNULL,
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=SAFE_ENV, start_new_session=True)
    timer = threading.Timer(timeout, lambda: os.killpg(p.pid, signal.SIGKILL))
    timer.start()
    head, tail, size = b"", b"", 0
    try:
        for chunk in iter(lambda: p.stdout.read1(65536), b""):
            size += len(chunk)
            if len(head) < MAX_OUTPUT // 2:
                head += chunk
            else:
                tail = (tail + chunk)[-MAX_OUTPUT // 2:]
        p.wait()
    finally:
        timed_out = not timer.is_alive()
        timer.cancel()
    text = head.decode(errors="replace")
    if tail:
        text += ("\n[... output truncated ...]\n" if size > MAX_OUTPUT else "") + tail.decode(errors="replace")
    return {"exit_code": p.returncode, "output": text, **({"timed_out": True} if timed_out and p.returncode < 0 else {})}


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
        given = self.headers.get("authorization", "")
        return bool(TOKEN) and hmac.compare_digest(given.encode(), f"Bearer {TOKEN}".encode())

    def do_GET(self):
        url = urlparse(self.path)
        q = parse_qs(url.query)
        if not self.allowed():
            return self.reply({"error": "unauthorized", "is_error": True}, 401)
        if url.path == "/health":
            try:
                xdo("getdisplaygeometry", timeout=3)
                return self.reply({"ok": True, "data_ready": True, "mode": state["mode"], "size": [W, H], "scale": FW / W})
            except Exception:
                return self.reply({"ok": False}, 503)
        if url.path == "/mode":
            with cond:
                return self.reply({"mode": state["mode"], "reason": state["reason"], "since": state["since"], "last_result": state["result"]})
        if url.path == "/takeover/wait":
            seconds = max(0, min(600, float((q.get("timeout") or ["600"])[0])))
            with cond:
                cond.wait_for(lambda: state["mode"] == "agent", timeout=seconds)
                if state["mode"] == "human":
                    return self.reply({"timeout": True})
                result = dict(state["result"] or {"success": True})
            if result.get("success"):
                result["screenshot"] = screenshot()
            return self.reply(result)
        if url.path == "/runtimes":
            with rt_lock:
                dyn = [_serialize_runtime(r) for r in RUNTIMES.values()]
            return self.reply({
                "ok": True,
                "legacyDefault": _legacy_default_runtime(),
                "runtimes": dyn,
                "maxDynamicRuntimes": MAX_DYNAMIC_RUNTIMES,
                "idleTimeoutSec": RUNTIME_IDLE_SEC,
                "freeRamMb": free_ram_mb(),
            })
        if url.path.startswith("/runtimes/") and url.path.endswith("/status"):
            parts_u = url.path.strip("/").split("/")
            acc_id = parts_u[1] if len(parts_u) == 3 else ""
            with rt_lock:
                r = RUNTIMES.get(acc_id)
                if not r:
                    return self.reply({"ok": False, "accountId": acc_id, "state": "stopped", "tabs": []})
                info = _serialize_runtime(r)
            tabs = []
            if info["state"] == "running":
                try:
                    for t in _cdp_get_targets(info["cdpPort"], timeout=2.0):
                        tabs.append({"id": t.get("id", ""), "title": t.get("title", ""), "url": t.get("url", "")})
                except Exception:
                    pass
            return self.reply({"ok": info["state"] == "running", **info, "tabs": tabs})
        if url.path == "/fs/read":
            try:
                p = safe_path((q.get("path") or [""])[0])
                if not p.is_file():
                    raise ActionError("no such file")
                if p.stat().st_size > MAX_FILE:
                    raise ActionError("file is larger than 8 MiB")
                return self.reply(p.read_bytes(), mime="application/octet-stream")
            except (ActionError, OSError) as e:
                return self.reply({"error": str(e), "is_error": True}, 400)
        self.reply({"error": "not found", "is_error": True}, 404)

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        if not self.allowed() or length > 12 * 1024 * 1024:
            self.close_connection = True
            return self.reply({"error": "unauthorized", "is_error": True}, 401)
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
            assert isinstance(body, dict)
        except (ValueError, AssertionError):
            return self.reply({"error": "invalid JSON", "is_error": True}, 400)
        path = urlparse(self.path).path
        if path == "/action":
            t0 = time.monotonic()
            r = guarded(body)
            if isinstance(r, dict) and "timing_ms" not in r:
                r["timing_ms"] = round((time.monotonic() - t0) * 1000)
            return self.reply(r)
        if path == "/batch":
            t0 = time.monotonic()
            actions = (body.get("actions") or [])[:50]
            last_idx = len(actions) - 1
            results, failed = [], False
            for idx, a in enumerate(actions):
                if failed:
                    results.append({"error": "not executed: an earlier action failed", "is_error": True})
                    continue
                step = a
                if (
                    idx < last_idx
                    and isinstance(a, dict)
                    and a.get("action") not in ("screenshot", "zoom")
                    and not str(a.get("action") or "").startswith("page_")
                    and "no_screenshot" not in a
                ):
                    # Skip expensive scrot + JPEG encoding on intermediate batch actions.
                    step = {**a, "no_screenshot": True, "_batch_intermediate": True}
                r = guarded(step)
                failed = bool(r.get("is_error"))
                results.append(r)
            # One picture at the end is enough; the ones in between only cost tokens.
            for r in results[:-1]:
                if "image_b64" in r and not failed:
                    for k in ("image_b64", "format", "mime"):
                        r.pop(k, None)
            return self.reply({"results": results, "timing_ms": round((time.monotonic() - t0) * 1000)})
        if path == "/takeover":
            with cond:
                state.update(mode="human", reason=str(body.get("reason") or "")[:300], since=time.time(), result=None)
                cond.notify_all()
            return self.reply({"mode": "human", "reason": state["reason"]})
        if path == "/takeover/finish":
            with cond:
                state.update(mode="agent", since=time.time(),
                             result={"success": body.get("success") is not False, "note": str(body.get("note") or "")[:500]})
                cond.notify_all()
            return self.reply({"mode": "agent", **state["result"]})
        if path == "/fs/write":
            try:
                p = safe_path(body.get("path"))
                raw = base64.b64decode(body.get("data_b64") or "", validate=True)
                if len(raw) > MAX_FILE:
                    raise ActionError("file is larger than 8 MiB")
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(raw)
                return self.reply({"ok": True, "path": str(p), "bytes": len(raw)})
            except (ActionError, OSError, ValueError) as e:
                return self.reply({"error": str(e), "is_error": True}, 400)
        if path == "/runtimes/ensure":
            try:
                info = ensure_runtime(body.get("accountId"), body.get("startUrl") or "about:blank")
                return self.reply({"ok": True, "runtime": info})
            except ActionError as e:
                return self.reply({"ok": False, "error": str(e), "is_error": True}, 400)
        if path.startswith("/runtimes/"):
            parts_p = path.strip("/").split("/")
            if len(parts_p) == 3 and parts_p[2] == "stop":
                return self.reply(stop_runtime(parts_p[1]))
            if len(parts_p) == 3 and parts_p[2] == "takeover":
                acc_id = parts_p[1]
                with rt_lock:
                    r = RUNTIMES.get(acc_id)
                    if not r:
                        return self.reply({"ok": False, "error": "runtime not running"}, 404)
                    r["mode"] = "human"
                    r["reason"] = str(body.get("reason") or "")[:300]
                    r["lastActivityAt"] = time.time()
                    return self.reply({"ok": True, "accountId": acc_id, "mode": "human", "reason": r["reason"]})
            if len(parts_p) == 4 and parts_p[2] == "takeover" and parts_p[3] == "finish":
                acc_id = parts_p[1]
                with rt_lock:
                    r = RUNTIMES.get(acc_id)
                    if not r:
                        return self.reply({"ok": False, "error": "runtime not running"}, 404)
                    r["mode"] = "agent"
                    r["reason"] = ""
                    r["lastActivityAt"] = time.time()
                    return self.reply({"ok": True, "accountId": acc_id, "mode": "agent"})
            if len(parts_p) == 3 and parts_p[2] == "open":
                acc_id = parts_p[1]
                target_url = str(body.get("url") or "about:blank").strip()
                with rt_lock:
                    r = RUNTIMES.get(acc_id)
                    if not r:
                        return self.reply({"ok": False, "error": "runtime not running"}, 404)
                    r["lastActivityAt"] = time.time()
                    cdp_port = r["cdpPort"]
                try:
                    _cdp_send_one(cdp_port, "Target.createTarget", {"url": target_url})
                    return self.reply({"ok": True, "accountId": acc_id, "url": target_url})
                except Exception as e:
                    return self.reply({"ok": False, "error": str(e)}, 500)
        if path == "/exec":
            return self.reply(shell(body))
        self.reply({"error": "not found", "is_error": True}, 404)


if __name__ == "__main__":
    if not TOKEN:
        raise SystemExit("DESKTOP_TOKEN is required")
    threading.Thread(target=_idle_reaper, daemon=True).start()
    ThreadingHTTPServer((os.environ.get("DESKTOPD_HOST", "0.0.0.0"), int(os.environ.get("DESKTOPD_PORT", "5911"))), Handler).serve_forever()
