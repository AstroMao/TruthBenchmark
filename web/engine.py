"""Truth Benchmark web backend — engine.

Faithful Python port of src-tauri/src/runner.rs (upstream commit 94b0082):
request payload building, SSE byte-level wire parsing, completion metrics,
cancellation reservations and the exact user-facing error strings.

The llama.cpp /slots live-telemetry watcher (watch_slots) is intentionally
not ported; metrics fall back to the server-published usage/timings and the
client-side decode estimate, exactly like the `source: client` path upstream.
"""
from __future__ import annotations

import asyncio
import json
import math
import re
import time
import uuid as uuid_module
from urllib.parse import urlsplit, urlunsplit

import httpx

# --------------------------------------------------------------------------
# Errors


class BenchError(Exception):
    """A command error. The message is shown to the user verbatim."""


def err(message: str) -> BenchError:
    return BenchError(message)


def network_error(exc: Exception) -> str:
    # The URL, request headers and arbitrary server output must not enter the log.
    if isinstance(exc, (httpx.ConnectTimeout, httpx.ReadTimeout, httpx.WriteTimeout, httpx.PoolTimeout)):
        return "서버 응답 시간이 초과되었습니다."
    if isinstance(exc, httpx.ConnectError):
        return "서버 연결 실패. 주소, 포트와 TLS 인증서를 확인하세요."
    return "응답 수신 중 연결이 끊겼습니다."


def interrupted(message: str) -> str:
    # Only the session controller may replay an interrupted attempt.
    return f"[connection] {message}"


def request_error(exc: Exception) -> str:
    retry = not isinstance(exc, (ValueError, TypeError)) and isinstance(
        exc,
        (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadTimeout, httpx.WriteTimeout,
         httpx.PoolTimeout, httpx.ReadError, httpx.WriteError, httpx.CloseError,
         httpx.ProtocolError, httpx.DecodingError, httpx.TooManyRedirects),
    )
    message = network_error(exc)
    return interrupted(message) if retry else message


def api_error(status: int, body: bytes) -> str:
    lower = body.decode("utf-8", "replace").lower()
    if 300 <= status <= 399:
        hint = "주소가 리디렉션됩니다. 최종 API 주소를 입력하세요."
    elif status in (401, 403):
        hint = "API 키와 접근 권한을 확인하세요."
    elif status == 404:
        hint = "API 주소와 모델 ID를 확인하세요."
    elif status == 413:
        hint = "입력 크기가 서버 허용 범위를 넘었습니다."
    elif status == 429:
        hint = "호출 한도 또는 할당량을 확인하세요."
    elif "stream_options" in lower or "include_usage" in lower:
        hint = '스트리밍 사용량 옵션을 확인하세요. 미지원 서버는 추가 옵션에 "stream_options":null 을 지정하세요.'
    elif "max_completion_tokens" in lower:
        hint = "추가 옵션에서 max_completion_tokens를 사용하세요."
    elif "seed" in lower:
        hint = '시드 설정을 확인하세요. 미지원 서버는 추가 옵션에 "seed":null 을 지정하세요.'
    elif "context" in lower:
        hint = "모델의 문맥 한도와 최대 생성 길이를 확인하세요."
    elif status >= 500:
        hint = "추론 서버의 실행 상태와 로그를 확인하세요."
    else:
        hint = "모델 ID와 요청 옵션을 확인하세요."
    if status == 0:
        return f"API 오류. {hint}"
    return f"HTTP {status} · {hint}"


# --------------------------------------------------------------------------
# URL handling


def endpoint(inp: str, route: str) -> str:
    inp = inp.strip()
    message = "HTTP 또는 HTTPS 서버 주소를 확인하세요."
    try:
        url = urlsplit(inp if "://" in inp else f"http://{inp}")
        port = url.port  # validates the port
    except ValueError:
        raise err(message)
    if url.scheme not in ("http", "https") or not url.hostname:
        raise err(message)
    if url.username or url.password or url.query or url.fragment:
        raise err("기본 URL에는 인증 정보와 쿼리를 넣지 마세요. API 키는 별도 입력란에 넣어 주세요.")
    path = url.path.rstrip("/")
    for suffix in ("/chat/completions", "/models"):
        if path.endswith(suffix):
            path = path[: -len(suffix)]
            break
    if not path:
        path = "/v1"
    return urlunsplit((url.scheme, url.netloc, f"{path}/{route}", "", ""))


