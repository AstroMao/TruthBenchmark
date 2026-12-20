"""First-run Truth 200 preparation. Only pinned public inputs, never any run data."""
from __future__ import annotations
from concurrent.futures import ThreadPoolExecutor, as_completed
import gzip
import hashlib
import json
import os
from pathlib import Path
import random
import shutil
import sys
import tempfile
import zipfile
from io import BytesIO

import prepare_grader as runtime
from fetch_gpqa import fetch_gpqa
from fetch_lcb import fetch_lcb

HERE = Path(__file__).resolve().parent
PACK_ID = "12993ba9c675d81cc15a88d91929643b6ba5aabfd8d36a09722a7da14ba95c02"
ITEMS_SHA = "4f165bdb58b1d75e2f537b26993333a7c80e2b45bd57ab9c741af144430e7e42"
PACK_SHA = "56a51aeed719710b329fe33ea38bea24123b96c787acb05517b3041f27077aa3"
BASE = "https://huggingface.co/datasets/"
AIME = {
    2025: ("MathArena/aime_2025", "c94da77eb22bbd6439e62a323bec18493a421302",
           "9f9066ff48ad2e31f9bf1b1ac6d5e80693195f987985f2859f89dd25ffa51c2d"),
    2024: ("HuggingFaceH4/aime_2024", "2fe88a2f1091d5048c0f36abc874fb997b3dd99a",
           "26139847601a5037c237d5928b195e7260ca8074cf4f264b794af42847f79ccf"),
}
IFEVAL = (BASE + "google/IFEval/resolve/966cd89545d6b6acfd7638bc708b98261ca58e84/ifeval_input_data.jsonl",
          "6a85310ca8ce15eff755aa08a3a4ff931c7e273e7515ebb3c492ea85fd8288f2")
# Use just the signed-by-digest extension for the two Parquet files during setup.
DUCK = ("https://files.pythonhosted.org/packages/40/d5/6b7ddda7713a788ab2d622c7267ec317718f2bdc746ce1fca49b7ff0e50f/duckdb-1.4.3-cp313-cp313-win_amd64.whl",
        "6db124f53a3edcb32b0a896ad3519e37477f7e67bf4811cb41ab60c1ef74e4c8")
WORKERS = ("worker.py", "isolate.py", "wasi_runner.py")
REQUIRED = ("python.exe", "python313.zip", "wasi/python.wasm", "wasi/lib/python313.zip",
            "wasmtime/win32-x86_64/_wasmtime.dll", "lm_eval/tasks/ifeval/utils.py",
            "nltk_data/tokenizers/punkt_tab/english/ortho_context.tab", *WORKERS)


def report(step, detail):
    print(json.dumps({"step": step, "detail": str(detail)}, ensure_ascii=True), flush=True)


def canonical(obj):
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def save(path, data):
    # Crash or cancellation leaves the last committed file untouched.
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(data)
    os.replace(f.name, path)


def seeds(i):
    return [1000+i, 2000+i, 3000+i]


def math_rows(work):
    # The isolated embedded interpreter doesn't import user site packages.
    # Keep the extension separate from the grading runtime.
    tmp = work / "parquet"
    tmp.mkdir(exist_ok=True)
    with zipfile.ZipFile(BytesIO(runtime.download(*DUCK))) as z:
        lib, = [n for n in z.namelist() if n.startswith("_duckdb") and n.endswith(".pyd") and "/" not in n]
        z.extract(lib, tmp)
    sys.path.insert(0, str(tmp))
    import _duckdb
    out = []
    with _duckdb.connect(":memory:", config={"threads": "1", "enable_external_file_cache": "false",
                                            "autoinstall_known_extensions": "false"}) as db:
        for year, (repo, revision, sha) in AIME.items():
            report(1, repo)
            path = tmp / f"{year}.parquet"
            save(path, runtime.download(f"{BASE}{repo}/resolve/{revision}/data/train-00000-of-00001.parquet", sha))
            key = "problem_idx" if year == 2025 else "id"
            rows = db.execute(f"SELECT {key}, problem, answer FROM read_parquet(?)", [str(path)]).fetchall()
            if len(rows) != 30:
                raise ValueError("AIME row count mismatch")
            selected = range(30) if year == 2025 else sorted(random.Random(0).sample(range(30), 20))
            for i in selected:
                rid, problem, ans = rows[i]
                sid = rid if year == 2025 else str(rid)
                out.append(dict(id=f"math-aime{year}-{sid if year==2025 else i:02}", category="math",
                                source=repo, source_id=sid,
                                prompt=problem + "\nPlease reason step by step, and put your final answer within \\boxed{}.",
                                answer=str(int(ans)), grader="boxed-integer", seeds=seeds(len(out))))
    return out


