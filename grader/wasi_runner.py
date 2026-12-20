"""Private subprocess. Every untrusted invocation starts in a new WASI store."""
from __future__ import annotations

import errno
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

import wasmtime as wasm

ROOT = Path(__file__).resolve().parent / "wasi"
OUTPUT_LIMIT = 8 * 1024**2
MEMORY_LIMIT = 512 * 1024**2


class Sink:
    def __init__(self):
        self.remaining = OUTPUT_LIMIT
        self.data = bytearray()
        self.exceeded = False

    def write(self, chunk, capture=True):
        if len(chunk) > self.remaining:
            self.exceeded = True
            return -errno.EFBIG
        self.remaining -= len(chunk)
        if capture:
            self.data.extend(chunk)
        return len(chunk)


class Runner:
    def __init__(self):
        self.engine = wasm.Engine()
        self.module = wasm.Module.from_file(self.engine, str(ROOT / "python.wasm"))
        self.linker = wasm.Linker(self.engine)
        self.linker.define_wasi()

    def run(self, source, stdin):
        # No ambient file handles, host arguments, inherited environment or sockets.
        sink = Sink()
        status = ""
        with TemporaryDirectory(prefix="truth-wasi-") as directory, wasm.Store(self.engine) as store:
            store.set_limits(memory_size=MEMORY_LIMIT, instances=1, memories=1)
            wasi = wasm.WasiConfig()
            wasi.argv = ["/bin/python3", "-X", "utf8", "-B", "-S", "-P", "-c", source]
            wasi.env = [("PYTHONHOME", "/"), ("PYTHONPATH", "/lib/python313.zip"),
                        ("PYTHONHASHSEED", "0")]
            wasi.preopen_dir(str(ROOT / "lib"), "/lib", fs_mutable=False)
            input_file = Path(directory) / "input"
            input_file.write_bytes(stdin.encode("utf-8"))
            wasi.stdin_file = input_file
            wasi.stdout_custom = sink.write
            wasi.stderr_custom = lambda chunk: sink.write(chunk, capture=False)
            store.set_wasi(wasi)
            instance = self.linker.instantiate(store, self.module)
            try:
                instance.exports(store)["_start"](store)
            except wasm.ExitTrap as exc:
                if exc.code:
                    status = "runtime-error"
            except wasm.Trap:
                status = "runtime-trap"
        if sink.exceeded:
            return {"note": "output-limit"}
        if status:
            return {"note": status}
        try:
            return {"stdout": sink.data.decode("utf8")}
        except UnicodeDecodeError:
            return {"note": "invalid-output"}


def main():
    runner = None
    for line in sys.stdin.buffer:
        try:
            request = json.loads(line)
            if request.get("init"):
                runner = Runner()
                check = runner.run(
                    "import sys,json,math,typing,random,collections,copy,heapq,bisect\n"
                    "print(sys.stdin.read()[::-1])", "isolation")
                if check.get("stdout") != "noitalosi\n":
                    raise RuntimeError(f"WASI self-test failed ({check.get('note', 'stdout')})")
                result = {"ready": True}
            else:
                result = runner.run(request["source"], request["stdin"])
        except Exception as exc:
            result = {"error": f"{type(exc).__name__}: {str(exc)[:500]}"}
        sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf8") + b"\n")
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
