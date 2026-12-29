#!/usr/bin/env python3
"""desktopd: a small HTTP API that drives one X display with xdotool.

Implements the REST contract packages/computer/src/desktopd.ts expects (/health, /action,
/batch, /mode, /takeover, /takeover/wait, /fs/read, /fs/write) and adds two routes of our own:
/takeover/finish (the owner hands the desktop back) and /exec (the agent's shell, which runs
here because this container holds no credentials).

Every route needs the shared token. Pages open in the browser on this same machine could
otherwise call the API on loopback.
"""
import base64, hmac, io, json, os, re, signal, subprocess, threading, time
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

lock = threading.RLock()
cond = threading.Condition()
state = {"mode": "agent", "reason": None, "since": time.time(), "result": None}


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
        if path == "/exec":
            return self.reply(shell(body))
        self.reply({"error": "not found", "is_error": True}, 404)


if __name__ == "__main__":
    if not TOKEN:
        raise SystemExit("DESKTOP_TOKEN is required")
    ThreadingHTTPServer((os.environ.get("DESKTOPD_HOST", "0.0.0.0"), int(os.environ.get("DESKTOPD_PORT", "5911"))), Handler).serve_forever()