def instructions():
    rows = [json.loads(line) for line in runtime.download(*IFEVAL).splitlines()[:50]]
    return [dict(id=f"ifeval-{r['key']}", category="ifeval", source="google/IFEval", source_id=r["key"],
                 prompt=r["prompt"], instruction_id_list=r["instruction_id_list"], kwargs=r["kwargs"],
                 grader="ifeval-strict+loose", seeds=seeds(i)) for i, r in enumerate(rows, 150)]


def local_rows(path):
    opener = gzip.open if path.suffix.lower() == ".gz" else open
    with opener(path, "rb") as f:
        raw = f.read(256 * 1024 * 1024 + 1)
    if len(raw) > 256 * 1024 * 1024:
        raise ValueError("File exceeds 256 MiB")
    items = json.loads(raw)["items"]
    for q in items:
        q.pop("ko", None)
        q.pop("en", None)
    return items


def assemble(work, original):
    if original:
        report(1, original.name)
        items = local_rows(original)
    else:
        index = json.loads((HERE / "lcb-index.json").read_bytes())
        todo = [("AIME", lambda: math_rows(work)),
                ("LiveCodeBench", lambda: fetch_lcb(index, progress=lambda msg: report(2, msg))),
                ("GPQA Diamond", lambda: fetch_gpqa(github=True, progress=lambda msg: report(3, msg))),
                ("IFEval", instructions)]
        items = []
        # Cache only validated sections. A dropped connection needn't restart a 128 MiB transfer.
        for step, (name, fetch) in enumerate(todo, 1):
            report(step, name)
            path = work / f"section-{step}.json.gz"
            try:
                chunk = gzip.decompress(path.read_bytes())
                if digest(chunk) != (work / f"section-{step}.sha256").read_text("ascii"):
                    raise ValueError("section checksum")
                group = json.loads(chunk)
            except (OSError, EOFError, ValueError):
                group = fetch()
                if len(group) != 50:
                    raise ValueError(f"{name}: expected 50 questions")
                chunk = canonical(group)
                save(path, gzip.compress(chunk, 4, mtime=0))
                save(work / f"section-{step}.sha256", digest(chunk).encode())
            items.extend(group)
    report(5, "200 / 200 · SHA-256")
    if len(items) != 200 or sum(q.get("n_tests", 0) for q in items) != 1971 or digest(canonical(items)) != ITEMS_SHA:
        raise ValueError("Truth 200 · question / test checksum mismatch")
    titles = json.loads((HERE / "topics.json").read_bytes())
    for i, row in enumerate(items):
        row["ko"], row["en"] = titles.get(row["id"], [f"GPQA Diamond · #{i-99}"] * 2)
    data = canonical({"hash": PACK_ID, "items": items})
    if digest(data) != PACK_SHA:
        raise ValueError("Truth 200 · title checksum mismatch")
    return data


def ensure_grader(work):
    dest = work / "grader"
    runtime.DEST = dest
    dest.mkdir(exist_ok=True)
    marker = dest / "runtime.sha256"
    version = digest((HERE / "prepare_grader.py").read_bytes())
    report(6, "Python · WASI")
    if (not marker.is_file() or marker.read_text("ascii") != version or
            not all((dest / n).is_file() for n in REQUIRED)):
        for file in HERE.iterdir():
            if file.is_file() and (file.name in WORKERS or file.suffix not in (".py", ".json")):
                shutil.copyfile(file, dest / file.name)
        with ThreadPoolExecutor(max_workers=5) as pool:
            jobs = [pool.submit(runtime.install_runtime, False)]
            jobs += [pool.submit(runtime.install_package, spec) for spec in runtime.PACKAGES]
            for done, f in enumerate(as_completed(jobs), 1):
                name = f.result() or "WASI"
                report(6, f"{name} · {done}/{len(jobs)}")
        if not all((dest / n).is_file() for n in REQUIRED):
            raise ValueError("Incomplete grading runtime")
        save(marker, version.encode())


def main():
    work = Path(sys.argv[1]).resolve()
    work.mkdir(exist_ok=True, parents=True)
    original = Path(sys.argv[2]) if len(sys.argv) > 2 else None
    data = assemble(work, original)
    ensure_grader(work)
    save(work / "truth200.json.gz", gzip.compress(data, 5, mtime=0))
    report(7, "Truth 200")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        report(-1, f"{type(exc).__name__}: {str(exc)[:350]}")
        sys.exit(1)
