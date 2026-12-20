"""Publish only the just-built public staging tree into a fresh sibling folder."""
import base64
import subprocess
import sys
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import uuid
import zipfile

from prepare_public import FILES, CODE

STAGE = Path(__file__).resolve().parents[1]
RELEASE = STAGE / "src-tauri/target/release"
APP = "truth-benchmark.exe"


def ordinary(path):
    if not path.is_file() or path.resolve() != path or not path.is_relative_to(STAGE):
        raise ValueError(f"Missing or redirected stage file: {path}")
    return path


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def check_build_paths(path):
    data = path.read_bytes().lower()
    home = Path.home()
    cargo = Path(os.environ.get("CARGO_HOME") or home / ".cargo").resolve()
    for folder in (home, cargo, STAGE.parent.parent):
        prefix = str(folder).removeprefix("\\\\?\\").lower()
        for variant in (prefix, prefix.replace("\\", "/"), prefix.replace("\\", "\\\\")):
            if any(variant.encode(codec) in data for codec in ("utf-8", "utf-16le")):
                raise ValueError(f"Local build path found in {path.name}. Check Rust path remapping.")


def checked_sources():
    source = ordinary(STAGE / "Truth-Benchmark-public-source.zip")
    names = set(FILES) | {"src-tauri/tauri.conf.json", "README.md"}
    for pattern in CODE:
        names.update(p.relative_to(STAGE).as_posix() for p in STAGE.glob(pattern))
    with zipfile.ZipFile(source) as z:
        if len(z.namelist()) != len(names) or set(z.namelist()) != names:
            raise ValueError("Unexpected public source archive contents")
        for name in names:
            if z.read(name) != ordinary(STAGE / name).read_bytes():
                raise ValueError(f"Source differs from the staged snapshot: {name}")
    return source


def public_resources():
    manifest = json.loads(ordinary(STAGE / "resource-manifest.json").read_text(encoding="utf-8"))
    if "bootstrap/bootstrap.py" not in manifest or "bootstrap/python.exe" not in manifest:
        raise ValueError("Missing bootstrap runtime")
    if any(not re.fullmatch(r"bootstrap/[A-Za-z0-9_][A-Za-z0-9_.-]*", name)
           or "ffmpeg" in name.lower() for name in manifest):
        raise ValueError("Unexpected bootstrap resource")
    notices = "THIRD-PARTY-NOTICES.txt"
    manifest[notices] = digest(ordinary(STAGE / "resources" / notices))
    root = STAGE / "resources"
    actual = {p.relative_to(root).as_posix(): digest(ordinary(p))
              for p in root.rglob("*") if p.is_file()}
    if actual != manifest:
        raise ValueError("Resource list or digest differs from public manifest")
    return {"resources/" + name: root / name for name in sorted(manifest)}


def write_text(path, body, encoding="utf-8"):
    with path.open("x", encoding=encoding, newline="\r\n") as f:
        f.write(body)


