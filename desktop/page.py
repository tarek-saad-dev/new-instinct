"""Reads the page in the visible tab as text with numbered controls, and acts on them by number.

A screenshot is useless to a model that cannot see, and guessing pixels is the usual mistake of one that
can. This talks to the browser's own debugging port, which listens on this container's loopback only.
"""
import base64, hashlib, http.client, json, os, socket, struct, time
from pathlib import Path
from urllib.parse import quote, urlparse

PORT = int(os.environ.get("BROWSER_DEBUG_PORT", "9222"))
CAP = 7000


class PageError(Exception):
    pass


READ = r"""(() => {
  const els = [], lines = []; let line = '', at = null, first = -1;
  const flush = () => { const t = line.replace(/\s+/g, ' ').trim(); if (t && t !== lines.at(-1)) { if (first < 0 && at && at.bottom > 0) first = lines.length; lines.push(t.slice(0, 600)); } line = ''; at = null; };
  const ROLES = /^(button|link|tab|menuitem|menuitemcheckbox|menuitemradio|option|checkbox|radio|switch|combobox|textbox|searchbox|slider|spinbutton)$/;
  const clean = (s, n = 120) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const byId = (el, a) => (el.getAttribute(a) || '').split(/\s+/).map((i) => i && el.getRootNode().getElementById?.(i)?.innerText).filter(Boolean).join(' ');
  const name = (el) => clean(byId(el, 'aria-labelledby') || el.getAttribute('aria-label') || [...(el.labels || [])].map((l) => l.innerText).join(' ') || (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ? (/^(submit|button|reset)$/.test(el.type) ? el.value : el.placeholder) : el.innerText) || el.title || el.getAttribute('data-testid') || el.querySelector?.('img[alt]')?.alt || el.querySelector?.('svg title')?.textContent || el.querySelector?.('svg')?.getAttribute?.('aria-label') || (el.getAttribute('aria-haspopup') ? 'menu (' + el.getAttribute('aria-haspopup') + ')' : '') || el.name || el.id || (el.querySelector?.('svg') ? 'icon' : ''));
  const shown = (el) => { if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: false })) return false; const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
  const kind = (el) => {
    const t = el.tagName, role = el.getAttribute('role') || '';
    if (t === 'VIDEO') return 'video';
    if (t === 'INPUT') return el.type === 'hidden' ? '' : { checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button', reset: 'button', image: 'button', file: 'file field', range: 'slider' }[el.type] || (el.type === 'text' ? 'field' : el.type + ' field');
    if (t === 'TEXTAREA') return 'field'; if (t === 'SELECT') return 'list'; if (t === 'BUTTON' || t === 'SUMMARY') return role && ROLES.test(role) ? role : 'button';
    if (ROLES.test(role)) return role === 'textbox' || role === 'searchbox' ? 'field' : role;
    if (t === 'A' && el.hasAttribute('href')) return 'link';
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return 'field';
    if (el.hasAttribute('onclick') || (getComputedStyle(el).cursor === 'pointer' && el.parentElement && getComputedStyle(el.parentElement).cursor !== 'pointer' && !el.closest('a[href],button,label,[role=button]') && !el.querySelector('a[href],button,input,select,textarea'))) return 'button';
    return '';
  };
  const control = (el, k) => {
    els.push(el); let s = `[${els.length}] ${k} "${name(el)}"`;
    if (el.tagName === 'SELECT') s += ` = "${clean(el.selectedOptions[0]?.text)}" (choices: ${[...el.options].slice(0, 25).map((o) => clean(o.text, 50)).join(' | ')}${el.options.length > 25 ? ' | …' : ''})`;
    else if (k.endsWith('field') || k === 'slider') { const v = el.type === 'password' ? (el.value ? '(filled)' : '') : el.type === 'file' ? [...el.files].map((f) => f.name).join(', ') : el.value ?? el.innerText; s += ` = "${clean(v, 300)}"`; }
    if (el.checked === true || el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true') s += ' (on)';
    else if (k === 'checkbox' || k === 'radio' || k === 'switch') s += ' (off)';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') s += ' (disabled)';
    if (el.required) s += ' (required)';
    if (el.validationMessage && el.matches?.(':user-invalid')) s += ` (wrong: ${clean(el.validationMessage)})`;
    return s;
  };
  const skip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'SVG', 'OPTION']); let done = null;
  const walk = (n, inside) => {
    if (n === done || lines.length > 6000) return;
    if (n.nodeType === 3) { if (!inside && n.data.trim()) { at ||= n.parentElement?.getBoundingClientRect(); line += n.data; } return; }
    if (n.nodeType === 11) { for (const c of n.childNodes) walk(c, inside); return; }
    if (n.nodeType !== 1 || skip.has(n.tagName.toUpperCase())) return;
    const css = getComputedStyle(n); if (css.display === 'none') return;
    const see = shown(n), cell = css.display === 'table-cell', block = !cell && !/^(inline|contents)/.test(css.display) || n.tagName === 'BR';
    if (block) flush();
    if (n.tagName === 'IFRAME') { let d = null; try { d = n.contentDocument; } catch {} if (see) { if (d?.body) walk(d.body, false); else if (n.getBoundingClientRect().height > 40) { let h = ''; try { h = new URL(n.src).host; } catch {} lines.push(`(a frame from ${h || 'another site'}: only the picture shows what is in it)`); } } return; }
    const k = see && els.length < 500 && !inside ? kind(n) : '';
    if (k) { flush(); at = n.getBoundingClientRect(); line = control(n, k); flush(); }
    else if (n.tagName === 'IMG' && see && n.alt && !inside) line += ` (picture: ${clean(n.alt)}) `;
    else if (/^H[1-6]$/.test(n.tagName) && see) line += '# ';
    const hidden = css.visibility !== 'visible' || (css.opacity === '0');
    const within = inside || (k && k !== 'field') || (k && /^(INPUT|TEXTAREA|SELECT)$/.test(n.tagName)) || k === 'field';
    if (n.shadowRoot) walk(n.shadowRoot, within);
    if (n.tagName === 'SLOT') for (const c of n.assignedNodes()) walk(c, within || hidden); else if (n.tagName !== 'SELECT' && n.tagName !== 'TEXTAREA') for (const c of n.childNodes) if (!n.shadowRoot) walk(c, within || (hidden && c.nodeType === 3));
    if (cell) line += ' | '; else if (block) flush();
  };
  // What lies over the page comes first: nothing under it can be clicked.
  let over = [...document.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]')].filter(shown).at(-1);
  if (!over) for (let e = document.elementFromPoint(innerWidth / 2, innerHeight / 2); e && e !== document.body && e !== document.documentElement; e = e.parentElement) if (getComputedStyle(e).position === 'fixed') over = e;
  let popup = 0; if (over) { walk(over, false); flush(); popup = lines.length; done = over; first = -1; }
  if (document.body) walk(document.body, false); flush();
  const vids = [...document.querySelectorAll('video')].filter(shown).slice(0, 6);
  if (vids.length) {
    lines.push('Media on page: ' + vids.map((v, i) => `video#${i + 1}(${v.videoWidth || 0}x${v.videoHeight || 0}, dur=${isFinite(v.duration) ? Math.round(v.duration) + 's' : '?'}, ready=${v.readyState})`).join(', ') + ' — use browser_media to inspect or save');
  }
  const h = document.documentElement.scrollHeight, y = Math.round(scrollY + innerHeight);
  return { els, info: JSON.stringify({ title: document.title, url: location.href, loading: document.readyState !== 'complete', popup, first: Math.max(first, popup), lines, scroll: h > innerHeight + 5 ? Math.min(100, Math.round((100 * y) / h)) : 100 }) };
})()"""

