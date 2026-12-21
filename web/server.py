"""Truth Benchmark web server.

Bridges the unmodified Tauri frontend to a Linux host: POST /api/invoke
replaces Tauri's invoke(), the /api/ws WebSocket replaces Tauri Channels,
and a few REST endpoints replace the native save/open dialogs. Everything
else — the UI, the benchmark logic in engine.py, storage and grading in
store.py — behaves like the desktop app.
"""
from __future__ import annotations

import asyncio
import json
import os
import time
import traceback
import uuid as uuid_module
from html import escape as html_escape
from pathlib import Path
from urllib.parse import urlsplit

import engine
import store
from engine import BenchError
from fastapi import FastAPI, File, Form, Request, UploadFile, WebSocket
from fastapi.responses import JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles

REPO = Path(__file__).resolve().parent.parent
DIST = REPO / "dist"
DATA = store.DATA
UPLOADS = DATA / "uploads"
PREFS_FILE = DATA / "web-prefs.json"
KEYS_FILE = DATA / "api-keys.json"
CONN_FILE = DATA / "connections.json"


# --------------------------------------------------------------------------
# Server-side API key + last-connection store.
#
# The upstream UI deliberately never persists API keys (the key input is
# cleared on dialog close). For a self-hosted server the user asked for the
# key to be remembered, so keys live here instead: mode 0600 JSON on the
# host, injected only when a request arrives with an empty key field, never
# returned to any browser, never written into run records or exports.

def _read_json_file(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_private_json(path: Path, value: dict) -> None:
    DATA.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=1), encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def _url_variants(url) -> list:
    """Normalized aliases of one base URL (trailing slash, /v1 suffix)."""
    try:
        parts = urlsplit(str(url).strip())
        if parts.scheme not in ("http", "https") or not parts.hostname:
            return []
        port = f":{parts.port}" if parts.port else ""
        path = parts.path.rstrip("/")
        base = f"{parts.scheme.lower()}://{parts.hostname.lower()}{port}{path}"
        out = {base, base + "/v1" if not path.endswith("/v1") else base[:-3]}
        return sorted(out)
    except ValueError:
        return []


def saved_key_for(url) -> str:
    variants = set(_url_variants(url))
    if not variants:
        return ""
    keys = _read_json_file(KEYS_FILE).get("keys")
    if not isinstance(keys, dict):
        return ""
    for variant in variants:
        value = keys.get(variant)
        if isinstance(value, str) and value:
            return value
    return ""


def remember_key(url, key) -> None:
    key = str(key or "").strip()
    variants = _url_variants(url)
    if not key or not variants:
        return
    data = _read_json_file(KEYS_FILE)
    existing = data.get("keys")
    keys = existing if isinstance(existing, dict) else {}
    for variant in variants:
        keys[variant] = key
    data["keys"] = keys
    _write_private_json(KEYS_FILE, data)


def forget_key(url) -> None:
    variants = set(_url_variants(url))
    data = _read_json_file(KEYS_FILE)
    existing = data.get("keys")
    keys = existing if isinstance(existing, dict) else {}
    changed = False
    for variant in list(keys):
        if variant in variants:
            del keys[variant]
            changed = True
    if changed:
        data["keys"] = keys
        _write_private_json(KEYS_FILE, data)


def remember_connection(url, model=None) -> None:
    url = str(url or "").strip()
    if not url:
        return
    entry = {"url": url, "ts": int(time.time() * 1000)}
    if model:
        entry["model"] = str(model)
    data = _read_json_file(CONN_FILE)
    data["last"] = entry
    _write_private_json(CONN_FILE, data)


def saved_connection():
    last = _read_json_file(CONN_FILE).get("last")
    if isinstance(last, dict) and isinstance(last.get("url"), str) and last["url"]:
        return {"url": last["url"], "model": str(last.get("model") or "")}
    return None


def _mask_key(key: str) -> str:
    return key[:4] + "…" + key[-2:] if len(key) > 8 else "••••••"

app = FastAPI()


# --------------------------------------------------------------------------
# WebSocket hub — ordered per-connection delivery of Channel payloads.


