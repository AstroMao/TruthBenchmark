"""First-run Truth 200 preparation, Linux edition.

Port of scripts/bootstrap.py + scripts/prepare_grader.py for Linux hosts.
Differences from the Windows build, all forced by the platform:

- The grading runtime is a venv on CPython 3.13, because the WASI guest is
  CPython 3.13 and its stdlib zip must be compiled with a matching magic
  number. A 3.13 interpreter comes from uv ("uv venv --python 3.13" fetches
  one on demand) or a system python3.13.
- lm_eval is never pip-installed. Like upstream, only the wheel's
  lm_eval/tasks/ifeval/*.py subset is extracted as namespace packages, so
  numpy/torch/requests never enter the grading runtime.
- duckdb (setup-time only, for reading the AIME parquet) joins the same venv;
  upstream shipped a loose _duckdb.pyd next to the embedded interpreter.
- Stage 1 runs on any Python >= 3.10, builds the runtime, then re-execs
  itself with the 3.13 grading interpreter for the checksum-verified pack
  assembly and guest stdlib build.

Question content is verified exactly as upstream: section checksums, the
ITEMS_SHA over all 200 questions, and the final PACK_SHA over the titled
pack. The WASI SDK zip and punkt_tab.zip keep their pinned SHA-256.
"""
from __future__ import annotations
from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import zipfile
from io import BytesIO
from pathlib import Path
import urllib.request

HERE = Path(__file__).resolve().parent   # repo/web
REPO = HERE.parent
SCRIPTS = REPO / "scripts"
GRADER_SRC = REPO / "grader"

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
WASI = ("https://github.com/brettcannon/cpython-wasi-build/releases/download/v3.13.17/python-3.13.17-wasi_sdk-24.zip",
        "ceec2512d4bf2d2377a4791603e9879329c9b6aa0e7514a19ef827cdefe3b274")
PUNKT = ("https://raw.githubusercontent.com/nltk/nltk_data/gh-pages/packages/tokenizers/punkt_tab.zip",
         "e57f64187974277726a3417ca6f181ec5403676c717672eef6a748a7b20e0106")
# Same pins as upstream prepare_grader.py. Wheel files are installed by
# version with uv (which resolves the platform-correct artifact); the
# digest-pinned downloads that matter for content integrity — the question
# datasets, the WASI SDK and punkt_tab — are verified below.
PACKAGES = [
    "wasmtime==51.0.0", "six==1.17.0", "packaging==26.4", "click==8.5.1",
    "langdetect==1.0.9", "joblib==1.6.0", "tqdm==4.70.2", "nltk==3.9.4",
    "regex==2026.12.19", "colorama==0.4.6", "immutabledict==4.3.1",
]
LMEVAL = ("lm_eval", "0.4.11", "9c9945475a715558649a38ffcb90f46e7bd23a849524a5e838f249161b030517")
WORKERS = ("worker.py", "isolate.py", "wasi_runner.py")
REQUIRED = ("wasi/python.wasm", "wasi/lib/python313.zip",
            "nltk_data/tokenizers/punkt_tab/english/ortho_context.tab", *WORKERS)

# Generate sourceless .pyc files with the exact interpreter used by the guest.
# Recompiling the stdlib in every fresh guest dominates small stdin test cases.
BUILD_STDLIB = """
import importlib.util, io, marshal, sys, zipfile
header = importlib.util.MAGIC_NUMBER + bytes(12)
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as src, zipfile.ZipFile(sys.argv[1], 'w') as dest:
    for name in src.namelist():
        if name.startswith('lib/python3.13/') and name.endswith('.py'):
            relative = name.removeprefix('lib/python3.13/')
            code = compile(src.read(name), '/lib/python313.zip/' + relative, 'exec', dont_inherit=True)
            dest.writestr(zipfile.ZipInfo(relative + 'c'), header + marshal.dumps(code))
"""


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


