"""Truth Benchmark web backend — storage, packs and grading.

Ports of src-tauri/src/store.rs (records), pack.rs (question packs) and
grade.rs (grading worker) from upstream commit 94b0082. Validation rules,
error strings and stored JSON shapes match the originals so the unmodified
frontend and .truth exports keep working.
"""
from __future__ import annotations

import asyncio
import gzip
import hashlib
import json
import math
import os
import re
import sqlite3
import time
import unicodedata
import uuid as uuid_module
from pathlib import Path

import engine
from engine import BenchError, err

APP_VERSION = "1.4.6-web"
DATA_SHA = "56a51aeed719710b329fe33ea38bea24123b96c787acb05517b3041f27077aa3"
MAX_IMPORT = 64 * 1024 * 1024
MAX_BUILTIN = 256 * 1024 * 1024
PACK_SIZE_DEFAULT = 200

DATA = Path(os.environ.get("TB_DATA", "/home/astro/truth-benchmark/data"))
DB_FILE = DATA / "truth-benchmark.sqlite3"
PACK_DB_FILE = DATA / "question-packs.sqlite3"
TRUTH_ROOT = DATA / "Truth200-v1"
GRADER = TRUTH_ROOT / "grader"
GRADER_PY = GRADER / "venv" / "bin" / "python"

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, created INTEGER NOT NULL, meta TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, updated INTEGER NOT NULL, meta TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS removed_projects (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS detached_runs (run_id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS attempts (
    run_id TEXT NOT NULL REFERENCES runs(id), idx INTEGER NOT NULL CHECK(idx>=0),
    rep INTEGER NOT NULL CHECK(rep>=0), status TEXT NOT NULL, summary TEXT NOT NULL,
    detail BLOB, PRIMARY KEY(run_id,idx,rep)
) WITHOUT ROWID;
"""

PACK_SCHEMA = """
CREATE TABLE IF NOT EXISTS packs (
    hash TEXT PRIMARY KEY, name TEXT NOT NULL, count INTEGER NOT NULL, items BLOB NOT NULL,
    kind TEXT NOT NULL DEFAULT 'custom'
);
CREATE TABLE IF NOT EXISTS selection (id INTEGER PRIMARY KEY CHECK(id=1), hash TEXT NOT NULL);
"""


def check_uuid(value: str) -> str:
    try:
        parsed = uuid_module.UUID(str(value))
    except (ValueError, AttributeError, TypeError):
        raise err("기록 ID가 올바르지 않습니다.")
    if str(parsed) != str(value):
        raise err("기록 ID가 올바르지 않습니다.")
    return str(value)


def text(row: dict, key: str) -> str:
    value = row.get(key)
    if isinstance(value, str) and value.strip():
        return value
    raise err(f"{key} 값을 확인하세요.")


def integer(row: dict, key: str) -> int:
    value = row.get(key)
    if isinstance(value, bool) or not isinstance(value, int):
        raise err(f"{key} 값이 유효하지 않습니다.")
    if not (0 <= value <= 9007199254740991):
        raise err(f"{key} 값이 유효하지 않습니다.")
    return value


def is_control(ch: str) -> bool:
    return unicodedata.category(ch) == "Cc"


def label(field: str, value: str) -> None:
    if not value.strip() or len(value.encode("utf-8")) > 1024 or any(is_control(c) for c in value):
        raise err(f"{field} 값은 1~1,024바이트의 한 줄 문자열이어야 합니다.")


def numeric_parse(value: str):
    try:
        number = float(value.strip())
    except (ValueError, TypeError):
        return None
    return number if math.isfinite(number) else None


def canonical(obj) -> bytes:
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# --------------------------------------------------------------------------
# Question packs (port of pack.rs)


def normalize_item(q: dict, idx: int) -> dict:
    prompt = q.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip() or "\0" in prompt:
        raise err("prompt가 비어 있거나 NUL 문자를 포함합니다.")
    qid = q.get("id")
    qid = (qid if isinstance(qid, str) and qid.strip() else f"q-{idx + 1}").strip()
    title = q.get("title") if isinstance(q.get("title"), str) else qid
    ko = q.get("ko") if isinstance(q.get("ko"), str) else title
    en = q.get("en") if isinstance(q.get("en"), str) else title
    source = q.get("source") if isinstance(q.get("source"), str) else qid
    category = q.get("category") if isinstance(q.get("category"), str) else "Custom"
    for key, value in (("id", qid), ("title", title), ("ko", ko), ("en", en),
                       ("source", source), ("category", category)):
        label(key, value)
    grader = q.get("grader") if isinstance(q.get("grader"), str) else "exact"
    if grader not in ("exact", "contains", "number"):
        raise err("grader는 exact, contains, number 중 하나여야 합니다.")
    tolerance = q.get("tolerance", 0.0)
    if not isinstance(tolerance, (int, float)) or isinstance(tolerance, bool):
        raise err("tolerance는 number 채점에서만 허용되는 0 이상의 유한수입니다.")
    if not math.isfinite(tolerance) or tolerance < 0 or ("tolerance" in q and grader != "number"):
        raise err("tolerance는 number 채점에서만 허용되는 0 이상의 유한수입니다.")
    if grader == "number" and "case_sensitive" in q:
        raise err("number 채점에는 case_sensitive를 지정할 수 없습니다.")
    raw_answers = q.get("answer")
    choices = raw_answers if isinstance(raw_answers, list) else [raw_answers]
    if not choices:
        raise err("정답이 하나 이상 필요합니다.")
    answers = []
    for candidate in choices:
        if isinstance(candidate, str):
            value = candidate.strip()
        elif isinstance(candidate, bool):
            value = "true" if candidate else "false"
        elif isinstance(candidate, (int, float)):
            value = str(candidate)
        else:
            raise err("answer에는 문자열, 숫자, 불리언 또는 이들의 배열만 허용합니다.")
        if not value or "\0" in value or (grader == "number" and numeric_parse(value) is None):
            raise err("answer가 비어 있거나 채점 형식과 맞지 않습니다.")
        answers.append(value)
    seeds = q.get("seeds")
    if seeds is None:
        seeds = [1000 + idx, 2000 + idx, 3000 + idx]
    if not isinstance(seeds, list) or not seeds:
        raise err("seeds에 하나 이상의 시드가 필요합니다.")
    return {
        "id": qid, "prompt": prompt, "ko": ko, "en": en, "source": source, "source_id": qid,
        "category": category, "seeds": seeds, "custom": True, "grader": grader,
        "case_sensitive": q.get("case_sensitive", True) if "case_sensitive" in q else True,
        "tolerance": tolerance, "answers": answers,
    }


def parse_pack_file(content: bytes, filename: str, kind: str) -> dict:
    ext = Path(filename).suffix.lower().lstrip(".")
    try:
        body = content.decode("utf-8-sig").strip()
    except UnicodeDecodeError:
        raise err("UTF-8 파일을 선택하세요.")
    if ext == "jsonl":
        items = []
        for i, line in enumerate(body.splitlines(), 1):
            if not line.strip():
                continue
            try:
                items.append(json.loads(line))
            except ValueError as exc:
                raise err(f"JSONL {i}행: {exc}")
        name = None
    elif ext == "json":
        try:
            doc = json.loads(body)
        except ValueError as exc:
            raise err(str(exc))
        if body.startswith("["):
            items, name = doc, None
        else:
            if not isinstance(doc, dict) or not isinstance(doc.get("items"), list):
                raise err("저장된 문제집 형식 오류")
            items, name = doc["items"], doc.get("name")
    else:
        raise err("JSON 또는 JSONL 문제집을 선택하세요.")
    if not isinstance(items, list) or not items:
        raise err("문항이 없는 문제집입니다.")
    if not name:
        name = Path(filename).stem or "Custom"
    label("name", name)
    seen = set()
    rows = []
    for idx, item in enumerate(items):
        if not isinstance(item, dict):
            raise err(f"{idx + 1}번 문항: answer에는 문자열, 숫자, 불리언 또는 이들의 배열만 허용합니다.")
        try:
            row = normalize_item(item, idx)
        except BenchError as exc:
            raise err(f"{idx + 1}번 문항: {exc}")
        if row["id"] in seen:
            raise err(f"{idx + 1}번 문항의 ID가 앞 문항과 중복됩니다.")
        seen.add(row["id"])
        rows.append(row)
    payload = json.dumps(rows, ensure_ascii=False, separators=(",", ":")).encode()
    # serde_json (BTreeMap) sorts object keys; custom pack hashes stay
    # self-consistent with the stored bytes either way.
    hash_value = digest(canonical(rows))
    return {"kind": kind, "hash": hash_value, "name": name.strip(), "items": rows, "_payload": payload}


def native_score(q: dict, answer: str) -> dict:
    grader = q.get("grader")
    if grader is None:
        raise err("채점 방식 누락")
    sensitive = q.get("case_sensitive")
    if sensitive is None:
        raise err("대소문자 설정 누락")
    tolerance = q.get("tolerance")
    if tolerance is None:
        raise err("오차 범위 누락")
    values = q.get("answers")
    if not isinstance(values, list):
        raise err("정답 누락")

    def normalize(value: str) -> str:
        return value.strip() if sensitive else value.strip().lower()

    actual = normalize(answer)
    correct = False
    for value in values:
        if not isinstance(value, str):
            raise err("정답 형식 오류")
        expected = normalize(value)
        if grader == "exact":
            correct = actual == expected
        elif grader == "contains":
            correct = expected in actual
        elif grader == "number":
            a, b = numeric_parse(actual), numeric_parse(expected)
            correct = a is not None and b is not None and abs(a - b) <= tolerance
        else:
            raise err("지원하지 않는 채점 방식입니다.")
        if correct:
            break

    def fmt(value: float) -> str:
        return str(int(value)) if float(value).is_integer() and abs(value) < 1e16 else repr(value)

    if grader == "number":
        ko = f"숫자 전체 비교, 허용 절대 오차 {fmt(tolerance)}"
        en = f"Numeric response, absolute tolerance {fmt(tolerance)}"
    elif grader == "contains":
        ko, en = "지정 문자열 포함", "Contains a listed answer"
    else:
        ko, en = "전체 문자열 일치", "Exact text match"
    reason = "" if grader == "number" else (" · 대소문자 구분" if sensitive else " · 대소문자 무시")
    return {
        "correct": correct,
        "note": f"{ko}{reason} · {'통과' if correct else '불일치'}",
        "note_en": f"{en} · {'pass' if correct else 'fail'}",
    }


VIEW_FIELDS = ("id", "ko", "en", "category", "source", "source_id", "grader", "difficulty",
               "domain", "platform", "prompt", "seeds", "custom", "case_sensitive", "tolerance")


def pack_view(p: dict) -> dict:
    items = []
    for q in p["items"]:
        items.append({k: q[k] for k in VIEW_FIELDS if k in q})
    return {"name": p["name"], "kind": p["kind"], "hash": p["hash"], "items": items}


class PackCatalog:
    """Port of pack.rs Catalog. Requires the prepared Truth 200 builtin."""

    def __init__(self) -> None:
        DATA.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(str(PACK_DB_FILE), check_same_thread=False)
        self.db.executescript(PACK_SCHEMA)
        cols = [r[1] for r in self.db.execute("PRAGMA table_info(packs)")]
        if "kind" not in cols:
            self.db.execute("ALTER TABLE packs ADD COLUMN kind TEXT NOT NULL DEFAULT 'custom'")
        self.built = self._builtin()
        self.active = self.built
        row = self.db.execute("SELECT hash FROM selection WHERE id=1").fetchone()
        if row and row[0] != self.built["hash"]:
            if self.known(row[0]) is not None:
                self.active = self._resolve(row[0])

    def _builtin(self) -> dict:
        path = TRUTH_ROOT / "truth200.json.gz"
        if not path.is_file():
            raise err("Truth 200 문제팩이 준비되지 않았습니다. 첫 실행 안내에 따라 준비하세요.")
        raw = path.read_bytes()[:MAX_BUILTIN + 1]
        if len(raw) > MAX_BUILTIN:
            raise err("Truth 200 integrity check failed.")
        data = gzip.decompress(raw)[:MAX_BUILTIN + 1]
        if digest(data) != DATA_SHA:
            raise err("Truth 200 integrity check failed.")
        p = json.loads(data)
        if not isinstance(p.get("items"), list) or len(p["items"]) != 200 or not p.get("hash"):
            raise err("Incomplete Truth 200 pack")
        p["kind"] = "truth200"
        p["name"] = "Truth 200"
        return p

    def known(self, hash_value: str):
        if hash_value == self.built["hash"]:
            return len(self.built["items"])
        row = self.db.execute("SELECT count FROM packs WHERE hash=?", (hash_value,)).fetchone()
        return row[0] if row else None

    def _resolve(self, hash_value):
        if hash_value == self.active["hash"]:
            return self.active
        if hash_value == self.built["hash"]:
            return self.built
        row = self.db.execute("SELECT name, items, kind FROM packs WHERE hash=?", (hash_value,)).fetchone()
        if not row:
            raise err("이 기기에서 해당 문제집을 찾을 수 없습니다.")
        if digest(row[1]) != hash_value:
            raise err("저장된 문제집이 손상되었습니다.")
        try:
            items = json.loads(row[1])
        except ValueError:
            raise err("저장된 문제집이 손상되었습니다.")
        return {"name": row[0], "hash": hash_value, "kind": row[2] or "custom", "items": items}

    def resolve(self, hash_value=None) -> dict:
        return self._resolve(hash_value) if hash_value else self.active

    def activate(self, p: dict, imported: bool) -> dict:
        with self.db:
            if imported:
                self.db.execute("INSERT INTO packs(hash,name,count,items,kind) VALUES (?,?,?,?,?)",
                                (p["hash"], p["name"], len(p["items"]), p["_payload"],
                                 p.get("kind", "custom")))
            self.db.execute("INSERT OR REPLACE INTO selection(id,hash) VALUES(1,?)", (p["hash"],))
        self.active = p
        return pack_view(self.active)

    def list(self):
        current = self.active["hash"]
        first = self.built
        out = [{"hash": first["hash"], "name": first["name"], "kind": first["kind"],
                "count": len(first["items"]), "active": current == first["hash"]}]
        for key, name, count, kind in self.db.execute(
                "SELECT hash,name,count,kind FROM packs ORDER BY rowid DESC"):
            if key == first["hash"]:
                continue
            out.append({"hash": key, "name": name, "count": count, "kind": kind or "custom",
                        "active": current == key})
        return out

    SPLIT_LABELS = {"math": "Math", "code": "Coding", "reason": "Science", "ifeval": "Instructions"}

    def create_splits(self):
        """Split the builtin Truth 200 into one pack per subject.

        Items keep every original field (answers, _tests, choice_order,
        instruction specs) and the packs are stored with kind 'truth200',
        so grading still goes through the real worker per item. Idempotent:
        existing entries (by hash or name) are left untouched, and the
        active selection is never changed.
        """
        by_cat: dict = {}
        for it in self.built["items"]:
            by_cat.setdefault(str(it.get("category", "?")), []).append(it)
        made = []
        with self.db:
            for cat in sorted(by_cat):
                items = by_cat[cat]
                name = "Truth 200 · " + self.SPLIT_LABELS.get(cat, cat)
                payload = canonical(items)
                hash_value = digest(payload)
                row = self.db.execute("SELECT hash FROM packs WHERE hash=? OR name=?",
                                      (hash_value, name)).fetchone()
                if row:
                    made.append({"name": name, "hash": row[0], "count": len(items), "created": False})
                    continue
                self.db.execute("INSERT INTO packs(hash,name,count,items,kind) VALUES (?,?,?,?,?)",
                                (hash_value, name, len(items), payload, "truth200"))
                made.append({"name": name, "hash": hash_value, "count": len(items), "created": True})
        return made

    def import_content(self, content: bytes, filename: str) -> dict:
        incoming = parse_pack_file(content, filename, "custom")
        hash_value = incoming["hash"]
        if self.known(hash_value) is not None:
            return self.activate(self._resolve(hash_value), False)
        return self.activate(incoming, True)


# --------------------------------------------------------------------------
# Grading worker (port of grade.rs)


class Grader:
    def __init__(self) -> None:
        self.proc = None
        self.lock = asyncio.Lock()

    async def _spawn(self):
        if not (GRADER / "worker.py").is_file() or not GRADER_PY.is_file():
            raise err("Grading worker unavailable")
        # Upstream runs the worker with -I on Windows, where the embedded
        # python313._pth puts the grader directory (".") on sys.path so
        # "from isolate import ..." resolves. On Linux, -I implies -P since
        # Python 3.11 and would drop the script directory, so -E -s keeps
        # the same isolation (no env vars, no user site) minus the path change.
        self.proc = await asyncio.create_subprocess_exec(
            str(GRADER_PY), "-E", "-s", "-u", "worker.py", cwd=str(GRADER),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL)

    async def send(self, msg: bytes) -> dict:
        async with self.lock:
            for attempt in range(2):
                if self.proc is None or self.proc.returncode is not None:
                    await self._spawn()
                proc = self.proc
                assert proc is not None and proc.stdin is not None and proc.stdout is not None
                try:
                    proc.stdin.write(msg + b"\n")
                    await proc.stdin.drain()
                    line = await asyncio.wait_for(proc.stdout.readline(), 650)
                except (OSError, asyncio.TimeoutError, ValueError) as exc:
                    await self._kill()
                    if attempt or isinstance(exc, asyncio.TimeoutError):
                        raise err("Grader timed out" if isinstance(exc, asyncio.TimeoutError)
                                  else "Scoring worker exited")
                    continue
                if not line:
                    await self._kill()
                    if attempt:
                        raise err("Scoring worker exited")
                    continue
                try:
                    value = json.loads(line)
                except ValueError:
                    await self._kill()
                    raise err("Invalid grading response")
                if isinstance(value, dict) and isinstance(value.get("error"), str):
                    await self._kill()
                    raise err(value["error"])
                if not isinstance(value, dict) or not isinstance(value.get("correct"), bool):
                    await self._kill()
                    raise err("Invalid grading response")
                return value

    async def _kill(self) -> None:
        proc, self.proc = self.proc, None
        if proc and proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass


GRADER_INSTANCE = Grader()

PACKS: PackCatalog | None = None
PACKS_LOCK = asyncio.Lock()


async def packs() -> PackCatalog:
    global PACKS
    async with PACKS_LOCK:
        if PACKS is None:
            PACKS = await asyncio.to_thread(PackCatalog)
        return PACKS


async def pack_count(hash_value: str) -> int:
    catalog = await packs()
    size = await asyncio.to_thread(catalog.known, hash_value)
    if size is None:
        raise err("알 수 없는 문제집입니다.")
    return size


def pack_size(meta: dict) -> int:
    value = meta.get("packSize")
    return int(value) if isinstance(value, int) and value > 0 else PACK_SIZE_DEFAULT


# --------------------------------------------------------------------------
# Commands: packs + grading


async def get_pack(hash_value=None) -> dict:
    catalog = await packs()
    p = await asyncio.to_thread(catalog.resolve, hash_value)
    return pack_view(p)


async def list_packs() -> list:
    catalog = await packs()
    return await asyncio.to_thread(catalog.list)


async def select_pack(hash_value: str) -> dict:
    catalog = await packs()

    def run():
        p = catalog._resolve(hash_value)
        return catalog.activate(p, False)

    return await asyncio.to_thread(run)


async def import_pack_content(content: bytes, filename: str) -> dict:
    catalog = await packs()
    return await asyncio.to_thread(catalog.import_content, content, filename)


async def grade_answer(idx: int, answer: str, hash_value=None) -> dict:
    catalog = await packs()
    p = await asyncio.to_thread(catalog.resolve, hash_value)
    items = p["items"]
    if not isinstance(idx, int) or isinstance(idx, bool) or idx < 0 or idx >= len(items):
        raise err("Unknown question")
    q = items[idx]
    if p["kind"] != "truth200":
        return native_score(q, answer)
    msg = json.dumps({"item": q, "answer": answer}, ensure_ascii=False).encode()
    return await GRADER_INSTANCE.send(msg)


# --------------------------------------------------------------------------
# Records store (port of store.rs)


class Store:
    def __init__(self) -> None:
        DATA.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(DB_FILE), check_same_thread=False)
        self.conn.execute("PRAGMA busy_timeout=5000")
        self.conn.executescript(SCHEMA)
        self.lock = asyncio.Lock()

    def execute(self, sql, params=()):
        return self.conn.execute(sql, params)

    def commit(self):
        self.conn.commit()


STORE: Store | None = None


async def store() -> Store:
    global STORE
    if STORE is None:
        STORE = await asyncio.to_thread(Store)
    return STORE


def clean_mode(mode, allow_archive: bool) -> dict:
    kind = text(mode, "kind")
    count = integer(mode, "count")
    need = integer(mode, "need")
    valid = {
        "quick": count == 1 and need == 1,
        "standard": count == 3 and need == 2,
        "archive": allow_archive and count == 4 and need == 2,
        "custom": count <= 0xFFFFFFFF and 0 < need <= count,
    }.get(kind, False)
    if not valid:
        raise err("평가 모드와 반복 또는 정답 횟수를 확인하세요.")
    return {"kind": kind, "count": count, "need": need}


def name_field(raw: dict, key: str) -> str:
    value = text(raw, key)
    if any(is_control(c) for c in value) or "://" in value or "Bearer " in value:
        raise err(f"{key}에 주소·인증 정보나 제어 문자를 넣을 수 없습니다.")
    return value


def numeric_into(src: dict, dst: dict, fields) -> None:
    for name in fields:
        value = src.get(name)
        if value is None or isinstance(value, bool):
            continue
        if not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
            raise err(f"{name} 수치가 올바르지 않습니다.")
        dst[name] = value


def metadata(raw: dict, shared: bool) -> dict:
    mode = clean_mode(raw.get("mode"), shared)
    hash_value = text(raw, "pack")
    if len(hash_value) != 64 or not re.fullmatch(r"[0-9a-fA-F]{64}", hash_value):
        raise err("문제팩 식별자가 올바르지 않습니다.")
    meta = {"model": name_field(raw, "model"), "label": name_field(raw, "label"),
            "created": integer(raw, "created"), "pack": hash_value, "mode": mode}
    if meta["mode"]["kind"] == "archive":
        meta["archive"] = True
    if not shared:
        endpoint = raw.get("endpoint")
        if isinstance(endpoint, str):
            from urllib.parse import urlsplit
            try:
                addr = urlsplit(endpoint)
                port = addr.port
            except ValueError:
                addr = None
            if (addr and addr.scheme in ("http", "https")
                    and addr.hostname in ("localhost", "127.0.0.1", "::1")
                    and addr.path in ("/", "/v1", "/v1/")
                    and not addr.username and not addr.password
                    and not addr.query and not addr.fragment):
                meta["endpoint"] = endpoint
    settings = raw.get("settings")
    if settings is not None:
        if not isinstance(settings, dict):
            raise err("실행 설정 형식 오류")
        out = {}
        numeric_into(settings, out, ("max_tokens", "temperature", "top_p", "seed"))
        if any(settings.get(k) is not None for k in ("execution", "concurrency", "start", "end")):
            execution = text(settings, "execution")
            concurrency = integer(settings, "concurrency")
            start = integer(settings, "start")
            end = integer(settings, "end")
            if (execution not in ("serial", "parallel", "independent") or concurrency == 0
                    or (execution != "parallel" and concurrency != 1) or end < start):
                raise err("동시 요청 수나 문항 범위가 올바르지 않습니다.")
            if execution == "independent":
                lanes = settings.get("lanes")
                if isinstance(lanes, int) and not isinstance(lanes, bool) and 1 <= lanes <= 256:
                    out["lanes"] = lanes
            for key in ("execution", "concurrency", "start", "end"):
                out[key] = settings[key]
        if not shared:
            extra = settings.get("extra")
            if isinstance(extra, dict):
                engine.validate_extra(extra)
                out["extra"] = extra
        meta["settings"] = out
    return meta


def validate_schedule(meta: dict) -> None:
    end = meta.get("settings", {}).get("end")
    if isinstance(end, int):
        if end >= integer(meta, "packSize"):
            raise err("실행 범위가 문제집을 벗어났습니다.")


def observation(raw: dict, shared: bool, size: int) -> dict:
    idx = integer(raw, "idx")
    rep = integer(raw, "rep")
    seed = integer(raw, "seed")
    if idx >= size or rep > 0xFFFFFFFF or seed > 0xFFFFFFFF:
        raise err("문항·회차·시드 값이 범위를 벗어났습니다.")
    status = text(raw, "status")
    if status not in ("pass", "fail", "limit", "error"):
        raise err("저장할 수 없는 채점 상태입니다.")
    out = {field: raw[field] for field in ("idx", "rep", "seed", "status")}
    if raw.get("tokens") is not None:
        integer(raw, "tokens")
    out["tokens"] = raw.get("tokens")
    out["note"] = "" if shared else (raw.get("note") if isinstance(raw.get("note"), str) else "")
    if not shared and isinstance(raw.get("note_en"), str):
        out["note_en"] = raw["note_en"]
    numeric_into(raw, out, ("elapsed_ms", "first_ms", "prompt_tokens", "prefill_tps", "decode_tps"))
    if raw.get("source") in ("server", "client", "unavailable"):
        out["source"] = raw["source"]
    if raw.get("finish") in ("stop", "length", "done", "error", "eos", "max_tokens"):
        out["finish"] = raw["finish"]
    more = raw.get("more") or {}
    if isinstance(more, dict):
        clean = {}
        numeric_into(more, clean, ("prompt_ms", "predicted_ms", "predicted_n", "prompt_n",
                                   "cached_tokens", "reasoning_tokens", "draft_proposed",
                                   "draft_accepted", "verify_rounds", "verify_ms",
                                   "server_ttft_ms", "mtp_acceptance"))
        if clean:
            out["more"] = clean
    return out


def validate_completed(obs: dict, detail: dict) -> None:
    answer = detail.get("text")
    if not isinstance(answer, str):
        raise err("답변 기록 형식 오류")
    if not isinstance(detail.get("reasoning"), str):
        raise err("답변 기록 형식 오류")
    pair = (obs.get("status"), obs.get("finish"))
    if pair in (("pass", "stop"), ("pass", "eos"), ("pass", "done"),
                ("fail", "stop"), ("fail", "eos"), ("fail", "done")):
        if answer.strip():
            return
    if pair in (("limit", "length"), ("limit", "max_tokens")):
        return
    raise err("미완료 응답은 저장할 수 없습니다.")


def insert_run(conn: sqlite3.Connection, meta: dict) -> None:
    conn.execute("INSERT INTO runs(id,created,meta) VALUES(?,?,?)",
                 (text(meta, "id"), integer(meta, "created"), json.dumps(meta, ensure_ascii=False)))


def insert_attempt(conn: sqlite3.Connection, run_id: str, obs: dict, detail: bytes | None) -> None:
    idx = integer(obs, "idx")
    rep = integer(obs, "rep")
    if rep > 0:
        exists = conn.execute("SELECT EXISTS(SELECT 1 FROM attempts WHERE run_id=? AND idx=? AND rep=?)",
                              (run_id, idx, rep - 1)).fetchone()[0]
        if not exists:
            raise err("이 문항의 직전 회차가 없습니다.")
    cur = conn.execute(
        """INSERT INTO attempts(run_id,idx,rep,status,summary,detail) VALUES(?,?,?,?,?,?)
           ON CONFLICT(run_id,idx,rep) DO UPDATE SET
              status=excluded.status,summary=excluded.summary,detail=excluded.detail
           WHERE attempts.status='error'""",
        (run_id, idx, rep, text(obs, "status"),
         json.dumps(obs, ensure_ascii=False), detail))
    if cur.rowcount == 0:
        raise err("이미 채점된 회차를 덮어쓸 수 없습니다.")


async def save_run(meta_in: dict) -> None:
    db = await store()
    run_id = check_uuid(text(meta_in, "id"))
    meta = metadata(meta_in, False)
    meta["app"] = APP_VERSION
    meta["packSize"] = await pack_count(text(meta_in, "pack"))
    validate_schedule(meta)
    meta["id"] = run_id

    def task():
        insert_run(db.conn, meta)
        db.commit()

    await asyncio.to_thread(task)


async def save_attempt(run_id: str, attempt: dict, detail: dict, request_id: str) -> None:
    check_uuid(request_id)
    if engine.REGISTRY.is_cancelled(request_id):
        raise err("cancelled")
    db = await store()
    run_id = check_uuid(run_id)

    def task():
        row = db.execute("SELECT meta FROM runs WHERE id=?", (run_id,)).fetchone()
        if not row:
            raise err("기록을 찾을 수 없습니다.")
        meta = json.loads(row[0])
        if meta.get("imported") is True:
            raise err("가져온 기록은 읽기 전용입니다.")
        obs = observation(attempt, False, pack_size(meta))
        validate_completed(obs, detail)
        payload = gzip.compress(json.dumps(detail, ensure_ascii=False).encode(), 1)
        with db.conn:
            insert_attempt(db.conn, run_id, obs, payload)
            if engine.REGISTRY.is_cancelled(request_id):
                raise err("cancelled")

    await asyncio.to_thread(task)


async def list_runs() -> list:
    db = await store()

    def task():
        rows = db.execute("SELECT meta FROM runs ORDER BY created DESC, id").fetchall()
        return [json.loads(row[0]) for row in rows]

    return await asyncio.to_thread(task)


async def load_attempts(run_id: str) -> list:
    db = await store()
    check_uuid(run_id)

    def task():
        rows = db.execute("SELECT summary FROM attempts WHERE run_id=? ORDER BY idx,rep",
                          (run_id,)).fetchall()
        return [json.loads(row[0]) for row in rows]

    return await asyncio.to_thread(task)


async def load_detail(run_id: str, idx: int, rep: int) -> dict | None:
    db = await store()
    check_uuid(run_id)
    if not isinstance(idx, int) or isinstance(idx, bool) or idx < 0:
        raise err("문항이나 회차 번호가 유효하지 않습니다.")
    if not isinstance(rep, int) or isinstance(rep, bool) or rep < 0 or rep > 0xFFFFFFFF:
        raise err("문항이나 회차 번호가 유효하지 않습니다.")

    def task():
        row = db.execute("SELECT meta FROM runs WHERE id=?", (run_id,)).fetchone()
        if not row:
            raise err("기록을 찾을 수 없습니다.")
        meta = json.loads(row[0])
        if idx >= pack_size(meta):
            raise err("문항이나 회차 번호가 유효하지 않습니다.")
        found = db.execute("SELECT detail FROM attempts WHERE run_id=? AND idx=? AND rep=?",
                           (run_id, idx, rep)).fetchone()
        if not found or found[0] is None:
            return None
        return json.loads(gzip.decompress(found[0]))

    return await asyncio.to_thread(task)


async def project_counts() -> dict:
    db = await store()

    def task():
        result = {}
        rows = db.execute(
            """SELECT r.id, a.idx, COUNT(a.idx),
                      SUM(CASE WHEN a.status='pass' THEN 1 ELSE 0 END),
                      COALESCE(json_extract(r.meta,'$.packSize'),200)
               FROM runs r LEFT JOIN attempts a
                 ON r.id=a.run_id AND a.status IN ('pass','fail','limit')
               GROUP BY r.id, a.idx""").fetchall()
        for run_id, idx, n, passes, length in rows:
            counts = result.setdefault(run_id, {"total": 0, "byQuestion": [0] * length,
                                                "correct": [0] * length, "detached": False})
            if idx is not None:
                if idx >= len(counts["byQuestion"]) or passes > n:
                    raise err("저장된 문항 번호와 채점 결과를 확인하세요.")
                counts["total"] += n
                counts["byQuestion"][idx] += n
                counts["correct"][idx] += passes
        for (detached_id,) in db.execute("SELECT run_id FROM detached_runs"):
            if detached_id in result:
                result[detached_id]["detached"] = True
        return result

    return await asyncio.to_thread(task)


async def list_projects() -> list:
    db = await store()

    def task():
        rows = db.execute("SELECT meta FROM projects ORDER BY updated DESC, id").fetchall()
        return [json.loads(row[0]) for row in rows]

    return await asyncio.to_thread(task)


async def save_project(project: dict) -> None:
    db = await store()
    hash_value = text(project, "pack")
    await pack_count(hash_value)
    run_id = check_uuid(text(project, "id"))
    name = text(project, "name").strip()
    if any(is_control(c) for c in name):
        raise err("프로젝트 이름에 제어 문자를 넣을 수 없습니다.")
    mode = clean_mode(project.get("mode"), True)
    if hash_value != text(project, "pack"):
        raise err("현재 문제팩과 프로젝트의 SHA-256이 다릅니다.")
    ids = project.get("ids")
    if not isinstance(ids, list):
        raise err("프로젝트의 기록 목록이 없습니다.")
    seen = set()
    for item in ids:
        if not isinstance(item, str):
            raise err("프로젝트 기록 ID를 확인하세요.")
        if item in seen:
            raise err("프로젝트에 같은 기록을 두 번 추가할 수 없습니다.")
        seen.add(item)
        row = db.execute("SELECT meta FROM runs WHERE id=?", (item,)).fetchone()
        if not row or json.loads(row[0]).get("pack") != hash_value:
            raise err("프로젝트와 다른 문제팩의 기록이 포함되어 있습니다.")
    now = int(time.time() * 1000)

    def stamp(field):
        return now if field not in project else integer(project, field)

    def task():
        with db.conn:
            prev = db.execute("SELECT meta FROM projects WHERE id=?", (run_id,)).fetchone()
            if prev:
                prev_meta = json.loads(prev[0])
                if prev_meta.get("pack") != hash_value:
                    raise err("저장된 프로젝트의 문제팩을 변경할 수 없습니다.")
                for old in prev_meta.get("ids", []):
                    if isinstance(old, str) and old not in seen:
                        db.execute("INSERT OR IGNORE INTO detached_runs(run_id) VALUES(?)", (old,))
                created = integer(prev_meta, "created")
                last = integer(prev_meta, "updated")
            else:
                removed = db.execute("SELECT EXISTS(SELECT 1 FROM removed_projects WHERE id=?)",
                                     (run_id,)).fetchone()[0]
                if removed:
                    raise err("삭제된 프로젝트는 다시 저장할 수 없습니다.")
                created = stamp("created")
                last = 0
            updated = stamp("updated")
            if updated < created or updated < last:
                raise err("이전 시각의 변경으로 프로젝트를 덮어쓸 수 없습니다.")
            meta = {"id": run_id, "name": name, "created": created, "updated": updated,
                    "pack": hash_value, "ids": ids, "mode": mode}
            db.execute(
                """INSERT INTO projects(id,updated,meta) VALUES(?,?,?)
                   ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,meta=excluded.meta""",
                (run_id, updated, json.dumps(meta, ensure_ascii=False)))

    await asyncio.to_thread(task)


async def delete_project(run_id: str, updated: int) -> None:
    db = await store()
    check_uuid(run_id)
    updated = integer({"updated": updated}, "updated")

    def task():
        with db.conn:
            row = db.execute("DELETE FROM projects WHERE id=? AND updated=? RETURNING meta",
                             (run_id, updated)).fetchone()
            if not row:
                raise err("프로젝트가 변경되었거나 이미 삭제되었습니다. 목록을 다시 열어 주세요.")
            meta = json.loads(row[0])
            db.execute("INSERT INTO removed_projects(id) VALUES(?)", (run_id,))
            db.execute(
                """INSERT OR IGNORE INTO detached_runs(run_id)
                   SELECT value FROM json_each(?,'$.ids') WHERE type='text'""",
                (json.dumps(meta, ensure_ascii=False),))

    await asyncio.to_thread(task)


# --------------------------------------------------------------------------
# Export / import (port of export_record / import_record / import_json)


def shared_attempts(rows: list, size: int) -> list:
    values = [observation(row, True, size) for row in rows]
    values.sort(key=lambda v: (v["idx"], v["rep"]))
    nxt = [0] * size
    for item in values:
        idx = integer(item, "idx")
        if integer(item, "rep") != nxt[idx]:
            raise err(f"{idx + 1}번 문항에 누락되거나 중복된 회차가 있습니다.")
        nxt[idx] += 1
    return values


async def export_payload(run_id: str) -> dict:
    db = await store()
    check_uuid(run_id)

    def task():
        row = db.execute("SELECT meta FROM runs WHERE id=?", (run_id,)).fetchone()
        if not row:
            raise err("기록을 찾을 수 없습니다.")
        meta = metadata(json.loads(row[0]), True)
        attempts = [json.loads(r[0]) for r in db.execute(
            "SELECT summary FROM attempts WHERE run_id=? ORDER BY idx,rep", (run_id,))]
        rows = shared_attempts(attempts, pack_size(json.loads(row[0])))
        meta["packSize"] = pack_size(json.loads(row[0]))
        validate_schedule(meta)
        return {"format": "truth-benchmark", "version": 1, "run": meta, "attempts": rows}

    return await asyncio.to_thread(task)


async def import_payload(file: dict, hash_value: str) -> str:
    db = await store()
    if file.get("format") != "truth-benchmark" or file.get("version") != 1:
        raise err("지원하지 않는 Truth Benchmark 파일 형식입니다.")
    rows = file.get("attempts")
    if not isinstance(rows, list):
        raise err("회차 목록이 없습니다.")
    run_doc = file.get("run")
    if not isinstance(run_doc, dict):
        raise err("지원하지 않는 Truth Benchmark 파일 형식입니다.")
    meta = metadata(run_doc, True)
    if meta["pack"] != hash_value:
        raise err("현재 문제팩과 기록의 SHA-256이 다릅니다.")
    size = await pack_count(hash_value)
    observations = shared_attempts(rows, size)
    meta["packSize"] = size
    validate_schedule(meta)
    new_id = str(uuid_module.uuid4())
    meta["id"] = new_id
    meta["imported"] = True

    def task():
        with db.conn:
            insert_run(db.conn, meta)
            for obs in observations:
                insert_attempt(db.conn, new_id, obs, None)
        return new_id

    return await asyncio.to_thread(task)


# --------------------------------------------------------------------------
# Bootstrap commands (port of bootstrap.rs)


def public_setup_ready() -> bool:
    required = [
        TRUTH_ROOT / "truth200.json.gz",
        GRADER / "runtime.sha256",
        GRADER / "worker.py",
        GRADER / "isolate.py",
        GRADER / "wasi_runner.py",
        GRADER / "wasi" / "python.wasm",
        GRADER / "wasi" / "lib" / "python313.zip",
        GRADER / "nltk_data" / "tokenizers" / "punkt_tab" / "english" / "ortho_context.tab",
    ]
    if not all(path.is_file() for path in required):
        return False
    site = list((GRADER / "venv" / "lib").glob("python*/site-packages/wasmtime"))
    ifeval = list((GRADER / "venv" / "lib").glob("python*/site-packages/lm_eval/tasks/ifeval/utils.py"))
    return bool(site) and bool(ifeval)


PREPARING = asyncio.Lock()


async def prepare_truth(from_file: bool, send, upload: str | None = None) -> bool:
    if PREPARING.locked():
        raise err("Setup already in progress")
    async with PREPARING:
        script = Path(__file__).resolve().parent / "setup_linux.py"
        args = [str(GRADER_PY) if GRADER_PY.is_file() else "python3", str(script), str(TRUTH_ROOT)]
        if from_file:
            if not upload:
                return False
            args.append(upload)
        proc = await asyncio.create_subprocess_exec(
            *args, cwd=str(DATA),
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL)
        failed = None
        assert proc.stdout is not None
        while True:
            line = await proc.stdout.readline()
            if not line:
                break
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if event.get("step") == -1:
                failed = str(event.get("detail", ""))[:400]
            else:
                await send(event)
        code = await proc.wait()
        if failed:
            raise err(failed)
        if code != 0 or not public_setup_ready():
            raise err("Truth 200 setup did not finish")
        return True