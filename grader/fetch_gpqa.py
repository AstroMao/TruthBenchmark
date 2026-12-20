"""Reconstruct questions 101–150 locally from the authors' GPQA Diamond data.

David Rein et al., GPQA: A Graduate-Level Google-Proof Q&A Benchmark.
https://github.com/idavidrein/gpqa#dataset-download
https://huggingface.co/datasets/Idavidrein/gpqa
CC BY 4.0: https://creativecommons.org/licenses/by/4.0/
Changes: 50 selected rows, reordered alternatives and evaluation prompt.
Keep examples out of public text, screenshots, videos and shared records.

No import-time network access. The caller explicitly opts into one source.
Do not send or log the returned question records outside their intended use.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
from pathlib import Path
import random
import re
import urllib.error
import urllib.parse
import urllib.request
import zipfile

GITHUB_REVISION = "56686c06f5e19865c153de0fdb11be3890014df7"
HF_REVISION = "83022cefff930aea54f654c0b282e74b9eeda5c6"
GITHUB_BASE = "https://raw.githubusercontent.com/idavidrein/gpqa/" + GITHUB_REVISION + "/"
HF_CSV = "https://huggingface.co/datasets/Idavidrein/gpqa/resolve/" + HF_REVISION + "/gpqa_diamond.csv"
README_SHA256 = "0be2cf410fecf82fb811f02e2314ecc5a19decc1515014498e59bae4680d4d81"
ZIP_SHA256 = "461ae7329f15a3e35f8184d2dac24b990f34fdf12f366ca4062d8e6638cd08dc"
CSV_SHA256 = "41d1213cd7a4998605a26c2798500652572007161b3a92817ba46b35befcd305"
CSV_BYTES = 1_373_492
ZIP_BYTES = 2_348_038
README_BYTES = 3557
PROMPT = (
    "Answer the following multiple choice question. The last line of your response should be of the "
    "following format: 'Answer: $LETTER' (without quotes) where LETTER is one of ABCD. "
    "Think step by step before answering.\n\n"
    "{question}\n\nA) {a}\nB) {b}\nC) {c}\nD) {d}"
)
OPTION_FIELDS = ("Correct Answer", "Incorrect Answer 1", "Incorrect Answer 2", "Incorrect Answer 3")

# Zero-based CSV row numbers and public record identifiers from scripts/index_gpqa.py.
SET_SHA256 = "5ddab0169f91974be29f70fac91abb559c1c69290f9b46ea8a115efa4fde6c29"
INDEX = (
    (0, "rec06pnAkLOr2t2mp"),
    (3, "rec0yTRmO1o1xCA6H"),
    (10, "rec4L69T0Y1AS4AFS"),
    (15, "rec5rjeLsEq5Fg7Oj"),
    (18, "rec8nshandHARTkrg"),
    (23, "recAAJoHMW45Lv5je"),
    (24, "recBGxVySx1pkrO1i"),
    (25, "recBXlqrZUCR897It"),
    (35, "recGFKDUd8qgz81Zl"),
    (37, "recHVUd2DkoKfedJZ"),
    (52, "recL9MFV5zmdlle5T"),
    (55, "recLrRirj7iXoB0rU"),
    (62, "recOYsaYs6RmtlTDy"),
    (64, "recOvqPKUtyy9ISA1"),
    (66, "recPSTGXK3P39yNYT"),
    (72, "recS48OsU6kVadBPW"),
    (77, "recV1nqYQvpII94oC"),
    (79, "recVvpD8miVjmmyfe"),
    (80, "recWPMm91mGDLXONm"),
    (84, "recXvQ6gWAmyakrpD"),
    (85, "recYA3LPsCvF1fTMI"),
    (90, "recZWeueB7lSPR6wN"),
    (91, "recZbxrocrxh9YENH"),
    (98, "recb2M22zaD3tL6Qc"),
    (102, "recclFbsjbaiVVnnV"),
    (103, "recdya6FuYraBU5Rh"),
    (107, "recgI6tUQ7RLJRWGx"),
    (111, "rechgQucGlrnt8KRV"),
    (113, "recihePFulRgNKsIn"),
    (120, "reckl6PkaEMWM50yZ"),
    (122, "recmI7EiLv72PxmYK"),
    (124, "recmwwQJnx7ll7bqL"),
    (126, "recnGEpF1srQpaqWq"),
    (129, "recnjViFrqlZNL3fY"),
    (130, "reco8WSc71p8zAv4q"),
    (133, "recpJmTOXx6T48nDJ"),
    (136, "recqGD3fxPCI59vPQ"),
    (140, "recrNbtgTNoabJJi6"),
    (141, "recrs0kUo7Ua1xhKO"),
    (143, "rect4iLrSfUwkNTno"),
    (149, "recvZlMbpPz0yLDle"),
    (154, "recyPffUDqC2k7ZZO"),
    (156, "recypVp2NmPlBKVTp"),
    (158, "reczUoM8JsxU6pYxr"),
    (163, "rec32C1ZEapBnCC0E"),
    (173, "recLB0EkQ54bYVhnd"),
    (183, "recYCMJWH7IpcdqwE"),
    (188, "recgC4GJ8wUemlUQD"),
    (193, "recwlwlcPvXVNPmvl"),
    (194, "recyrk6XBVwugG5u8"),
)


class GPQAError(ValueError):
    """A preparation error safe to display without leaking tokens or question text."""


class _OriginOnly(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        old = urllib.parse.urlsplit(req.full_url)
        new = urllib.parse.urlsplit(newurl)
        if new.scheme != "https" or new.netloc != old.netloc:
            raise GPQAError("GPQA 다운로드가 외부 주소로 변경되어 중단했습니다.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _verify(data: bytes, size: int, digest: str, name: str) -> bytes:
    if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
        raise GPQAError(f"GPQA {name}의 버전 또는 체크섬이 다릅니다. 공식 원본을 확인하세요.")
    return data


def _download(url: str, size: int, token: str | None = None) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "TruthBenchmark/GPQA"})
    if token is not None:
        if not re.fullmatch(r"[A-Za-z0-9._~-]+", token):
            raise GPQAError("Hugging Face 토큰 형식을 확인하세요.")
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.build_opener(_OriginOnly()).open(req, timeout=60) as response:
            return response.read(size + 1)
    except urllib.error.HTTPError as exc:
        if token and exc.code in (401, 403):
            raise GPQAError("Hugging Face에서 GPQA 이용 조건에 동의하고 읽기 권한을 확인하세요.") from None
        raise GPQAError(f"GPQA 공식 자료 다운로드 실패 (HTTP {exc.code})") from None
    except (OSError, urllib.error.URLError, EOFError):
        raise GPQAError("GPQA 공식 자료를 받지 못했습니다. 네트워크 연결을 확인하세요.") from None


def _unpack(archive: bytes, password: bytes) -> bytes:
    _verify(archive, ZIP_BYTES, ZIP_SHA256, "dataset.zip")
    try:
        with zipfile.ZipFile(io.BytesIO(archive)) as z:
            member = z.getinfo("dataset/gpqa_diamond.csv")
            if member.file_size != CSV_BYTES:
                raise GPQAError("GPQA Diamond 파일 크기가 올바르지 않습니다.")
            # Never extract any archive path to the filesystem.
            with z.open(member, pwd=password) as f:
                return f.read(CSV_BYTES + 1)
    except (zipfile.BadZipFile, KeyError, RuntimeError, OSError):
        raise GPQAError("연구진의 GPQA 압축 파일과 공식 열기 안내를 확인하세요.") from None


def _official_github() -> bytes:
    # The researchers publish both the data and its opening instructions.
    # Use the pinned README verbatim. If it changes, stop rather than guessing.
    instructions = _verify(_download(GITHUB_BASE + "README.md", README_BYTES),
                           README_BYTES, README_SHA256, "README")
    match = re.search(rb"with this password: "+rb"\x60([^\x60\r\n]+)\x60", instructions)
    if match is None:
        raise GPQAError("GPQA 연구진의 공식 열기 안내를 확인할 수 없습니다.")
    return _unpack(_download(GITHUB_BASE + "dataset.zip", ZIP_BYTES), match[1])


def _local(source: str | Path, password: str | None) -> bytes:
    path = Path(source)
    ext = path.suffix.lower()
    if ext not in (".csv", ".zip"):
        raise GPQAError("공식 gpqa_diamond.csv 또는 dataset.zip 파일을 선택하세요.")
    if ext == ".zip" and not password:
        raise GPQAError("직접 받은 ZIP에는 연구진이 안내한 열기 문자열이 필요합니다.")
    if ext == ".csv" and password:
        raise GPQAError("CSV에는 열기 문자열을 사용하지 않습니다.")
    try:
        if not path.is_file():
            raise GPQAError("GPQA 파일을 확인하세요.")
        with path.open("rb") as f:
            content = f.read((ZIP_BYTES if ext == ".zip" else CSV_BYTES) + 1)
    except OSError:
        raise GPQAError("GPQA 파일을 읽을 수 없습니다.") from None
    return _unpack(content, password.encode("utf-8")) if password else content


def _convert(csv_bytes: bytes) -> list[dict]:
    _verify(csv_bytes, CSV_BYTES, CSV_SHA256, "gpqa_diamond.csv")
    reader = csv.DictReader(io.StringIO(csv_bytes.decode("utf-8-sig"), newline=""))
    rows = list(reader)
    if len(rows) != 198:
        raise GPQAError("GPQA Diamond 원본 문항 수가 다릅니다.")
    items = []
    for number, (position, record_id) in enumerate(INDEX, start=100):
        row = rows[position]
        if row["Record ID"] != record_id:
            raise GPQAError(f"GPQA {number+1}번 원본 레코드 ID가 다릅니다.")
        order = list(range(4))
        random.Random("gpqa-" + record_id).shuffle(order)
        a, b, c, d = (row[OPTION_FIELDS[j]].strip() for j in order)
        items.append({
            "id": "reason-gpqa-" + record_id,
            "category": "reason",
            "source": "Idavidrein/gpqa (gpqa_diamond.csv)",
            "source_id": record_id,
            "domain": row["High-level domain"],
            "choice_order": order,
            "prompt": PROMPT.format(question=row["Question"].strip(), a=a, b=b, c=c, d=d),
            "answer": "ABCD"[order.index(0)],
            "grader": "gpqa-letter",
            "seeds": [1000 + number, 2000 + number, 3000 + number],
        })
    serialized = json.dumps(items, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    if len(items) != 50 or hashlib.sha256(serialized).hexdigest() != SET_SHA256:
        raise GPQAError("GPQA 50문항 복원 결과가 기준 문제집과 다릅니다.")
    return items


def fetch_gpqa(source: str | Path | None = None, *, progress=None, github: bool = False,
               token: str | None = None, password: str | None = None) -> list[dict]:
    """Select one: explicit authors' GitHub opt-in, local file, or authorized HF token.

    The callback receives plain status strings only. This function does not cache
    the downloaded material or modify the selected source file.
    """
    report = progress if progress is not None else lambda _: None
    if (int(source is not None) + int(bool(github)) + int(bool(token))) != 1:
        raise GPQAError("GPQA 출처 한 가지를 선택하세요. 공식 GitHub, 로컬 파일 또는 Hugging Face입니다.")
    if password and source is None:
        raise GPQAError("열기 문자열은 직접 선택한 ZIP에만 사용합니다.")
    if github:
        report("GPQA 연구진 공식 GitHub에서 배포 자료 확인 중")
        data = _official_github()
    elif source is not None:
        report("GPQA 로컬 파일 확인 중")
        data = _local(source, password)
    else:
        report("Hugging Face GPQA 공식 데이터셋 확인 중")
        data = _download(HF_CSV, CSV_BYTES, token)
    report("GPQA Diamond 문항 순서, 선택지, 정답과 시드 검증 중")
    items = _convert(data)
    report("GPQA Diamond 50문항 일치 확인")
    return items