def download(url, digest_value=None):
    req = urllib.request.Request(url, headers={"User-Agent": "TruthBenchmark-build/1"})
    with urllib.request.urlopen(req, timeout=120) as response:
        data = response.read()
    if digest_value and hashlib.sha256(data).hexdigest() != digest_value:
        raise RuntimeError(f"SHA256 mismatch: {url}")
    return data


def seeds(i):
    return [1000+i, 2000+i, 3000+i]


# --------------------------------------------------------------------------
# Stage 1: build the CPython 3.13 grading runtime, then re-exec on it.


def find_uv():
    found = shutil.which("uv")
    if found:
        return found
    local = Path.home() / ".local" / "bin" / "uv"
    return str(local) if local.is_file() else None


def site_packages(py):
    result = subprocess.run([py, "-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"],
                            capture_output=True, text=True, timeout=30)
    if result.returncode != 0 or not result.stdout.strip():
        raise ValueError("cannot resolve site-packages")
    return Path(result.stdout.strip())


def install_lm_eval_subset(py, sp):
    """Upstream extracts only lm_eval/tasks/ifeval/*.py from the wheel."""
    name, version, sha = LMEVAL
    index = json.loads(download(f"https://pypi.org/pypi/{name}/{version}/json"))
    artifact = next((a for a in index["urls"] if a["digests"]["sha256"] == sha), None)
    if artifact is None:
        raise ValueError("lm_eval wheel digest not found on PyPI")
    data = BytesIO(download(artifact["url"], sha))
    with zipfile.ZipFile(data) as archive:
        members = [n for n in archive.namelist()
                   if (n.startswith("lm_eval/tasks/ifeval/") and
                       n.count("/") == 3 and n.endswith(".py"))
                   or ".dist-info/licenses/" in n]
        archive.extractall(sp, members=members)


def stage1(root, original):
    dest = root / "grader"
    dest.mkdir(parents=True, exist_ok=True)
    venv = dest / "venv"
    py = venv / "bin" / "python"
    uv = find_uv()
    if not uv and not shutil.which("python3.13"):
        raise ValueError("CPython 3.13 needed for the WASI guest stdlib. "
                         "Install uv (pip install --user uv) or python3.13.")
    if not py.is_file():
        report(6, "Python 3.13 runtime")
        if uv:
            command = [uv, "venv", "--python", "3.13", str(venv)]
        else:
            command = [shutil.which("python3.13"), "-m", "venv", str(venv)]
        result = subprocess.run(command, capture_output=True, text=True, timeout=600)
        if result.returncode != 0:
            raise ValueError("venv creation failed: " + (result.stderr or result.stdout)[-300:])
    if not py.is_file():
        raise ValueError("grading venv was not created")
    report(6, "pinned packages")
    if uv:
        base = [uv, "pip", "install", "--python", str(py), "--no-deps"]
    else:
        base = [str(py), "-m", "pip", "install", "--quiet", "--no-deps"]
    result = subprocess.run([*base, *PACKAGES, "duckdb==1.4.3"], capture_output=True, text=True, timeout=900)
    if result.returncode != 0:
        # A pinned duckdb wheel may not exist for this platform; retry unpinned.
        result = subprocess.run([*base, *PACKAGES, "duckdb"], capture_output=True, text=True, timeout=900)
    if result.returncode != 0:
        raise ValueError("package install failed: " + (result.stderr or result.stdout)[-400:])
    report(6, "IFEval modules")
    install_lm_eval_subset(str(py), site_packages(str(py)))
    report(6, "runtime check")
    check = ("import six, langdetect, nltk, wasmtime, duckdb; "
             "from lm_eval.tasks.ifeval.utils import InputExample, "
             "test_instruction_following_strict; print('ok')")
    result = subprocess.run([str(py), "-I", "-c", check], capture_output=True, text=True, timeout=180)
    if result.returncode != 0 or "ok" not in result.stdout:
        raise ValueError("runtime check failed: " + (result.stderr or result.stdout)[-400:])
    # Hand the rest to the grading interpreter (3.13: matching stdlib magic).
    args = [str(py), str(Path(__file__).resolve()), str(root)]
    if original:
        args.append(str(original))
    os.execve(str(py), args, dict(os.environ, TB_SETUP_STAGE="2"))


