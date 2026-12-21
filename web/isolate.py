"""Linux parent side. Only input, guest source, and a fixed execution mode cross this boundary.

Port of the Windows Job Object sandbox from grader/isolate.py. The child
wasi_runner gets an address-space rlimit (the Linux analogue of the Windows
PROCESS_MEMORY limit; the guest's own memory is capped separately inside
wasmtime), dies with the parent, and is killed on any wall-clock deadline.
The Windows ACTIVE_PROCESS limit has no cheap equivalent and wasi_runner
never forks, so it is not enforced here.
"""
from __future__ import annotations

import atexit
import json
import resource
import subprocess
import sys
import threading
from pathlib import Path

# The Windows job capped *committed* memory at 2 GiB. Linux RLIMIT_AS caps
# virtual address space instead, and wasmtime reserves ~4.4 GiB of it for the
# wasm32 memory + guard regions, so the cap must sit above the reservation.
# The guest's real memory ceiling is the 512 MiB store limit in wasi_runner;
# this rlimit only blocks runaway native allocation in the host process.
MEMORY_LIMIT = 8 * 1024**3


def restrict_process():
    """preexec_fn: cap the child's address space and suppress core dumps."""
    def apply():
        resource.setrlimit(resource.RLIMIT_AS, (MEMORY_LIMIT, MEMORY_LIMIT))
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    return apply


class Isolate:
    proc = None

    def __init__(self):
        atexit.register(self.stop)

    def stop(self):
        if self.proc:
            if self.proc.poll() is None:
                self.proc.kill()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pass
            for pipe in (self.proc.stdin, self.proc.stdout):
                try:
                    pipe.close()
                except OSError:
                    pass
            self.proc = None

    def exchange(self, request, timeout):
        proc = self.proc
        expired = threading.Event()

        def terminate():
            expired.set()
            if proc.poll() is None:
                proc.kill()

        # Wall clock also covers blocking WASI syscalls. The runtime cannot
        # suppress the deadline by catching exceptions in the guest.
        timer = threading.Timer(timeout, terminate)
        timer.start()
        try:
            data = json.dumps(request, ensure_ascii=False).encode("utf8") + b"\n"
            proc.stdin.write(data)
            proc.stdin.flush()
            line = proc.stdout.readline(32 * 1024**2)
        except OSError:
            if not expired.is_set():
                self.stop()
                raise
            line = b""
        finally:
            timer.cancel()
            timer.join()
        if expired.is_set():
            self.stop()
            return {"note": "timeout"}
        if not line.endswith(b"\n"):
            self.stop()
            raise RuntimeError("WASI runner stopped or returned an invalid record")
        result = json.loads(line)
        if result.get("error"):
            self.stop()
            raise RuntimeError(result["error"])
        return result

    def run(self, source, stdin, timeout):
        if self.proc is None:
            folder = Path(__file__).resolve().parent
            # The guest process gets no environment at all: only the fixed
            # runtime files in the grader directory are reachable.
            self.proc = subprocess.Popen(
                [sys.executable, "-I", "-B", "-u", str(folder / "wasi_runner.py")],
                cwd=folder, env={}, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, preexec_fn=restrict_process(),
                start_new_session=True,
            )
            try:
                result = self.exchange({"init": True}, 90)
                if result.get("ready") is not True:
                    raise RuntimeError("WASI initialization timed out")
            except BaseException:
                self.stop()
                raise
        return self.exchange({"source": source, "stdin": stdin}, timeout)