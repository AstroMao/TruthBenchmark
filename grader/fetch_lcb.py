"""Reconstruct the Truth 200 coding section locally from a pinned LiveCodeBench release.

No dataset loader, executable serialization, remote script or third-party package
is needed. Only selected IDs and integrity hashes are distributed with the app.
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
from pathlib import Path
import tempfile
from typing import BinaryIO, Callable
import urllib.request
import zlib

DATASET = "livecodebench/code_generation_lite"
REVISION = "0fe84c3912ea0c4d4a78037083943e8f0c4dd505"
FILENAME = "test6.jsonl"
URL = f"https://huggingface.co/datasets/{DATASET}/resolve/{REVISION}/{FILENAME}"
FILE_BYTES = 134_303_240
FILE_SHA256 = "bb4c364f71921c4495a6ad15abe1a927350b720009f4933e2e71f8af0f6fd1f5"
ITEMS_SHA256 = "73b27847b4cf9d99af2d2603eeac9cb39c6470aa33654ee1201d52d093f13498"
# Largest serialized string in the 50 selected records is 9,262,301 bytes.
MAX_RECORD = 10 * 1024 * 1024
HEADER = (
    "You are an expert Python programmer. You will be given a question (problem specification) "
    "and will generate a correct Python program that matches the specification and passes all tests."
    "\n\n### Question:\n"
)
STDIN = (
    "\n\n### Format: Read the inputs from stdin solve the problem and write the answer to stdout "
    "(do not directly test on the sample inputs). Enclose your code within delimiters as follows. "
    "Ensure that when the python program runs, it reads the inputs, runs the algorithm and writes "
    "output to STDOUT.\n\x60\x60\x60python\n# YOUR CODE HERE\n\x60\x60\x60"
)
CALL = (
    "\n\n### Format: You will use the following starter code to write the solution to the problem "
    "and enclose your code within delimiters.\n\x60\x60\x60python\n{starter}\n\x60\x60\x60"
)
FOOTER = "\n\n### Answer: (use the provided format with backticks)\n\n"
Progress = Callable[[str], None]


def digest(value: object) -> str:
    data = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(data.encode("utf-8")).hexdigest()


def check_index(index: dict) -> None:
    expected = {
        "dataset": DATASET, "revision": REVISION, "filename": FILENAME, "sha256": FILE_SHA256,
    }
    if (not isinstance(index, dict) or set(index) != set(expected) | {"items"}
            or any(index[k] != v for k, v in expected.items())
            or digest(index["items"]) != ITEMS_SHA256):
        raise ValueError("Wrong LiveCodeBench index or modified question selection")


def _private_tests(encoded: str) -> list[dict]:
    # The pinned release contains exactly one UTF-8 string, optionally framed.
    # Accept only these two literal byte layouts and no object graph or opcodes.
    inflater = zlib.decompressobj()
    raw = inflater.decompress(base64.b64decode(encoded, validate=True), MAX_RECORD + 1)
    if not inflater.eof or inflater.unused_data or inflater.unconsumed_tail or len(raw) > MAX_RECORD:
        raise ValueError("Invalid or oversized compressed test data")
    if not raw.startswith(b"\x80\x04") or not raw.endswith(b"\x94."):
        raise ValueError("Unexpected test data envelope")
    offset = 2
    if raw[offset:offset + 1] == b"\x95":
        if int.from_bytes(raw[3:11], "little") != len(raw) - 11:
            raise ValueError("Wrong test data frame size")
        offset = 11
    if raw[offset:offset + 1] != b"X":
        raise ValueError("Expected exactly one literal UTF-8 test string")
    length = int.from_bytes(raw[offset + 1:offset + 5], "little")
    start = offset + 5
    if not length or start + length != len(raw) - 2:
        raise ValueError("Wrong test data string size")
    return json.loads(raw[start:-2].decode("utf-8"))


def _restore(q: dict, position: int) -> dict:
    starter = q["starter_code"]
    function = json.loads(q["metadata"]).get("func_name")
    kind = "functional" if starter else "stdin"
    if bool(function) != bool(starter):
        raise ValueError("Inconsistent starter code and function name")
    public = json.loads(q["public_test_cases"])
    private = _private_tests(q["private_test_cases"])
    if not isinstance(public, list) or not isinstance(private, list):
        raise ValueError("Expected lists of LiveCodeBench test cases")
    tests = public + private
    if not tests or not all(isinstance(t, dict) and t.get("testtype") == kind
                            and isinstance(t.get("input"), str) and isinstance(t.get("output"), str)
                            for t in tests):
        raise ValueError("Unexpected LiveCodeBench test type")
    prompt = HEADER + q["question_content"] + (CALL.format(starter=starter) if starter else STDIN) + FOOTER
    return {
        "id": "code-lcb-" + q["question_id"],
        "category": "code",
        "source": f"{DATASET} ({FILENAME})",
        "source_id": q["question_id"],
        "difficulty": q["difficulty"],
        "platform": q["platform"],
        "prompt": prompt,
        "grader": "lcb-" + kind,
        "func_name": function,
        "n_tests": len(tests),
        "_tests": tests,
        "seeds": [1000 * repeat + position for repeat in range(1, 4)],
    }


def _copy_source(src: BinaryIO, dest: BinaryIO, progress: Progress | None) -> None:
    sha = hashlib.sha256()
    count = 0
    last = -1
    while True:
        buf = src.read(1024 * 1024)
        if not buf:
            break
        count += len(buf)
        if count > FILE_BYTES:
            raise ValueError("LiveCodeBench test6.jsonl exceeds the pinned size")
        sha.update(buf)
        dest.write(buf)
        pct = count * 100 // FILE_BYTES
        if progress and pct // 5 != last:
            last = pct // 5
            progress(f"LiveCodeBench · {count:,} / {FILE_BYTES:,} bytes")
    if count != FILE_BYTES or sha.hexdigest() != FILE_SHA256:
        raise ValueError("LiveCodeBench test6.jsonl size or SHA-256 mismatch")
    dest.seek(0)


def fetch_lcb(index: dict, source: bytes | Path | str | None = None,
              progress: Progress | None = None) -> list[dict]:
    """Return exactly the existing 50 coding items in pack order, or raise.

    source is the raw, unmodified test6.jsonl file as bytes or a local path.
    If omitted, read the official pinned Hugging Face revision over HTTPS.
    The callback receives status strings only. Call from a background worker.
    """
    check_index(index)
    by_id = {q["source_id"]: (i, q["sha256"]) for i, q in enumerate(index["items"], 50)}
    result = {}
    # Hash a private snapshot before parsing. A replaced local input file cannot
    # change the bytes being processed between verification and extraction.
    with tempfile.TemporaryFile(mode="w+b") as verified:
        if source is None:
            request = urllib.request.Request(URL, headers={"User-Agent": "TruthBenchmark/1"})
            stream = urllib.request.urlopen(request, timeout=120)
        else:
            stream = io.BytesIO(source) if isinstance(source, bytes) else Path(source).open("rb")
        with stream:
            _copy_source(stream, verified, progress)
        if progress:
            progress("LiveCodeBench · SHA-256 OK")
        for line in verified:
            if not line.strip():
                continue
            raw = json.loads(line)
            qid = raw["question_id"]
            if qid not in by_id:
                continue
            if qid in result:
                raise ValueError("Duplicate LiveCodeBench question ID")
            position, checksum = by_id[qid]
            item = _restore(raw, position)
            if digest(item) != checksum:
                raise ValueError(f"LiveCodeBench item mismatch at position {position + 1}")
            result[qid] = item
            if progress and len(result) % 5 == 0:
                progress(f"LiveCodeBench · {len(result)}/50")
    if result.keys() != by_id.keys() or sum(q["n_tests"] for q in result.values()) != 1971:
        raise ValueError("Incomplete LiveCodeBench section")
    return [result[qid] for qid in by_id]