def auth_headers(key: str) -> dict:
    key = (key or "").strip()
    return {"authorization": f"Bearer {key}"} if key else {}


# --------------------------------------------------------------------------
# Cancellation registry (port of Reservation / REQUESTS)


class Registry:
    def __init__(self) -> None:
        self.active: dict[str, asyncio.Event] = {}
        self.cancelled: dict[str, float] = {}  # id -> expiry (save protection)

    def start(self, rid: str) -> asyncio.Event:
        now = time.time()
        self.cancelled = {k: v for k, v in self.cancelled.items() if v > now}
        if rid in self.cancelled:
            raise err("cancelled")
        event = asyncio.Event()
        self.active[rid] = event
        return event

    def drop(self, rid: str) -> None:
        self.active.pop(rid, None)

    def cancel(self, rid: str) -> None:
        event = self.active.get(rid)
        if event is not None:
            event.set()
        self.cancelled[rid] = time.time() + 120.0

    def is_cancelled(self, rid: str) -> bool:
        now = time.time()
        self.cancelled = {k: v for k, v in self.cancelled.items() if v > now}
        return rid in self.cancelled


REGISTRY = Registry()


def cancel_request(rid: str) -> None:
    REGISTRY.cancel(rid)


# --------------------------------------------------------------------------
# Request payload (port of payload / validate_extra)

BANNED_EXACT = {"auth", "key", "token", "bearer", "cookie", "cookies", "credentials",
                "headers", "extraheaders"}
BANNED_SUFFIX = ("apikey", "authorization", "password", "secret", "privatekey",
                 "accesstoken", "refreshtoken", "authtoken", "bearertoken", "idtoken")


def validate_extra(value) -> None:
    if isinstance(value, list):
        for item in value:
            validate_extra(item)
    elif isinstance(value, dict):
        for key, item in value.items():
            name = re.sub(r"[^A-Za-z0-9]", "", str(key)).lower()
            if name in BANNED_EXACT or any(name.endswith(suffix) for suffix in BANNED_SUFFIX):
                raise err("추가 요청 옵션에서 인증 정보와 헤더를 제거하세요. API 키는 별도 입력란에 넣어 주세요.")
            validate_extra(item)


def build_payload(config: dict, prompt: str, seed: int):
    if not str(config.get("model", "")).strip():
        raise err("모델 ID를 지정하세요.")
    extra = config.get("extra")
    validate_extra(extra)
    if extra is None:
        body = {}
    elif isinstance(extra, dict):
        body = dict(extra)
    else:
        raise err("추가 옵션에는 JSON 객체를 입력하세요.")
    idle = body.pop("timeout_sec", None)
    if idle is None:
        idle = 300
    elif isinstance(idle, int) and not isinstance(idle, bool) and 0 < idle <= 0xFFFFFFFF:
        idle = int(idle)
    else:
        raise err("timeout_sec에는 초 단위의 양의 정수를 지정하세요.")
    messages = []
    if "system" in body:
        system = body.pop("system")
        if not isinstance(system, str):
            raise err("system에는 문자열이 필요합니다.")
        messages.append({"role": "system", "content": system})
    messages.append({"role": "user", "content": prompt})
    body["messages"] = messages
    body["model"] = str(config["model"]).strip()
    body["n"] = 1
    body["temperature"] = config.get("temperature", 1.0)
    body["top_p"] = config.get("top_p", 1.0)
    body.pop("max_tokens", None)
    if "max_completion_tokens" not in body and int(config.get("max_tokens", 0) or 0) > 0:
        body["max_tokens"] = int(config["max_tokens"])
    seed_value = body.pop("seed", None)
    if seed_value is not None and seed_value is not False:
        body["seed"] = seed
    use_stream = body.get("stream")
    use_stream = True if not isinstance(use_stream, bool) else use_stream
    body["stream"] = use_stream
    if not use_stream or body.get("stream_options") in (None, False):
        body.pop("stream_options", None)
    else:
        body.setdefault("stream_options", {"include_usage": True})
    return body, idle