class Conn:
    """One browser WebSocket with a FIFO queue so deltas never interleave."""

    def __init__(self, ws):
        self.ws = ws
        self.queue: asyncio.Queue = asyncio.Queue(maxsize=8192)
        self.task = asyncio.get_running_loop().create_task(self._pump())

    async def _pump(self):
        while True:
            msg = await self.queue.get()
            if msg is None:
                return
            try:
                await self.ws.send_json(msg)
            except Exception:
                return

    def push(self, msg):
        try:
            self.queue.put_nowait(msg)
        except asyncio.QueueFull:
            pass  # a stalled browser must not wedge the benchmark loop

    def close(self):
        try:
            self.queue.put_nowait(None)
        except Exception:
            pass
        if not self.task.done():
            self.task.cancel()


class Hub:
    def __init__(self):
        self.channels: dict[str, set[Conn]] = {}
        self.pending: dict[str, list] = {}  # payloads before the tab registers

    def bind(self, cid, conn):
        self.channels.setdefault(cid, set()).add(conn)
        for msg in self.pending.pop(cid, []):
            conn.push(msg)

    def unbind(self, cid, conn):
        conns = self.channels.get(cid)
        if conns:
            conns.discard(conn)
            if not conns:
                del self.channels[cid]

    def send(self, cid, payload):
        msg = {"type": "channel", "id": cid, "payload": payload}
        conns = self.channels.get(cid)
        if conns:
            for conn in list(conns):
                conn.push(msg)
        else:
            # The register message may lag the first invoke; buffer briefly.
            buffered = self.pending.setdefault(cid, [])
            buffered.append(msg)
            if len(buffered) > 4096:
                del buffered[:-4096]


HUB = Hub()


def channel_of(args, key):
    value = args.get(key)
    if isinstance(value, dict) and isinstance(value.get("__channel"), str):
        return value["__channel"]
    return None


# --------------------------------------------------------------------------
# Commands — one entry per Tauri command the frontend can invoke.


async def cmd_generate(args):
    config = args.get("config")
    if not isinstance(config, dict):
        raise BenchError("config")
    typed_key = str(config.get("key") or "")
    if not typed_key:
        injected = saved_key_for(str(config.get("url", "")))
        if injected:
            # Shallow copy: the injected key never reaches stored metadata.
            config = {**config, "key": injected}
    prompt = args.get("prompt")
    if not isinstance(prompt, str):
        raise BenchError("prompt")
    seed = args.get("seed", 0)
    if isinstance(seed, bool) or not isinstance(seed, int):
        raise BenchError("seed")
    cid = channel_of(args, "stream")

    def send(payload):
        if cid:
            HUB.send(cid, payload)

    result = await engine.generate(config, prompt, seed, send)
    remember_connection(config.get("url"), config.get("model"))
    if typed_key:
        remember_key(config.get("url"), typed_key)
    return result


async def cmd_models(args):
    url = str(args.get("url", ""))
    typed_key = str(args.get("key", ""))
    result = await engine.models(url, typed_key or saved_key_for(url))
    remember_connection(url)
    if typed_key:
        remember_key(url, typed_key)
    return result


async def cmd_get_default_connection(args):
    return saved_connection()


async def cmd_create_split_packs(args):
    catalog = await store.packs()
    return await asyncio.to_thread(catalog.create_splits)


async def cmd_cancel_request(args):
    engine.cancel_request(str(args.get("id", "")))
    return None


async def cmd_get_pack(args):
    return await store.get_pack(args.get("hash"))


async def cmd_list_packs(args):
    return await store.list_packs()


async def cmd_select_pack(args):
    return await store.select_pack(str(args.get("hash", "")))


async def cmd_grade_answer(args):
    return await store.grade_answer(args.get("idx"), args.get("answer", ""), args.get("pack"))


async def cmd_public_setup(args):
    # Rust semantics: true means setup is PENDING (files missing), matching
    # bootstrap.rs — the frontend shows the prepare screen only when true.
    return not store.public_setup_ready()


async def cmd_public_build(args):
    return True


