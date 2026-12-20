"""Stage the pinned Windows x64 software encoder without installing Python packages."""

import hashlib
import importlib.util
import io
from pathlib import Path
import sys
import os
import tempfile
from urllib.request import urlopen
from zipfile import ZipFile


DEST = Path(__file__).resolve().parents[1] / "resources" / "video"
WHEEL = (
    "https://files.pythonhosted.org/packages/82/0c/a1d49f3dd2688bd750b4986f8e271ad"
    "11f8e729a896070ea25f587b44da8/imageio_ffmpeg-0.8.1-py3-none-win_amd64.whl"
)
WHEEL_SHA = "f27ca4cb85e2d4946deedbce1a81245dfd942a2bcf94b53676fb3956aa95bf1b"
EXE_SHA = "3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec"
MEMBER = "imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v9.0.2.exe"
LICENSE = "https://raw.githubusercontent.com/FFmpeg/FFmpeg/n9.0.2/COPYING.GPLv3"
LICENSE_SHA = "8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903"


def check(data: bytes, expected: str, name: str) -> bytes:
    if hashlib.sha256(data).hexdigest() != expected:
        raise RuntimeError(f"Unexpected SHA-256 for {name}")
    return data


def download(url: str, expected: str) -> bytes:
    print("Fetching", url.rsplit("/", 1)[1], flush=True)
    with urlopen(url, timeout=120) as response:
        return check(response.read(), expected, url)


def cached(path: Path, expected: str) -> bool:
    if not path.is_file():
        return False
    sha = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            sha.update(block)
    return sha.hexdigest() == expected


def encoder() -> bytes:
    package = importlib.util.find_spec("imageio_ffmpeg")
    if package and package.origin:
        local = Path(package.origin).resolve().parents[1] / MEMBER
        if cached(local, EXE_SHA):
            return local.read_bytes()
    with ZipFile(io.BytesIO(download(WHEEL, WHEEL_SHA))) as archive:
        return archive.read(MEMBER)


def verified_write(path: Path, data: bytes) -> None:
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(data)
        tmp = Path(f.name)
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def main() -> None:
    dest = DEST
    if len(sys.argv) != 1:
        if len(sys.argv) != 3 or sys.argv[1] != "--public" or not Path(sys.argv[2]).is_absolute():
            raise ValueError("Invalid encoder destination")
        dest = Path(sys.argv[2])
    dest.mkdir(exist_ok=True, parents=True)
    executable = dest / "ffmpeg.exe"
    license_file = dest / "COPYING.GPLv3"
    if not cached(license_file, LICENSE_SHA):
        verified_write(license_file, download(LICENSE, LICENSE_SHA))
    if not cached(executable, EXE_SHA):
        verified_write(executable, check(encoder(), EXE_SHA, MEMBER))
    (dest / "NOTICE.txt").write_text(
        "Truth Benchmark calls the separate FFmpeg command-line program.\n"
        "FFmpeg 9.0.2 essentials x86_64 (gyan.dev), including libx264.\n"
        "Copyright 2000-2026 the FFmpeg developers and respective contributors.\n"
        "This build is distributed under GPL version 3. See COPYING.GPLv3.\n"
        "Configuration and credits: ffmpeg.exe -buildconf and ffmpeg.exe -L\n"
        "Source references:\n"
        "https://www.gyan.dev/ffmpeg/builds/\n"
        "https://github.com/FFmpeg/FFmpeg/tree/n9.0.2\n"
        "https://code.videolan.org/videolan/x264\n"
        "Binary provenance: https://pypi.org/project/imageio-ffmpeg/0.8.1/\n"
        f"ffmpeg.exe SHA-256: {EXE_SHA}\n",
        encoding="utf-8",
    )
    print(f"Verified {executable} ({executable.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()