# --------------------------------------------------------------------------
# Metrics (port of Metrics)


def _number(obj, names):
    for name in names:
        value = obj.get(name)
        if isinstance(value, bool):
            continue
        if isinstance(value, (int, float)) and math.isfinite(value) and value >= 0.0:
            return float(value)
    return None


def _count(obj, names):
    for name in names:
        value = obj.get(name)
        if isinstance(value, bool):
            continue
        if isinstance(value, int) and value >= 0:
            return int(value)
    return None


def _rate(n: float, ms: float):
    if ms <= 0:
        return None
    tps = n * 1000.0 / ms
    return tps if math.isfinite(tps) and tps > 0 else None


TIMING_FIELDS = (
    ("prompt_ms", ("prompt_ms", "prefill_ms")),
    ("predicted_ms", ("predicted_ms", "decode_ms", "generation_ms")),
    ("predicted_n", ("predicted_n",)),
    ("prompt_n", ("prompt_n",)),
    ("cached_tokens", ("cached_tokens", "cache_n")),
    ("reasoning_tokens", ("reasoning_tokens",)),
    ("draft_proposed", ("draft_n", "draft_tokens", "draft_proposed", "mtp_proposed", "proposed_tokens")),
    ("draft_accepted", ("draft_n_accepted", "accepted_draft_tokens", "draft_accepted",
                        "mtp_accepted", "accepted_tokens")),
    ("verify_rounds", ("verify_rounds", "verification_rounds", "mtp_rounds")),
    ("verify_ms", ("verify_ms", "verification_ms")),
    ("server_ttft_ms", ("ttft_ms", "time_to_first_token_ms")),
)


class Metrics:
    def __init__(self) -> None:
        self.tokens = None
        self.prompt_tokens = None
        self.prefill_tps = None
        self.decode_tps = None
        self.more: dict = {}

    def read(self, event: dict) -> None:
        usage = event.get("usage") or {}
        timings = event.get("timings") or {}
        if not isinstance(usage, dict):
            usage = {}
        if not isinstance(timings, dict):
            timings = {}
        self.tokens = (_count(usage, ("completion_tokens", "output_tokens"))
                       or _count(timings, ("predicted_n",)) or self.tokens)
        self.prompt_tokens = (_count(usage, ("prompt_tokens", "input_tokens"))
                              or _count(timings, ("prompt_n",)) or self.prompt_tokens)
        areas = [timings, usage, event.get("stats"), event.get("mtp"), event.get("speculative"),
                 usage.get("prompt_tokens_details"), usage.get("completion_tokens_details"), event]
        for area in areas:
            if not isinstance(area, dict):
                continue
            found = _number(area, ("prompt_per_second", "prefill_tps", "prompt_tokens_per_second"))
            if found is not None and found > 0:
                self.prefill_tps = found
            found = _number(area, ("predicted_per_second", "decode_tps", "tokens_per_second",
                                   "generation_tokens_per_second"))
            if found is not None and found > 0:
                self.decode_tps = found
            for dest, aliases in TIMING_FIELDS:
                value = _number(area, aliases)
                if value is not None:
                    self.more[dest] = value

    def finalize(self) -> None:
        def metric(name):
            value = self.more.get(name)
            return float(value) if isinstance(value, (int, float)) else None

        if self.prefill_tps is None:
            n, ms = metric("prompt_n"), metric("prompt_ms")
            if n is not None and ms is not None:
                self.prefill_tps = _rate(n, ms)
        if self.decode_tps is None:
            n = metric("predicted_n")
            if n is None and self.tokens is not None:
                n = float(self.tokens)
            ms = metric("predicted_ms")
            if n is not None and ms is not None:
                self.decode_tps = _rate(n, ms)
        proposed, accepted = metric("draft_proposed"), metric("draft_accepted")
        if proposed is not None and accepted is not None and proposed > 0 and accepted <= proposed:
            self.more["mtp_acceptance"] = accepted / proposed

    def clone(self) -> "Metrics":
        copy = Metrics()
        copy.tokens, copy.prompt_tokens = self.tokens, self.prompt_tokens
        copy.prefill_tps, copy.decode_tps = self.prefill_tps, self.decode_tps
        copy.more = dict(self.more)
        return copy