async def cmd_prepare_truth(args):
    cid = channel_of(args, "events")

    async def send(event):
        if cid:
            HUB.send(cid, event)

    upload = args.get("upload")
    if upload:
        upload = str(upload)
        root = str(UPLOADS.resolve()) + os.sep
        resolved = str(Path(upload).resolve())
        if not (resolved == str(UPLOADS.resolve()) or resolved.startswith(root)):
            raise BenchError("업로드 경로를 확인할 수 없습니다.")
    else:
        upload = None
    return await store.prepare_truth(bool(args.get("fromFile")), send, upload)


async def cmd_list_runs(args):
    return await store.list_runs()


async def cmd_list_projects(args):
    return await store.list_projects()


async def cmd_project_counts(args):
    return await store.project_counts()


async def cmd_load_attempts(args):
    return await store.load_attempts(str(args.get("id", "")))


async def cmd_load_detail(args):
    return await store.load_detail(str(args.get("id", "")), args.get("idx"), args.get("rep"))


async def cmd_save_run(args):
    meta = args.get("meta")
    if not isinstance(meta, dict):
        raise BenchError("meta")
    await store.save_run(meta)
    return None


async def cmd_save_attempt(args):
    attempt = args.get("attempt")
    detail = args.get("detail")
    if not isinstance(attempt, dict) or not isinstance(detail, dict):
        raise BenchError("attempt")
    await store.save_attempt(str(args.get("id", "")), attempt, detail, str(args.get("requestId", "")))
    return None


async def cmd_save_project(args):
    project = args.get("project")
    if not isinstance(project, dict):
        raise BenchError("project")
    await store.save_project(project)
    return None


async def cmd_delete_project(args):
    await store.delete_project(str(args.get("id", "")), args.get("updated"))
    return None


async def cmd_startup_options(args):
    return []


