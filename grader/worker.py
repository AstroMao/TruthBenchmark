"""Truth Benchmark JSONL grading worker. The answer is the final assistant content."""
from __future__ import annotations

import decimal
import json
import math
import os
from pathlib import Path
import re
import sys

sys.dont_write_bytecode = True
from isolate import Isolate

ROOT = Path(__file__).resolve().parent
SANDBOX = Isolate()
GPQA = re.compile(r"(?i)answer\s*[:：]\s*\**\s*\(?\$?\\?(?:text\{)?([ABCD])\b")
FENCE = re.compile(r"\x60{3}(?:python|py)?[ \t]*\r?\n(.*?)\x60{3}", re.I | re.S)

# These strings are sent only to the WebAssembly guest. Neither the host Python
# process nor the WASI runner imports or executes a model's program natively.
PRELUDE = """import sys, os, math, re, heapq, bisect, itertools, functools, collections, string, random, copy, operator
from typing import *
from collections import *
from itertools import *
from functools import *
from heapq import *
from bisect import *
from math import *
sys.setrecursionlimit(1 << 20)
"""
FUNCTION_DRIVER = """import json, sys, contextlib
def drive():
    data = json.load(sys.stdin)
    env = {'__name__': '__main__'}
    with contextlib.redirect_stdout(sys.stderr):
        exec(compile(data['code'], 'solution.py', 'exec'), env)
        fn = getattr(env['Solution'](), data['method'])
        out = []
        for test in data['inputs']:
            args = [json.loads(line) for line in test.split('\\n') if line.strip()]
            out.append(json.dumps(fn(*args), allow_nan=False, separators=(',', ':')))
    sys.stdout.write('[' + ','.join(out) + ']')
drive()
"""


def verdict(correct, note=None):
    return {"correct": bool(correct), "note": note or ("correct" if correct else "wrong-answer")}


def grade_math(answer, expected):
    position = answer.rfind("\\boxed{")
    if position < 0:
        return verdict(False, "no-answer")
    start = position + len("\\boxed{")
    depth = 1
    for end in range(start, len(answer)):
        if answer[end] == "{":
            depth += 1
        elif answer[end] == "}":
            depth -= 1
            if depth == 0:
                break
    else:
        return verdict(False, "invalid-answer")
    value = re.sub(r"\\text\{[^}]*\}|\\[,!; ]|\$|\^\\circ|\^\{\\circ\}|,", "", answer[start:end]).strip()
    try:
        number = decimal.Decimal(value)
    except decimal.InvalidOperation:
        return verdict(False, "invalid-answer")
    return verdict(number.is_finite() and number == int(expected))


def grade_ifeval(item, answer):
    # Fail closed before importing upstream code, which otherwise attempts a
    # network download when the tokenizer data is missing.
    data = ROOT / "nltk_data"
    os.environ["NLTK_DATA"] = str(data)
    os.environ["LOCAL_RANK"] = "-1"
    import nltk
    from langdetect import DetectorFactory
    nltk.data.path[:] = [str(data)]
    nltk.data.find("tokenizers/punkt_tab/english/")
    DetectorFactory.seed = 0
    from lm_eval.tasks.ifeval.utils import InputExample, test_instruction_following_strict
    ids = item["instruction_id_list"]
    if not ids or len(ids) != len(item["kwargs"]):
        raise ValueError("Invalid IFEval rule list")
    answer = answer.strip()
    missed = []
    for key, params in zip(ids, item["kwargs"]):
        kwargs = {k: v for k, v in (params or {}).items() if v is not None}
        letter = kwargs.get("letter", "")
        if key == "keywords:letter_frequency" and len(letter) == 1 and not letter.isalpha():
            # Upstream 0.4.11 silently substitutes a random ASCII letter for
            # punctuation, including the two explicit symbols in this suite.
            count = answer.count(letter)
            relation = kwargs["let_relation"]
            target = kwargs["let_frequency"]
            if relation not in ("at least", "less than"):
                raise ValueError("Invalid IFEval count relation")
            ok = bool(answer) and (count >= target if relation == "at least" else count < target)
        else:
            example = InputExample(key=int(item["source_id"]), instruction_id_list=[key],
                                   prompt=item["prompt"], kwargs=[kwargs])
            ok = test_instruction_following_strict(example, answer).follow_all_instructions
        if not ok:
            missed.append(key)
    return verdict(not missed, "failed: " + ", ".join(missed) if missed else "correct")