def text_field(obj: dict, field: str) -> str:
    value = obj.get(field)
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "".join(piece.get("text", "") for piece in value if isinstance(piece, dict)
                       and isinstance(piece.get("text"), str))
    return ""


def split_reasoning(text: list, reasoning: list) -> None:
    """text/reasoning are one-element lists so we can mutate in place (port of &mut)."""
    raw = text[0].lstrip()
    split = None
    if raw.startswith("<think>"):
        opened = raw[len("<think>"):]
        split = opened.split("</think>", 1) if "</think>" in opened else [opened, ""]
    elif "<think>" not in raw and (not reasoning[0] or raw.startswith("</think>")):
        split = raw.split("</think>", 1) if "</think>" in raw else None
    if split:
        hidden, answer = split[0], split[1]
        if hidden and reasoning[0].strip() != hidden.strip():
            if reasoning[0]:
                reasoning[0] += "\n"
            reasoning[0] += hidden
        text[0] = answer.lstrip("\r\n")


# --------------------------------------------------------------------------
# Completion assembly (port of Completion)


class Completion:
    def __init__(self) -> None:
        self.text = ""
        self.reasoning = ""
        self.pending: dict = {"text": "", "reasoning": ""}
        self.last_sent = None
        self.first_ms = None
        self.last_ms = None
        self.finish = ""
        self.metrics = Metrics()
        self.metrics_changed = False
        self.progress_total = None
        self.done = False

    def decode_rate(self):
        if self.metrics.decode_tps is not None:
            return self.metrics.decode_tps, "server"
        if (self.first_ms is not None and self.last_ms is not None
                and self.metrics.tokens is not None):
            estimate = _rate(max(0, self.metrics.tokens - 1), self.last_ms - self.first_ms)
            return estimate, ("client" if estimate is not None else "unavailable")
        return None, "unavailable"

    def has_pending(self) -> bool:
        return (self.metrics_changed or "live" in self.pending
                or self.pending["text"] or self.pending["reasoning"])

    def flush(self, send, ms: float) -> None:
        if not self.has_pending():
            return
        self.metrics_changed = False
        metrics = self.metrics.clone()
        metrics.finalize()
        decode, source = self.decode_rate()
        pending = self.pending
        pending = dict(pending)
        pending.update({
            "ms": self.last_ms if self.last_ms is not None else ms,
            "first_ms": self.first_ms,
            "tokens": metrics.tokens,
            "prompt_tokens": metrics.prompt_tokens,
            "prefill_tps": metrics.prefill_tps,
            "decode_tps": decode,
            "source": source,
            "more": metrics.more,
        })
        self.pending = {"text": "", "reasoning": ""}
        self.last_sent = ms
        payload = {k: v for k, v in pending.items() if v is not None}
        if not payload.get("more"):
            payload.pop("more", None)
        send(payload)

    def event(self, event: dict, ms: float, streaming: bool) -> None:
        error = event.get("error")
        if error is not None:
            raise err(api_error(0, str(error).encode()))
        progress = event.get("prompt_progress")
        if isinstance(progress, dict) and isinstance(progress.get("total"), int):
            total = progress["total"]
            processed = progress.get("processed")
            cache = progress.get("cache")
            prefill = None
            if isinstance(processed, int) and processed <= total and isinstance(cache, int):
                prefill = _rate(processed - cache, progress.get("time_ms") or 0)
            self.progress_total = total
            self.pending["live"] = {"prompt_tokens": total, "prefill_tps": prefill,
                                    "source": "prompt_progress"}
        for key in ("usage", "timings", "stats", "mtp", "speculative"):
            if isinstance(event.get(key), dict):
                self.metrics.read(event)
                self.metrics_changed = True
                break
        choices = event.get("choices")
        choice = choices[0] if isinstance(choices, list) and choices else None
        if not isinstance(choice, dict):
            return
        reason = choice.get("finish_reason")
        if isinstance(reason, str) and reason:
            if reason == "content_filter":
                raise err("서버의 콘텐츠 필터가 출력을 중단했습니다.")
            if reason in ("tool_calls", "function_call"):
                raise err("벤치마크 답변 대신 도구 호출을 반환했습니다.")
            if reason == "error":
                raise err("추론 서버가 오류로 생성을 중단했습니다.")
            self.finish = reason
            self.metrics.read(event)
        msg = choice.get("delta")
        if not isinstance(msg, dict):
            msg = choice.get("message")
        if not isinstance(msg, dict):
            msg = choice
        text = text_field(msg, "content")
        if not text:
            text = text_field(choice, "text")
        reasoning = text_field(msg, "reasoning_content")
        if not reasoning:
            reasoning = text_field(msg, "reasoning")
        if not text and not reasoning:
            return
        if streaming:
            if self.first_ms is None:
                self.first_ms = ms
            self.last_ms = ms
        self.text += text
        self.pending["text"] += text
        self.reasoning += reasoning
        self.pending["reasoning"] += reasoning

    def output(self, elapsed_ms: float) -> dict:
        if not self.done and not self.finish:
            raise err(interrupted("생성 도중 스트림이 종료됐습니다. 미완료 응답은 채점하지 않습니다."))
        text_box = [self.text]
        reasoning_box = [self.reasoning]
        split_reasoning(text_box, reasoning_box)
        self.text = text_box[0]
        self.reasoning = reasoning_box[0]
        if not self.text.strip() and self.finish not in ("length", "max_tokens"):
            raise err("서버 응답에서 답변을 찾지 못했습니다.")
        self.metrics.finalize()
        decode, source = self.decode_rate()
        return {
            "text": self.text,
            "reasoning": self.reasoning,
            "finish": self.finish or "done",
            "tokens": self.metrics.tokens,
            "prompt_tokens": self.metrics.prompt_tokens,
            "elapsed_ms": elapsed_ms,
            "first_ms": self.first_ms,
            "prefill_tps": self.metrics.prefill_tps,
            "decode_tps": decode,
            "source": source,
            "more": self.metrics.more,
        }