PLACE = r"""function () {
  if (!this.isConnected) return { gone: true };
  this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  if (this.disabled || this.getAttribute('aria-disabled') === 'true') return { why: 'it is disabled' };
  if (this.tagName === 'SELECT') return { why: 'it is a list: use browser_fill with one of its choices' };
  const r = [...this.getClientRects()].find((r) => r.width > 1 && r.height > 1) || this.getBoundingClientRect(); let x = r.left + r.width / 2, y = r.top + r.height / 2;
  const top = this.getRootNode().elementFromPoint?.(x, y);
  if (top && top !== this && !this.contains(top) && !top.contains(this) && ![...(this.labels || [])].some((l) => l.contains(top))) return { why: 'it is covered by something else: "' + (top.innerText || top.getAttribute('aria-label') || top.tagName).replace(/\s+/g, ' ').trim().slice(0, 120) + '". Deal with that first' };
  for (let w = this.ownerDocument.defaultView; w && w !== w.parent && w.frameElement; w = w.parent) { const f = w.frameElement.getBoundingClientRect(); x += f.left; y += f.top; }
  return { x, y };
}"""

FILL = r"""function (text) {
  if (!this.isConnected) return { gone: true };
  this.scrollIntoView({ block: 'center', behavior: 'instant' });
  const fire = () => { for (const t of ['input', 'change']) this.dispatchEvent(new Event(t, { bubbles: true })); };
  const n = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  if (this.disabled || this.readOnly) return { why: this.disabled ? 'it is disabled' : 'it cannot be typed in; click it instead' };
  if (this.tagName === 'SELECT') {
    const all = [...this.options], o = all.find((o) => n(o.text) === n(text) || o.value === text) || all.filter((o) => n(o.text).includes(n(text)))[0];
    if (!o) return { why: 'no such choice. The choices: ' + all.slice(0, 40).map((o) => o.text.trim()).join(' | ') };
    o.selected = true; fire(); return { ok: true };
  }
  if (/^(checkbox|radio|button|submit|reset|file|image)$/.test(this.type)) return { why: this.type === 'file' ? 'a file cannot be typed' : 'use browser_click on it' };
  if (/^(date|time|datetime-local|month|week|range|color)$/.test(this.type)) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(this, text); fire();
    return this.value === text || this.type === 'range' ? { ok: true } : { why: 'wrong form for this field. Use ' + ({ date: 'YYYY-MM-DD', time: 'HH:MM (24 hours)', 'datetime-local': 'YYYY-MM-DDTHH:MM', month: 'YYYY-MM', week: 'YYYY-W01', color: '#rrggbb' })[this.type] };
  }
  if (!('value' in this) && !this.isContentEditable) { const f = this.querySelector('input,textarea,[contenteditable]'); if (!f) return { why: 'it is not a field' }; f.focus(); f.select?.(); return { type: true }; }
  this.focus(); if (this.select) this.select(); else getSelection().selectAllChildren(this);
  return { type: true };
}"""