def main():
    conf = json.loads(ordinary(STAGE / "src-tauri/tauri.conf.json").read_text(encoding="utf-8-sig"))
    version = conf["version"]
    if (not re.fullmatch(r"public-[a-f0-9]{32}", STAGE.name)
            or STAGE.parent.name != "artifacts"
            or conf["identifier"] != "io.bairedon.truthbench.public"
            or not re.fullmatch(r"\d+\.\d+\.\d+", version)):
        raise ValueError("Use build-public.cmd with a fresh public stage")
    base = f"Truth-Benchmark-{version}-windows-x64"
    source = checked_sources()
    nsis = ordinary(RELEASE / "bundle/nsis" / f"{conf['productName']}_{version}_x64-setup.exe")
    payload = {APP: ordinary(RELEASE / APP), **public_resources()}
    check_build_paths(payload[APP])
    check_build_paths(nsis)
    temp = STAGE.parent / (".packaging-" + uuid.uuid4().hex)
    temp.mkdir()
    portable = temp / (base + "-portable.zip")
    with zipfile.ZipFile(portable, "x", zipfile.ZIP_DEFLATED) as z:
        for name, path in payload.items():
            z.write(path, name)
    with zipfile.ZipFile(portable) as z:
        if z.testzip() is not None or z.namelist() != list(payload):
            raise ValueError("Portable archive failed verification")
    shutil.copyfile(nsis, temp / (base + "-setup.exe"))
    shutil.copyfile(source, temp / f"Truth-Benchmark-{version}-public-source.zip")
    if sys.argv[1:] not in ([], ["--sign"]):
        raise ValueError("Expected --sign or no arguments")
    signed = bool(sys.argv[1:])
    url = json.loads(ordinary(STAGE / "release.json").read_text(encoding="utf-8"))["github"]
    repo = url.removeprefix("https://github.com/")
    if url == repo or not re.fullmatch(r"[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+", repo):
        raise ValueError("Invalid HTTPS GitHub project")
    one_line = (f'curl.exe -fsSL "https://github.com/{repo}/releases/latest/download/Install.cmd" '
                '-o "%TEMP%\\TruthInstall.cmd" && "%TEMP%\\TruthInstall.cmd" "D:\\Tools\\Truth Benchmark"')
    if signed:
        key = json.loads(ordinary(STAGE / "update-key.json").read_text(encoding="ascii"))
        for part in ("modulus", "exponent"):
            base64.b64decode(key[part], validate=True)
        ps = ordinary(STAGE / "scripts/install.ps1.in").read_text(encoding="ascii")
        ps = ps.replace("@REPO@", repo).replace("@MODULUS@", key["modulus"]).replace("@EXPONENT@", key["exponent"])
        template = ordinary(STAGE / "scripts/install-public.cmd.in").read_text(encoding="ascii")
        write_text(temp / "install.ps1", ps, "ascii")
        write_text(temp / "Install.cmd", template.replace("@INSTALLER@", ps), "ascii")
        def asset(p):
            return {"bytes": p.stat().st_size, "sha256": digest(p)}
        payload_file = STAGE / f"metadata-{uuid.uuid4().hex}.payload"
        signature = payload_file.with_suffix(".sig")
        payload_file.write_bytes(json.dumps({"format": 1, "repository": repo, "platform": "windows-x64",
            "version": version, "setup": asset(temp / (base + "-setup.exe")), "portable": asset(portable)},
            sort_keys=True, separators=(",", ":")).encode("ascii"))
        shell = str(Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe")
        args = [shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]
        subprocess.run(args + [str(ordinary(STAGE / "scripts/sign-release.ps1")), "-Repo", repo, "-PublicKey",
            str(STAGE / "update-key.json"), "-Payload", str(payload_file), "-Signature", str(signature)],
            check=True, creationflags=subprocess.CREATE_NO_WINDOW)
        envelope = {"payload": base64.b64encode(payload_file.read_bytes()).decode("ascii"),
                    "signature": signature.read_text(encoding="ascii")}
        write_text(temp / "latest.json", json.dumps(envelope, separators=(",", ":")), "ascii")
        subprocess.run(args + [str(temp / "install.ps1"), "-VerifyRelease", str(temp)],
                       check=True, creationflags=subprocess.CREATE_NO_WINDOW)
    guide = (f"""GitHub Releases · CMD
{one_line}

Install.cmd "D:\\Tools\\Truth Benchmark"
ZIP 없이 최신 설치 파일을 직접 받아 새 폴더에 설치합니다.
Install.cmd downloads and verifies the latest installer. Choose an empty directory.
""" if signed else "Local build. Do not publish this build as an update.\n")
    write_text(temp / "README.txt", f"""Truth Benchmark Public {version} · Windows x64
© 2026 BaireDon · MIT · {url}

{guide}
일반 설치 / Setup: {base}-setup.exe
포터블 / Portable: {portable.name}
포터블은 새 폴더에 풀고 resources 옆의 truth-benchmark.exe를 실행하세요.
Extract the portable ZIP to a new folder. Keep resources beside truth-benchmark.exe.

프로젝트 홈 → 프로그램 정보에서 자동 업데이트를 관리합니다.
자동 업데이트를 켜면 새 버전을 받아 두고 프로젝트 홈에서 종료할 때 설치합니다.
Updates are downloaded in advance and installed when quitting from Projects.
Change automatic updates or install immediately from About.

기존 기록과 문제 원문은 포함하지 않습니다. 최초 채점 준비 시 인터넷이 필요합니다.
First run requires Internet access for the grading tools. No personal records are included.
Optional video export: Get FFmpeg in the app, or use an FFmpeg with libx264 on PATH.
Licenses: resources/THIRD-PARTY-NOTICES.txt and resources/bootstrap/LICENSE.txt.
""", "utf-8-sig")
    sums = "".join(f"{digest(p)}  {p.name}\n" for p in sorted(temp.iterdir()))
    write_text(temp / "SHA256SUMS", sums, "ascii")
    number = 1
    while True:
        target = STAGE.parent / (base if number == 1 else f"{base}-{number}")
        # Windows directory rename is atomic and refuses an existing destination.
        if not target.exists():
            try:
                temp.rename(target)
                break
            except FileExistsError:
                pass
        number += 1
    print(f"Public Windows package: {target}")


if __name__ == "__main__":
    main()