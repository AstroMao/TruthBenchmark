"""Build the standalone x64 grading runtime with stdlib-only Python >= 3.10."""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
from io import BytesIO
import json
from pathlib import Path
import shutil
import os
import subprocess
import tarfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / "resources" / "grader"
SOURCE = ROOT / "grader"
EMBED = ("https://www.python.org/ftp/python/3.13.17/python-3.13.17-embed-amd64.zip",
         "9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38")
WASI = ("https://github.com/brettcannon/cpython-wasi-build/releases/download/v3.13.17/python-3.13.17-wasi_sdk-24.zip",
        "ceec2512d4bf2d2377a4791603e9879329c9b6aa0e7514a19ef827cdefe3b274")
PUNKT = ("https://raw.githubusercontent.com/nltk/nltk_data/gh-pages/packages/tokenizers/punkt_tab.zip",
         "e57f64187974277726a3417ca6f181ec5403676c717672eef6a748a7b20e0106")
PACKAGES = [
    ("lm_eval", "0.4.11", "9c9945475a715558649a38ffcb90f46e7bd23a849524a5e838f249161b030517"),
    ("wasmtime", "51.0.0", "ee0f1c5da515e1b8caaeb755102421a610704777830771d06290fb1e37a9cc49"),
    ("six", "1.17.0", "4721f391ed90541fddacab5acf947aa0d3dc7d27b2e1e8eda2be8970586c3274"),
    ("packaging", "26.4", "81383611a09c1bc0b08b76e0fd5829d7c6824c65b27a6aee339da133f4233ea2"),
    ("click", "8.5.1", "8bb5376d2006950386f8c6427613334a2acadc5f559cb80e638d00b4df957e37"),
    ("langdetect", "1.0.9", "cbc1fef89f8d062739774bd51eda3da3274006b3661d199c2655f6b3f6d605a0"),
    ("joblib", "1.6.0", "3dbbf9f6e4b592a2357b854608e980fe6390d131d7a82f011a377ef2ebef7aba"),
    ("tqdm", "4.70.2", "5420da0446299e28e4ffacbf567e78f76c304202c830ce2d8333284137ec592e"),
    ("nltk", "3.9.4", "f2fa301c3a12718ce4a0e9305c5675299da5ad9e26068218b69d692fda84828f"),
    ("regex", "2026.12.19", "a095104e378b81f57765b4400b08c5e8ffcba2399079789b3e0288d8d9b7c226"),
    ("colorama", "0.4.6", "4f1d9991f5acc0ca119f9d443620b77f9d6b33703e51011c16baf57afb285fc6"),
    ("immutabledict", "4.3.1", "c9facdc0ff30fdb8e35bd16532026cac472a549e182c94fa201b51b25e4bf7bf"),
]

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


def download(url, digest=None):
    req = urllib.request.Request(url, headers={"User-Agent": "TruthBenchmark-build/1"})
    with urllib.request.urlopen(req, timeout=120) as response:
        data = response.read()
    if digest and hashlib.sha256(data).hexdigest() != digest:
        raise RuntimeError(f"SHA256 mismatch: {url}")
    return data


def install_package(spec):
    name, version, digest = spec
    index = json.loads(download(f"https://pypi.org/pypi/{name}/{version}/json"))
    artifact = next(a for a in index["urls"] if a["digests"]["sha256"] == digest)
    data = BytesIO(download(artifact["url"], digest))
    if name == "langdetect":
        with tarfile.open(fileobj=data) as archive:
            for member in archive:
                if not member.isfile():
                    continue
                path = member.name.partition("/")[2]
                if path in ("LICENSE", "NOTICE"):
                    path = "langdetect/" + path
                if path.startswith("langdetect/") and "/tests/" not in path:
                    dest = DEST / path
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_bytes(archive.extractfile(member).read())
    else:
        with zipfile.ZipFile(data) as archive:
            if name == "lm_eval":
                # Only the upstream IFEval modules. Namespace packages avoid loading
                # lm_eval's model backends, datasets, torch or remote code.
                members = [n for n in archive.namelist()
                           if (n.startswith("lm_eval/tasks/ifeval/") and
                               n.count("/") == 3 and n.endswith(".py"))
                           or ".dist-info/licenses/" in n]
                archive.extractall(DEST, members=members)
            else:
                archive.extractall(DEST)
    return f"{name} {version}"


def install_embed(directory):
    with zipfile.ZipFile(BytesIO(download(*EMBED))) as z:
        z.extractall(directory)
        files = set(z.namelist())
    (directory / "python313._pth").write_text("python313.zip\n.\n", encoding="ascii")
    return files


def install_runtime(embed=True):
    if embed:
        install_embed(DEST)
    wasi = download(*WASI)
    with zipfile.ZipFile(BytesIO(wasi)) as z:
        guest = DEST / "wasi"
        z.extractall(guest, members=["python.wasm", "LICENSE"])
    # The only directory preopened to the guest contains this read-only zip.
    lib = guest / "lib"
    lib.mkdir(exist_ok=True)
    subprocess.run([str(DEST / "python.exe"), "-I", "-B", "-c", BUILD_STDLIB,
                    str(lib / "python313.zip")], input=wasi, check=True, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    with zipfile.ZipFile(BytesIO(download(*PUNKT))) as z:
        z.extractall(DEST / "nltk_data" / "tokenizers", members=[
            n for n in z.namelist() if n.startswith("punkt_tab/english/") or n == "punkt_tab/README"
        ])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--refresh", action="store_true", help="redownload pinned runtime dependencies")
    args = parser.parse_args()
    DEST.mkdir(exist_ok=True, parents=True)
    marker = DEST / "runtime.sha256"
    digest = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    required = ("python.exe", "python313.zip", "wasi/python.wasm", "wasi/lib/python313.zip",
                "wasmtime/win32-x86_64/_wasmtime.dll", "lm_eval/tasks/ifeval/utils.py",
                "nltk_data/tokenizers/punkt_tab/english/ortho_context.tab")
    if (args.refresh or not marker.exists() or marker.read_text() != digest or
            not all((DEST / name).is_file() for name in required)):
        with ThreadPoolExecutor(max_workers=6) as pool:
            runtime = pool.submit(install_runtime)
            list(pool.map(install_package, PACKAGES))
            runtime.result()
        marker.write_text(digest, encoding="ascii")
    for module in ("worker.py", "isolate.py", "wasi_runner.py"):
        shutil.copyfile(SOURCE / module, DEST / module)
    print(f"Grader resources: {DEST}")


if __name__ == "__main__":
    main()