# --------------------------------------------------------------------------
# SSE wire parser (port of Wire)


class Wire:
    def __init__(self) -> None:
        self.line = bytearray()
        self.data = bytearray()
        self.after_cr = False
        self.json = False
        self.started = False

    def dispatch(self, out: Completion, ms: float) -> None:
        if not self.data:
            return
        if bytes(self.data).strip() == b"[DONE]":
            out.done = True
        else:
            try:
                obj = json.loads(bytes(self.data).decode("utf-8"))
            except (json.JSONDecodeError, UnicodeDecodeError):
                # A truncated trailer after finish_reason is not fatal; anything
                # else before completion is a retryable interruption.
                if out.finish:
                    self.data.clear()
                    out.done = True
                    return
                raise err(interrupted("응답이 끝나기 전에 연결이 끊겼습니다."))
            if not isinstance(obj, dict):
                raise err("서버의 응답 형식이 올바른 JSON이 아닙니다.")
            out.event(obj, ms, not self.json)
        self.data.clear()

    def newline(self, out: Completion, ms: float) -> None:
        line = self.line
        if line.startswith(b"\xef\xbb\xbf"):
            line = line[3:]
        if not line:
            self.dispatch(out, ms)
        elif line.startswith(b"data:"):
            if self.data:
                self.data.append(ord("\n"))
            rest = line[5:]
            if rest.startswith(b" "):
                rest = rest[1:]
            self.data.extend(rest)
        self.line.clear()

    def push(self, chunk: bytes, out: Completion, ms: float) -> None:
        if not self.started:
            first = next((b for b in chunk if b not in (0x20, 0x09, 0x0A, 0x0C, 0x0D)), None)
            if first is None:
                return
            if first == ord("<"):
                raise err("API 응답 대신 웹 페이지를 받았습니다. 서버 주소를 확인하세요.")
            self.json = first == ord("{")
            self.started = True
        if self.json:
            self.data.extend(chunk)
            return
        for b in chunk:
            if self.after_cr and b == 0x0A:
                self.after_cr = False
                continue
            self.after_cr = b == 0x0D
            if self.after_cr or b == 0x0A:
                self.newline(out, ms)
                if out.done:
                    break
            else:
                self.line.append(b)

    def finish(self, out: Completion, ms: float) -> None:
        if self.line:
            self.newline(out, ms)
        self.dispatch(out, ms)
        if self.json:
            out.done = True