def _read_prefs() -> dict:
    try:
        value = json.loads(PREFS_FILE.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


async def cmd_community_enabled(args):
    enabled = bool(args.get("enabled"))
    prefs = _read_prefs()
    prefs["community"] = enabled
    DATA.mkdir(parents=True, exist_ok=True)
    PREFS_FILE.write_text(json.dumps(prefs), encoding="utf-8")
    return enabled


async def _unavailable(args):
    raise BenchError("이 빌드에서는 사용할 수 없는 기능입니다. / Unavailable in the web build.")


async def cmd_check_update(args):
    return None


async def cmd_staged_update(args):
    return None


async def cmd_update_result(args):
    return None


async def cmd_save_video(args):
    return None  # "user cancelled the save dialog"


async def cmd_encoder_status(args):
    return "missing"


COMMANDS = {
    "generate": cmd_generate,
    "models": cmd_models,
    "get_default_connection": cmd_get_default_connection,
    "create_split_packs": cmd_create_split_packs,
    "cancel_request": cmd_cancel_request,
    "get_pack": cmd_get_pack,
    "list_packs": cmd_list_packs,
    "select_pack": cmd_select_pack,
    "grade_answer": cmd_grade_answer,
    "public_setup": cmd_public_setup,
    "public_build": cmd_public_build,
    "prepare_truth": cmd_prepare_truth,
    "list_runs": cmd_list_runs,
    "list_projects": cmd_list_projects,
    "project_counts": cmd_project_counts,
    "load_attempts": cmd_load_attempts,
    "load_detail": cmd_load_detail,
    "save_run": cmd_save_run,
    "save_attempt": cmd_save_attempt,
    "save_project": cmd_save_project,
    "delete_project": cmd_delete_project,
    "startup_options": cmd_startup_options,
    "component_notices": None,  # handled below (sync file read)
    "community_enabled": cmd_community_enabled,
    "community_read": _unavailable,
    "community_github": _unavailable,
    "community_discover": _unavailable,
    "community_unchanged": _unavailable,
    "community_file": _unavailable,
    "community_hardware": _unavailable,
    "check_update": cmd_check_update,
    "staged_update": cmd_staged_update,
    "update_result": cmd_update_result,
    "download_update": _unavailable,
    "install_update": _unavailable,
    "save_video": cmd_save_video,
    "encoder_status": cmd_encoder_status,
    "prepare_encoder": _unavailable,
    "video_start": _unavailable,
    "video_frame": _unavailable,
    "video_finish": _unavailable,
    "video_cancel": _unavailable,
}


@app.post("/api/invoke")
async def invoke(body: dict):
    cmd = body.get("cmd")
    args = body.get("args")
    if not isinstance(cmd, str) or not isinstance(args, dict):
        return JSONResponse({"ok": False, "error": "bad request"})
    if cmd == "component_notices":
        path = REPO / "NOTICE.txt"
        try:
            return {"ok": True, "data": path.read_text(encoding="utf-8")}
        except OSError:
            return {"ok": True, "data": "Truth Benchmark — see NOTICE.txt."}
    handler = COMMANDS.get(cmd)
    if handler is None:
        return {"ok": False, "error": f"Unknown command: {cmd}"}
    try:
        data = await handler(args)
        return {"ok": True, "data": data}
    except BenchError as exc:
        return {"ok": False, "error": str(exc)}
    except Exception:
        traceback.print_exc()
        return {"ok": False, "error": "Internal error"}


@app.websocket("/api/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    conn = Conn(ws)
    bound: set[str] = set()
    try:
        while True:
            msg = await ws.receive_json()
            if not isinstance(msg, dict):
                continue
            kind = msg.get("type")
            cid = msg.get("id")
            if not isinstance(cid, str) or not cid:
                continue
            if kind == "register":
                HUB.bind(cid, conn)
                bound.add(cid)
            elif kind == "unregister":
                HUB.unbind(cid, conn)
                bound.discard(cid)
    except Exception:
        pass
    finally:
        for cid in bound:
            HUB.unbind(cid, conn)
        conn.close()


@app.post("/api/upload")
async def upload(file: UploadFile = File(...)):
    data = await file.read()
    if len(data) > 260 * 1024 * 1024:
        return {"ok": False, "error": "File exceeds 256 MiB"}
    suffix = Path(file.filename or "").suffix.lower()
    if suffix not in (".json", ".gz", ".jsonl", ".truth"):
        suffix = ""
    UPLOADS.mkdir(parents=True, exist_ok=True)
    dest = UPLOADS / f"{uuid_module.uuid4().hex}{suffix}"
    dest.write_bytes(data)
    return {"ok": True, "data": str(dest)}


@app.get("/api/export/{run_id}")
async def export(run_id: str):
    try:
        payload = await store.export_payload(run_id)
    except BenchError as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    return Response(content=body, media_type="application/octet-stream",
                    headers={"Content-Disposition": f'attachment; filename="truth-{run_id}.truth"'})


@app.post("/api/import-record")
async def import_record(file: UploadFile = File(...), pack: str = Form("")):
    raw = await file.read()
    try:
        doc = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        return {"ok": False, "error": "Invalid .truth file"}
    try:
        new_id = await store.import_payload(doc, pack)
    except BenchError as exc:
        return {"ok": False, "error": str(exc)}
    return {"ok": True, "data": new_id}


@app.post("/api/import-pack")
async def import_pack(file: UploadFile = File(...)):
    raw = await file.read()
    try:
        view = await store.import_pack_content(raw, file.filename or "pack.json")
    except BenchError as exc:
        return {"ok": False, "error": str(exc)}
    return {"ok": True, "data": view}


# --------------------------------------------------------------------------
# /keys — server-side API key management page (masked display only).

KEYS_PAGE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Truth Benchmark · API keys</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;background:#101316;color:#e6e6e6;
     max-width:780px;margin:36px auto;padding:0 16px;line-height:1.45}
h1{font-size:20px;margin-bottom:4px}
.note{color:#9ca3af;font-size:13px}
form.add{display:flex;gap:8px;margin:18px 0;flex-wrap:wrap}
input{background:#1a1f24;border:1px solid #333a41;color:#eee;padding:9px 10px;
      border-radius:6px;font-size:14px}
form.add input[name=url]{flex:2;min-width:240px}
form.add input[name=key]{flex:1;min-width:140px}
button{background:#2563eb;border:0;color:#fff;padding:9px 16px;border-radius:6px;
       cursor:pointer;font-size:14px}
button.del{background:#7f1d1d;padding:5px 10px;font-size:12px}
table{width:100%;border-collapse:collapse;margin-top:8px}
td,th{text-align:left;padding:8px 6px;border-bottom:1px solid #2a2f34;font-size:14px}
th{color:#9ca3af;font-weight:600}
code{background:#1a1f24;padding:2px 6px;border-radius:4px;font-size:13px}
.err{color:#fca5a5;font-size:13px}
a{color:#93c5fd}
</style></head><body>
<h1>API keys <span class="note">(server-side)</span></h1>
<p class="note">Stored on the server in <code>api-keys.json</code> (mode 600) and attached
automatically whenever a benchmark request arrives with an empty API&nbsp;key field.
Keys are never sent back to the browser, never written into run records or exports.
Typing a key once in <em>Connect &amp; run</em> and checking the connection also saves it here.</p>
__ERR____LAST__
<form class="add" method="post" action="/keys/add">
  <input name="url" placeholder="Base URL — e.g. http://10.10.1.253:4000/v1" required>
  <input name="key" type="password" placeholder="API key" required autocomplete="off">
  <button type="submit">Save key</button>
</form>
<table><tr><th>Base URL</th><th>Key</th><th></th></tr>
__ROWS__
</table>
<p class="note"><a href="/">← back to the app</a></p>
</body></html>
"""


def _keys_rows() -> str:
    existing = _read_json_file(KEYS_FILE).get("keys")
    keys = existing if isinstance(existing, dict) else {}
    grouped: dict = {}
    for url, key in sorted(keys.items()):
        canonical = url[:-3] if url.endswith("/v1") else url
        grouped.setdefault(canonical, key)
    rows = []
    for url, key in grouped.items():
        rows.append(
            "<tr><td><code>" + html_escape(url) + "</code></td><td><code>"
            + html_escape(_mask_key(str(key))) + "</code></td>"
            "<td><form method=\"post\" action=\"/keys/delete\" style=\"margin:0\">"
            "<input type=\"hidden\" name=\"url\" value=\"" + html_escape(url) + "\">"
            "<button class=\"del\" type=\"submit\">Delete</button></form></td></tr>")
    return "\n".join(rows) or "<tr><td colspan=\"3\" class=\"note\">No keys stored yet.</td></tr>"


@app.get("/keys")
async def keys_page(err: int = 0):
    last = saved_connection()
    last_html = ""
    if last:
        last_html = ("<p class=\"note\">Last connection: <code>"
                     + html_escape(str(last.get("url", ""))) + "</code>"
                     + (" · model <code>" + html_escape(str(last.get("model", ""))) + "</code>"
                        if last.get("model") else "") + "</p>")
    page = (KEYS_PAGE.replace("__ROWS__", _keys_rows())
            .replace("__LAST__", last_html)
            .replace("__ERR__", "<p class=\"err\">Could not save — check the URL and key.</p>"
                     if err else ""))
    return Response(content=page, media_type="text/html; charset=utf-8")


@app.post("/keys/add")
async def keys_add(request: Request):
    form = await request.form()
    url = str(form.get("url", "")).strip()
    key = str(form.get("key", "")).strip()
    try:
        engine.endpoint(url, "models")
        if not key or len(key) > 4096:
            raise BenchError("invalid key")
        remember_key(url, key)
    except (BenchError, ValueError):
        return RedirectResponse("/keys?err=1", status_code=303)
    return RedirectResponse("/keys", status_code=303)


@app.post("/keys/delete")
async def keys_delete(request: Request):
    form = await request.form()
    forget_key(str(form.get("url", "")))
    return RedirectResponse("/keys", status_code=303)


app.mount("/", StaticFiles(directory=str(DIST), html=True), name="dist")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=os.environ.get("TB_HOST", "0.0.0.0"),
                port=int(os.environ.get("TB_PORT", "8710")), log_level="warning")