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
import traceback
import uuid as uuid_module
from pathlib import Path

import engine
import store
from engine import BenchError
from fastapi import FastAPI, File, Form, UploadFile, WebSocket
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles

REPO = Path(__file__).resolve().parent.parent
DIST = REPO / "dist"
DATA = store.DATA
UPLOADS = DATA / "uploads"
PREFS_FILE = DATA / "web-prefs.json"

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

    return await engine.generate(config, prompt, seed, send)


async def cmd_models(args):
    return await engine.models(str(args.get("url", "")), str(args.get("key", "")))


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


app.mount("/", StaticFiles(directory=str(DIST), html=True), name="dist")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=os.environ.get("TB_HOST", "0.0.0.0"),
                port=int(os.environ.get("TB_PORT", "8710")), log_level="warning")