# --------------------------------------------------------------------------
# Commands


async def models(url: str, key: str) -> list:
    target = endpoint(url, "models")
    try:
        async with httpx.AsyncClient(follow_redirects=False, timeout=30.0) as client:
            resp = await client.get(target, headers=auth_headers(key))
    except httpx.HTTPError as exc:
        raise err(network_error(exc))
    if not resp.is_success:
        raise err(api_error(resp.status_code, resp.content[:8192]))
    try:
        data = resp.json()
    except ValueError:
        raise err("모델 목록이 JSON이 아닙니다. API 주소를 확인하세요.")
    items = data.get("data")
    if items is None:
        items = data.get("models")
    if items is None:
        items = data
    if not isinstance(items, list):
        raise err("서버가 모델 목록을 제공하지 않습니다.")
    ids = []
    for item in items:
        if isinstance(item, dict):
            value = item.get("id") or item.get("model") or item.get("name")
        else:
            value = item
        if isinstance(value, str) and value.strip():
            ids.append(value)
    return sorted(set(ids))


async def generate(config: dict, prompt: str, seed: int, send) -> dict:
    rid = str(config.get("id") or "")
    cancel_event = REGISTRY.start(rid)
    try:
        return await _run(config, prompt, seed, send, cancel_event)
    finally:
        REGISTRY.drop(rid)


async def _run(config: dict, prompt: str, seed: int, send, cancel_event: asyncio.Event) -> dict:
    body, idle = build_payload(config, prompt, seed)
    target = endpoint(config.get("url", ""), "chat/completions")
    headers = {"content-type": "application/json", **auth_headers(config.get("key", ""))}
    retry_key = config.get("retry_key")
    if retry_key:
        try:
            parsed = uuid_module.UUID(str(retry_key))
            if parsed.version != 4:
                raise ValueError
            headers["idempotency-key"] = str(parsed)
        except (ValueError, AttributeError):
            raise err("잘못된 재연결 ID입니다.")
    stalled = "추론 서버의 응답 대기 시간을 초과했습니다. timeout_sec 설정을 확인하세요."
    start = time.monotonic()

    def ms() -> float:
        return (time.monotonic() - start) * 1000.0

    def cancelled() -> None:
        if cancel_event.is_set():
            raise err("cancelled")

    cancelled()
    client = httpx.AsyncClient(follow_redirects=False, timeout=httpx.Timeout(idle, connect=30.0))
    out = Completion()
    wire = Wire()
    try:
        request = client.build_request("POST", target, json=body, headers=headers)
        try:
            resp = await client.send(request, stream=True)
        except httpx.TimeoutException:
            raise err(interrupted(stalled))
        except httpx.HTTPError as exc:
            raise err(request_error(exc))
        if not resp.is_success:
            first = b""
            try:
                async for piece in resp.aiter_raw():
                    first = piece[:8192]
                    break
            except httpx.HTTPError:
                pass
            await resp.aclose()
            raise err(api_error(resp.status_code, first))
        stream = resp.aiter_raw()
        iterator = stream.__aiter__()
        while not out.done:
            cancelled()
            try:
                chunk = await asyncio.wait_for(iterator.__anext__(), idle)
            except asyncio.TimeoutError:
                if out.finish:
                    break
                raise err(interrupted(stalled))
            except httpx.HTTPError as exc:
                if out.finish:
                    break
                raise err(request_error(exc))
            except StopAsyncIteration:
                wire.finish(out, ms())
                break
            at = ms()
            wire.push(chunk, out, at)
            if out.last_sent is None or at - out.last_sent >= 33.0:
                out.flush(send, at)
        cancelled()
        total = ms()
        out.flush(send, total)
        return out.output(total)
    finally:
        await client.aclose()