# --------------------------------------------------------------------------
# Stage 2: pack assembly + guest runtime (runs on the 3.13 grading venv).


def math_rows(work):
    import duckdb
    tmp = work / "parquet"
    tmp.mkdir(exist_ok=True)
    out = []
    with duckdb.connect(":memory:", config={"threads": "1", "enable_external_file_cache": "false",
                                            "autoinstall_known_extensions": "false"}) as db:
        for year, (repo, revision, sha) in AIME.items():
            report(1, repo)
            path = tmp / f"{year}.parquet"
            save(path, download(f"{BASE}{repo}/resolve/{revision}/data/train-00000-of-00001.parquet", sha))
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
    rows = [json.loads(line) for line in download(*IFEVAL).splitlines()[:50]]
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


def assemble(work, original, fetch_gpqa, fetch_lcb):
    if original:
        report(1, original.name)
        items = local_rows(original)
    else:
        index = json.loads((SCRIPTS / "lcb-index.json").read_bytes())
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
    titles = json.loads((SCRIPTS / "topics.json").read_bytes())
    for i, row in enumerate(items):
        row["ko"], row["en"] = titles.get(row["id"], [f"GPQA Diamond · #{i-99}"] * 2)
    data = canonical({"hash": PACK_ID, "items": items})
    if digest(data) != PACK_SHA:
        raise ValueError("Truth 200 · title checksum mismatch")
    return data


def ensure_grader(work):
    dest = work / "grader"
    dest.mkdir(exist_ok=True)
    marker = dest / "runtime.sha256"
    version = digest(Path(__file__).read_bytes())
    report(6, "Python · WASI")
    if (not marker.is_file() or marker.read_text("ascii") != version or
            not all((dest / n).is_file() for n in REQUIRED)):
        for name, src in (("worker.py", GRADER_SRC / "worker.py"),
                          ("wasi_runner.py", GRADER_SRC / "wasi_runner.py"),
                          ("isolate.py", HERE / "isolate.py")):
            shutil.copyfile(src, dest / name)
        wasi = download(*WASI)
        guest = dest / "wasi"
        guest.mkdir(exist_ok=True)
        with zipfile.ZipFile(BytesIO(wasi)) as z:
            z.extractall(guest, members=["python.wasm", "LICENSE"])
        # The only directory preopened to the guest contains this read-only zip.
        lib = guest / "lib"
        lib.mkdir(exist_ok=True)
        report(6, "guest stdlib")
        subprocess.run([sys.executable, "-I", "-B", "-c", BUILD_STDLIB,
                        str(lib / "python313.zip")],
                       input=wasi, check=True, stdout=subprocess.DEVNULL)
        with zipfile.ZipFile(BytesIO(download(*PUNKT))) as z:
            z.extractall(dest / "nltk_data" / "tokenizers", members=[
                n for n in z.namelist() if n.startswith("punkt_tab/english/") or n == "punkt_tab/README"
            ])
        if not all((dest / n).is_file() for n in REQUIRED):
            raise ValueError("Incomplete grading runtime")
        save(marker, version.encode())


def stage2(root, original):
    sys.path.insert(0, str(GRADER_SRC))
    from fetch_gpqa import fetch_gpqa
    from fetch_lcb import fetch_lcb
    data = assemble(root, original, fetch_gpqa, fetch_lcb)
    ensure_grader(root)
    save(root / "truth200.json.gz", gzip.compress(data, 5, mtime=0))
    report(7, "Truth 200")


def main():
    root = Path(sys.argv[1]).resolve()
    root.mkdir(parents=True, exist_ok=True)
    original = Path(sys.argv[2]) if len(sys.argv) > 2 else None
    if os.environ.get("TB_SETUP_STAGE") == "2":
        stage2(root, original)
    else:
        stage1(root, original)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        report(-1, f"{type(exc).__name__}: {str(exc)[:350]}")
        sys.exit(1)