def same_text(actual, expected):
    got = [line.strip() for line in actual.strip().splitlines()]
    want = [line.strip() for line in expected.strip().splitlines()]
    if got == want:
        return True
    if len(got) != len(want):
        return False
    for a, b in zip(got, want):
        vals, refs = a.split(), b.split()
        if len(vals) != len(refs):
            return False
        for x, y in zip(vals, refs):
            if x != y:
                try:
                    if not math.isclose(float(x), float(y), rel_tol=1e-6, abs_tol=1e-6):
                        return False
                except (ValueError, OverflowError):
                    return False
    return True


def same_value(actual, expected):
    if actual == expected:
        return True
    try:
        value = float(expected)
        return abs(float(actual) - value) <= 1e-6 * max(1.0, abs(value))
    except (ValueError, TypeError, OverflowError):
        return False


def grade_code(item, answer):
    tests = item["_tests"]
    if not tests or len(tests) != item["n_tests"]:
        raise ValueError("Incomplete LiveCodeBench tests")
    blocks = FENCE.findall(answer)
    if not blocks:
        return verdict(False, "no-answer")
    code = PRELUDE + blocks[-1]
    if "\x00" in code:
        return verdict(False, "invalid-code")
    if item["grader"] == "lcb-functional":
        # The expected values stay in this process.
        payload = json.dumps({"code": code, "method": item["func_name"],
                              "inputs": [test["input"] for test in tests]})
        result = SANDBOX.run(FUNCTION_DRIVER, payload, 6 + 2 * len(tests))
        if result.get("note"):
            return verdict(False, result["note"])
        try:
            values = json.loads(result["stdout"])
        except (ValueError, RecursionError):
            return verdict(False, "invalid-output")
        if not isinstance(values, list) or len(values) != len(tests):
            return verdict(False, "invalid-output")
        for i, (actual, test) in enumerate(zip(values, tests), 1):
            if not same_value(actual, json.loads(test["output"])):
                return verdict(False, f"wrong-answer ({i}/{len(tests)})")
    else:
        for i, test in enumerate(tests, 1):
            result = SANDBOX.run(code, test["input"], 10)
            if result.get("note"):
                return verdict(False, result["note"])
            if not same_text(result["stdout"], test["output"]):
                return verdict(False, f"wrong-answer ({i}/{len(tests)})")
    return verdict(True, f"passed ({len(tests)}/{len(tests)})")


def grade(item, answer):
    if not isinstance(answer, str):
        raise TypeError("answer must be final content text")
    grader = item["grader"]
    if grader == "boxed-integer":
        return grade_math(answer, item["answer"])
    if grader == "gpqa-letter":
        matches = GPQA.findall(answer)
        if not matches:
            return verdict(False, "no-answer")
        return verdict(matches[-1].upper() == item["answer"])
    if grader == "ifeval-strict+loose":
        return grade_ifeval(item, answer)
    if grader in ("lcb-functional", "lcb-stdin"):
        return grade_code(item, answer)
    raise ValueError("Unsupported grading method")


def main():
    for line in sys.stdin.buffer:
        try:
            req = json.loads(line)
            result = grade(req["item"], req["answer"])
        except Exception as exc:
            result = {"correct": False, "note": "grader-error",
                      "error": f"{type(exc).__name__}: {str(exc)[:500]}"}
        sys.stdout.buffer.write(json.dumps(result, ensure_ascii=True).encode("ascii") + b"\n")
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