class Tab:
    """One debugging connection, a request at a time."""

    def __init__(self, target):
        self.id, self.n, self.dialog = target["id"], 0, None
        self.s = socket.create_connection(("127.0.0.1", PORT), timeout=5)
        path = "/" + target["webSocketDebuggerUrl"].split("/", 3)[3]
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall(f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode())
        self.f = self.s.makefile("rb")
        if b" 101 " not in self.f.readline():
            raise PageError("the browser refused the connection")
        while self.f.readline() not in (b"\r\n", b""):
            pass
        self.call("Page.enable")

    def send(self, op, data):
        mask = os.urandom(4)
        n = len(data)
        head = bytes([0x80 | op]) + (bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack(">H", n) if n < 65536 else bytes([0x80 | 127]) + struct.pack(">Q", n))
        self.s.sendall(head + mask + (int.from_bytes(data, "big") ^ int.from_bytes((mask * (n // 4 + 1))[:n], "big")).to_bytes(n, "big"))

    def frame(self):
        def need(n):
            b = self.f.read(n)
            if len(b) != n:
                raise OSError("closed")
            return b
        whole = b""
        while True:
            a, b = need(2)
            n = b & 127
            n = struct.unpack(">H", need(2))[0] if n == 126 else struct.unpack(">Q", need(8))[0] if n == 127 else n
            data = need(n)
            if a & 15 == 8:
                raise OSError("closed")
            if a & 15 == 9:
                self.send(10, data)
            elif a & 15 < 3:
                whole += data
                if a & 0x80:
                    return json.loads(whole)

    def call(self, method, params=None, seconds=8):
        """None when a message box of the page came up instead of an answer."""
        self.n += 1
        mine = self.n
        self.send(1, json.dumps({"id": mine, "method": method, "params": params or {}}).encode())
        end = time.time() + seconds
        while True:
            self.s.settimeout(max(0.05, end - time.time()))
            m = self.frame()
            if m.get("method") == "Page.javascriptDialogOpening":
                self.dialog = {"type": m["params"].get("type"), "text": str(m["params"].get("message"))[:1000]}
                if method != "Page.handleJavaScriptDialog":
                    return None
            elif m.get("method") == "Page.javascriptDialogClosed":
                self.dialog = None
            elif m.get("id") == mine:
                if "error" in m:
                    raise PageError(m["error"].get("message", "failed"))
                return m.get("result", {})

    def close(self):
        try:
            self.s.close()
        except OSError:
            pass


tab = None
refs = []


def targets():
    c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=5)
    try:
        c.request("GET", "/json/list")
        return [t for t in json.loads(c.getresponse().read()) if t.get("type") == "page" and t.get("webSocketDebuggerUrl")]
    finally:
        c.close()


def current():
    """The tab on the screen."""
    global tab, refs
    if tab and tab.dialog:
        return tab
    all_ = targets()
    for t in ([t for t in all_ if tab and t["id"] == tab.id] + [t for t in all_ if not tab or t["id"] != tab.id])[:12]:
        c = tab if tab and tab.id == t["id"] else Tab(t)
        try:
            r = c.call("Runtime.evaluate", {"expression": "document.visibilityState", "returnByValue": True}, 4)
            if r is None or r.get("result", {}).get("value") == "visible":
                if c is not tab:
                    if tab:
                        tab.close()
                    tab, refs = c, []
                return tab
        except OSError:
            pass
        if c is not tab:
            c.close()
        else:
            c.close()
            tab, refs = None, []
    raise PageError("no page is open")


def box(t):
    return {"ok": True, "text": f'The page shows a message box ({t.dialog["type"]}): "{t.dialog["text"]}"\nAnswer it with browser_dialog. Nothing else works until then.'}


def read(start=None):
    global refs
    t = current()
    if t.dialog:
        return box(t)
    r = t.call("Runtime.evaluate", {"expression": READ}, 12)
    if r is None:
        return box(t)
    if "exceptionDetails" in r:
        raise PageError("this page cannot be read as text")
    got = {p["name"]: p["value"] for p in t.call("Runtime.getProperties", {"objectId": r["result"]["objectId"], "ownProperties": True})["result"] if "value" in p}
    found = []
    for p in t.call("Runtime.getProperties", {"objectId": got["els"]["objectId"], "ownProperties": True})["result"]:
        if p["name"].isdigit():
            found.append((int(p["name"]), p["value"]["objectId"]))
    refs = [o for _, o in sorted(found)]
    d = json.loads(got["info"]["value"])
    lines = d["lines"]
    whole = sum(len(x) + 1 for x in lines) <= CAP
    begin = 0 if whole else max(0, min(len(lines), start - 1)) if start else d["first"]
    head = [] if whole or begin < d["popup"] else lines[: d["popup"]]
    out, room, end = [], CAP - sum(len(x) + 1 for x in head), begin
    while end < len(lines) and room > len(lines[end]):
        room -= len(lines[end]) + 1
        out.append(lines[end])
        end += 1
    text = [f'Page: {d["title"]}', f'Address: {d["url"][:500]}']
    if d["loading"]:
        text.append("(still loading: read it again in a moment)")
    if d["popup"]:
        text.append(f'(something lies over the page; it is the first {d["popup"]} lines. Close or answer it first)')
    if not whole:
        text.append(f"(lines {begin + 1} to {end} of {len(lines)}; the others: browser_read with from)")
    if d["scroll"] < 100:
        text.append("(the page continues below; some sites load more when the end is reached: browser_key End)")
    return {"ok": True, "text": "\n".join([*text, "", *head, *out])}


def element(ref):
    if not isinstance(ref, int) or isinstance(ref, bool):
        raise PageError("ref must be the number in [ ] before the control")
    t = current()
    if t.dialog:
        raise PageError(box(t)["text"])
    if not 1 <= ref <= len(refs):
        raise PageError("there is no control with this number on the page as it was last read: use browser_read")
    return t, refs[ref - 1]


def on(t, obj, code, *args):
    try:
        r = t.call("Runtime.callFunctionOn", {"objectId": obj, "functionDeclaration": code, "arguments": [{"value": a} for a in args], "returnByValue": True, "userGesture": True})
    except PageError:
        raise PageError("the page changed since it was read: use browser_read")
    v = r and r.get("result", {}).get("value")
    if r is None:
        return {}
    if not v or v.get("gone"):
        raise PageError("the page changed since it was read: use browser_read")
    if v.get("why"):
        raise PageError(f'nothing was done: {v["why"]}')
    return v


def click(ref, double=False):
    t, obj = element(ref)
    p = on(t, obj, PLACE)
    if t.dialog:
        return
    for n in range(1, 3 if double else 2):
        for kind in ("mouseMoved", "mousePressed", "mouseReleased"):
            if t.call("Input.dispatchMouseEvent", {"type": kind, "x": p["x"], "y": p["y"], "button": "none" if kind == "mouseMoved" else "left", "clickCount": n}) is None:
                return


def hover(ref):
    t, obj = element(ref)
    p = on(t, obj, PLACE)
    if t.dialog:
        return
    t.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": p["x"], "y": p["y"], "button": "none", "clickCount": 0})


def som_boxes():
    """Return viewport bounding boxes for currently indexed controls (for Set-of-Marks visual grounding)."""
    if not refs:
        try:
            read()
        except Exception:
            return []
    t = current()
    boxes = []
    for idx, obj in enumerate(refs[:80], start=1):
        try:
            r = t.call(
                "Runtime.callFunctionOn",
                {
                    "objectId": obj,
                    "functionDeclaration": "function(){if(!this.isConnected)return null;const r=this.getBoundingClientRect();if(r.width<2||r.height<2||r.bottom<0||r.top>innerHeight)return null;return {x:r.left,y:r.top,w:r.width,h:r.height};}",
                    "returnByValue": True,
                },
                1.5,
            )
            v = r and r.get("result", {}).get("value")
            if isinstance(v, dict):
                boxes.append({"ref": idx, **v})
        except Exception:
            continue
    return boxes


MEDIA_JS = r"""(async (downloadIdx) => {
  const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 40 && r.height > 40; };
  const items = [];
  for (const v of document.querySelectorAll('video')) {
    if (!shown(v)) continue;
    const src = v.currentSrc || v.src || v.querySelector('source')?.src || '';
    items.push({ kind: 'video', src, width: v.videoWidth || Math.round(v.getBoundingClientRect().width), height: v.videoHeight || Math.round(v.getBoundingClientRect().height), duration: isFinite(v.duration) ? Number(v.duration.toFixed(2)) : null, readyState: v.readyState, paused: v.paused });
  }
  for (const img of document.querySelectorAll('img')) {
    const r = img.getBoundingClientRect();
    if (r.width < 180 || r.height < 180) continue;
    const src = img.currentSrc || img.src || '';
    if (!src || src.startsWith('data:image/svg')) continue;
    items.push({ kind: 'image', src, width: img.naturalWidth || Math.round(r.width), height: img.naturalHeight || Math.round(r.height), alt: (img.alt || '').slice(0, 80) });
  }
  const out = { url: location.href, items: items.slice(0, 15) };
  if (typeof downloadIdx === 'number' && downloadIdx >= 1 && downloadIdx <= out.items.length) {
    const target = out.items[downloadIdx - 1];
    if (!target.src) { out.downloadError = 'selected media element has no readable src URL'; return JSON.stringify(out); }
    try {
      const resp = await fetch(target.src, { credentials: 'include' });
      if (!resp.ok) { out.downloadError = 'HTTP ' + resp.status; return JSON.stringify(out); }
      const blob = await resp.blob();
      if (blob.size > 25 * 1024 * 1024) { out.downloadError = 'media larger than 25MB limit (' + blob.size + ' bytes)'; return JSON.stringify(out); }
      const ab = await blob.arrayBuffer();
      const bytes = new Uint8Array(ab);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
      out.downloaded = { kind: target.kind, mime: blob.type || (target.kind === 'video' ? 'video/mp4' : 'image/png'), bytes: blob.size, base64: btoa(bin) };
    } catch (e) {
      out.downloadError = String(e && e.message || e);
    }
  }
  return JSON.stringify(out);
})"""


def list_recent_downloads():
    found = []
    for folder in (Path("/home/desk/Downloads"), Path("/data/workspace/downloads")):
        if not folder.exists():
            continue
        for p in folder.iterdir():
            if p.is_file() and not p.name.endswith(".crdownload"):
                st = p.stat()
                found.append({"path": str(p), "name": p.name, "bytes": st.st_size, "mtime": round(st.st_mtime)})
    found.sort(key=lambda x: x["mtime"], reverse=True)
    return found[:10]


def media_info(download_index=None):
    t = current()
    arg = str(int(download_index)) if isinstance(download_index, int) and download_index >= 1 else "null"
    r = t.call("Runtime.evaluate", {"expression": f"({MEDIA_JS})({arg})", "awaitPromise": True, "returnByValue": True}, 25)
    data = json.loads((r or {}).get("result", {}).get("value") or "{}")
    saved_file = None
    if isinstance(data.get("downloaded"), dict) and data["downloaded"].get("base64"):
        dl = data.pop("downloaded")
        raw = base64.b64decode(dl["base64"])
        mime = str(dl.get("mime") or "")
        ext = "mp4" if "mp4" in mime else "webm" if "webm" in mime else "jpg" if "jpeg" in mime else "webp" if "webp" in mime else ("mp4" if dl.get("kind") == "video" else "png")
        out_dir = Path("/data/workspace/downloads")
        out_dir.mkdir(parents=True, exist_ok=True)
        out_path = out_dir / f"media_{int(time.time())}.{ext}"
        out_path.write_bytes(raw)
        saved_file = {"path": str(out_path), "bytes": len(raw), "mime": mime, "sha256": hashlib.sha256(raw).hexdigest()}
    return {
        "ok": True,
        "text": json.dumps(
            {
                "url": data.get("url", ""),
                "media": data.get("items", []),
                "recentDownloads": list_recent_downloads(),
                **({"savedFile": saved_file} if saved_file else {}),
                **({"downloadError": data["downloadError"]} if data.get("downloadError") else {}),
            },
            ensure_ascii=False,
        ),
    }


def fill(ref, text, submit=False):
    if not isinstance(text, str):
        raise PageError("text is required")
    t, obj = element(ref)
    if on(t, obj, FILL, text).get("type"):
        if text:
            t.call("Input.insertText", {"text": text})
        else:
            press(t, "Delete", 46)
    if submit and not t.dialog:
        press(t, "Enter", 13, "\r")


def press(t, key, code, text=None):
    for kind in ("keyDown", "keyUp"):
        if t.call("Input.dispatchKeyEvent", {"type": kind, "key": key, "code": key, "windowsVirtualKeyCode": code, **({"text": text} if text and kind == "keyDown" else {})}) is None:
            return


def dialog(accept, text=None):
    t = current()
    if not t.dialog:
        raise PageError("no message box is open")
    t.call("Page.handleJavaScriptDialog", {"accept": accept is not False, **({"promptText": text} if isinstance(text, str) else {})})
    t.dialog = None


def forget():
    global tab, refs
    if tab:
        tab.close()
    tab, refs = None, []


WAIT_SETTLE = r"""(() => new Promise((resolve) => {
  const quietMs = 110;
  const maxMs = 850;
  let timer = null;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    try { obs.disconnect(); } catch {}
    clearTimeout(timer);
    clearTimeout(hard);
    resolve(true);
  };
  const bump = () => {
    clearTimeout(timer);
    timer = setTimeout(finish, quietMs);
  };
  const obs = new MutationObserver(bump);
  if (document.body) obs.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
  const hard = setTimeout(finish, maxMs);
  bump();
}))()"""


def wait_settled(t, action_name, submit=False):
    """Event-driven DOM settle wait replacing blind 900ms sleeps.
    - Non-submit fill: 60ms micro-settle (saves ~840ms per field!)
    - Click / submit / dialog: in-page MutationObserver settle (returns in ~120-200ms on local UI updates!)
    """
    if action_name == "page_fill" and not submit:
        time.sleep(0.06)
        return
    try:
        t.call("Runtime.evaluate", {"expression": WAIT_SETTLE, "awaitPromise": True, "returnByValue": True}, 2.5)
    except Exception:
        # Navigation destroyed execution context mid-settle -> brief grace wait for new document
        time.sleep(0.25)


def new_target(url):
    """Open a new browser tab directly via Chrome DevTools HTTP API (zero X11 typing)."""
    c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=5)
    try:
        encoded = quote(url, safe="")
        c.request("PUT", f"/json/new?{encoded}")
        resp = c.getresponse()
        raw = resp.read()
        if resp.status == 405:
            c.close()
            c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=5)
            c.request("GET", f"/json/new?{encoded}")
            raw = c.getresponse().read()
        return json.loads(raw)
    finally:
        c.close()


def open_url(url, new_tab=False):
    """Navigate natively via CDP (Page.navigate / /json/new) — zero dropped URL characters, zero blind 3.5s sleep."""
    global tab, refs
    if not isinstance(url, str) or not url.strip():
        raise PageError("url is required")
    parsed = urlparse(url.strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise PageError("only valid http and https addresses can be opened")
    clean_url = url.strip()

    if new_tab:
        target = new_target(clean_url)
        if not target.get("webSocketDebuggerUrl"):
            raise PageError("could not open a new browser tab")
        if tab:
            tab.close()
        tab, refs = Tab(target), []
        tab.call("Page.bringToFront")
        t = tab
    else:
        try:
            t = current()
        except PageError:
            target = new_target(clean_url)
            if not target.get("webSocketDebuggerUrl"):
                raise PageError("no browser tab available")
            tab, refs = Tab(target), []
            tab.call("Page.bringToFront")
            t = tab
        else:
            t.call("Page.bringToFront")
            nav = t.call("Page.navigate", {"url": clean_url}, 15)
            if isinstance(nav, dict) and nav.get("errorText"):
                raise PageError(f"could not open address ({nav['errorText']})")
            refs = []

    # Event-driven readiness wait: exit as soon as document is interactive/complete with body text (max ~5s)
    deadline = time.time() + 5.0
    while time.time() < deadline:
        try:
            probe = t.call(
                "Runtime.evaluate",
                {
                    "expression": "JSON.stringify({state: document.readyState, href: location.href, len: (document.body?.innerText || '').trim().length})",
                    "returnByValue": True,
                },
                2.5,
            )
            if probe is None:
                return  # dialog opened
            val = json.loads(probe.get("result", {}).get("value") or "{}")
            href = str(val.get("href") or "")
            ready = val.get("state") in ("interactive", "complete")
            has_body = int(val.get("len") or 0) > 20
            if href and href != "about:blank" and ready and (has_body or val.get("state") == "complete"):
                break
        except Exception:
            pass
        time.sleep(0.12)

    wait_settled(t, "page_open", submit=True)


def do(a):
    """One action by name; a lost connection is opened again once for a reading, never for a click."""
    t0 = time.time()
    name = a.get("action")
    submit = a.get("submit") is True
    try:
        if name == "page_open":
            open_url(a.get("url"), a.get("new_tab") is True)
        elif name == "page_click":
            click(a.get("ref"), a.get("double") is True)
        elif name == "page_hover":
            hover(a.get("ref"))
        elif name == "page_media":
            return media_info(a.get("download_index"))
        elif name == "page_fill":
            fill(a.get("ref"), a.get("text"), submit)
        elif name == "page_dialog":
            dialog(a.get("accept"), a.get("text"))
    except (OSError, ValueError) as e:
        forget()
        raise PageError(f"the browser did not answer ({type(e).__name__}); look at the page before repeating anything")
    if name not in ("page_read", "page_open"):
        try:
            t_cur = current()
            if not t_cur.dialog:
                wait_settled(t_cur, name, submit=submit)
        except Exception:
            time.sleep(0.2)
    for last in (False, True):
        try:
            r = read(a.get("from") if isinstance(a.get("from"), int) else None)
            # A page that is just arriving gets quick 200ms checks instead of 800ms blind sleeps.
            for _ in range(8):
                if "(still loading" not in r["text"] and r["text"].count("\n") > 3:
                    break
                time.sleep(0.2)
                r = read()
            if name == "page_open" and isinstance(r.get("text"), str):
                for line in r["text"].splitlines()[:4]:
                    if line.startswith("Address: "):
                        r["final_url"] = line[9:].strip()
                        break
            r["timing_ms"] = round((time.time() - t0) * 1000)
            return r
        except (OSError, ValueError, KeyError, TypeError) as e:
            forget()
            if last:
                raise PageError(f"the page could not be read ({type(e).__name__})")
        except PageError as e:
            if last or "context" not in str(e).lower():
                raise
            time.sleep(0.35)
