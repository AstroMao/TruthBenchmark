"""Windows parent side. Only input, guest source, and a fixed execution mode cross this boundary."""
from __future__ import annotations

import atexit
import ctypes as ct
from ctypes import wintypes as wt
import json
import os
from pathlib import Path
import subprocess
import sys
import threading


class BasicLimit(ct.Structure):
    _fields_ = [
        ("ProcessTime", ct.c_int64), ("JobTime", ct.c_int64), ("Flags", wt.DWORD),
        ("MinimumWorkingSet", ct.c_size_t), ("MaximumWorkingSet", ct.c_size_t),
        ("ActiveProcessLimit", wt.DWORD), ("Affinity", ct.c_size_t),
        ("PriorityClass", wt.DWORD), ("SchedulingClass", wt.DWORD)
    ]


class ExtendedLimit(ct.Structure):
    _fields_ = [
        ("Basic", BasicLimit), ("IoCounters", ct.c_uint64 * 6),
        ("ProcessMemoryLimit", ct.c_size_t), ("JobMemoryLimit", ct.c_size_t),
        ("PeakProcessMemoryUsed", ct.c_size_t), ("PeakJobMemoryUsed", ct.c_size_t)
    ]


def restrict_process(proc):
    """Kill the isolated runner on parent exit, including cancellation by the desktop app."""
    k32 = ct.WinDLL("kernel32", use_last_error=True)
    create = k32.CreateJobObjectW
    create.argtypes = [wt.LPVOID, wt.LPCWSTR]
    create.restype = wt.HANDLE
    set_info = k32.SetInformationJobObject
    set_info.argtypes = [wt.HANDLE, ct.c_int, wt.LPVOID, wt.DWORD]
    assign = k32.AssignProcessToJobObject
    assign.argtypes = [wt.HANDLE, wt.HANDLE]
    close = k32.CloseHandle
    close.argtypes = [wt.HANDLE]
    job = create(None, None)
    if not job:
        raise ct.WinError(ct.get_last_error())
    limits = ExtendedLimit()
    # KILL_ON_JOB_CLOSE | PROCESS_MEMORY | ACTIVE_PROCESS
    limits.Basic.Flags = 0x2000 | 0x100 | 0x8
    limits.Basic.ActiveProcessLimit = 1
    limits.ProcessMemoryLimit = 2 * 1024**3
    if not set_info(job, 9, ct.byref(limits), ct.sizeof(limits)) or not assign(job, int(proc._handle)):
        error = ct.get_last_error()
        close(job)
        raise ct.WinError(error)
    return lambda: close(job)


class Isolate:
    proc = None
    release = None

    def __init__(self):
        atexit.register(self.stop)

    def stop(self):
        if self.proc:
            if self.proc.poll() is None:
                self.proc.kill()
            self.proc.wait()
            self.proc.stdin.close()
            self.proc.stdout.close()
            self.proc = None
        if self.release:
            self.release()
            self.release = None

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
            child_env = {k: os.environ[k] for k in ("SystemRoot", "TEMP", "TMP") if k in os.environ}
            self.proc = subprocess.Popen(
                [sys.executable, "-I", "-B", "-u", str(folder / "wasi_runner.py")],
                cwd=folder, env=child_env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW,
            )
            try:
                self.release = restrict_process(self.proc)
                result = self.exchange({"init": True}, 90)
                if result.get("ready") is not True:
                    raise RuntimeError("WASI initialization timed out")
            except BaseException:
                self.stop()
                raise
        return self.exchange({"source": source, "stdin": stdin}, timeout)
