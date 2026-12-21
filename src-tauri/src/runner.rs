//! OpenAI chat transport. One invocation makes exactly one completion request.
//! Keep server time, observed wall time and streamed chunks distinct.

use reqwest::{redirect::Policy, Client, Response, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex, OnceLock},
    time::{Duration, Instant},
};
use tauri::ipc::Channel;
use tokio::{sync::oneshot, time::timeout};

#[derive(Deserialize)]
pub struct Config {
    pub id: String,
    // One logical attempt keeps its key while each transport gets its own
    // cancellation ID. Only sent when the user has enabled reconnection.
    #[serde(default)]
    pub retry_key: Option<String>,
    pub url: String,
    #[serde(default)]
    pub key: String,
    pub model: String,
    pub max_tokens: u32,
    pub temperature: f64,
    pub top_p: f64,
    #[serde(default)]
    pub extra: Value,
}

#[derive(Serialize, Default)]
pub struct Delta {
    pub text: String,
    pub reasoning: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    live: Option<Live>,
    pub ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<u64>,
    pub first_ms: Option<f64>,
    pub prompt_tokens: Option<u64>,
    pub prefill_tps: Option<f64>,
    pub decode_tps: Option<f64>,
    pub source: &'static str,
    #[serde(skip_serializing_if = "Map::is_empty")]
    pub more: Map<String, Value>,
}

#[derive(Serialize)]
pub struct Output {
    pub text: String,
    pub reasoning: String,
    pub finish: String,
    pub tokens: Option<u64>,
    pub prompt_tokens: Option<u64>,
    pub elapsed_ms: f64,
    pub first_ms: Option<f64>,
    pub prefill_tps: Option<f64>,
    pub decode_tps: Option<f64>,
    pub source: &'static str,
    pub more: Map<String, Value>,
}

pub(crate) fn client() -> Result<&'static Client, String> {
    static HTTP: OnceLock<Result<Client, String>> = OnceLock::new();
    HTTP.get_or_init(|| {
        Client::builder()
            .redirect(Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| "HTTP 클라이언트를 초기화하지 못했습니다.".to_string())
    })
    .as_ref()
    .map_err(Clone::clone)
}

pub(crate) fn endpoint(input: &str, route: &str) -> Result<Url, String> {
    let input = input.trim();
    let err = "HTTP 또는 HTTPS 서버 주소를 확인하세요.";
    let mut url = if input.contains("://") {
        Url::parse(input)
    } else {
        Url::parse(&format!("http://{input}"))
    }
    .map_err(|_| err)?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(err.into());
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "기본 URL에는 인증 정보와 쿼리를 넣지 마세요. API 키는 별도 입력란에 넣어 주세요."
                .into(),
        );
    }
    let path = url.path().trim_end_matches('/');
    let base = path
        .strip_suffix("/chat/completions")
        .or_else(|| path.strip_suffix("/models"))
        .unwrap_or(path);
    // Respect reverse proxy prefixes and non-v1 compatible endpoints.
    let base = if base.is_empty() { "/v1" } else { base };
    url.set_path(&format!("{base}/{route}"));
    Ok(url)
}

pub(crate) fn auth(req: reqwest::RequestBuilder, key: &str) -> reqwest::RequestBuilder {
    if key.trim().is_empty() {
        req
    } else {
        req.bearer_auth(key.trim())
    }
}

fn network_error(err: reqwest::Error) -> String {
    // The URL, request headers and arbitrary server output must not enter the run log.
    if err.is_timeout() {
        "서버 응답 시간이 초과되었습니다."
    } else if err.is_connect() {
        "서버 연결 실패. 주소, 포트와 TLS 인증서를 확인하세요."
    } else if err.is_builder() {
        "요청 형식과 API 키를 확인하세요."
    } else {
        "응답 수신 중 연결이 끊겼습니다."
    }
    .into()
}

// Only the session controller may replay an interrupted attempt. Never retry
// rejected payloads, authorization failures, grading errors, or cancellations.
fn interrupted(message: &str) -> String {
    format!("[connection] {message}")
}

fn request_error(err: reqwest::Error) -> String {
    let retry = !err.is_builder() && !err.is_redirect()
        && (err.is_connect() || err.is_timeout() || err.is_request() || err.is_body() || err.is_decode());
    let message = network_error(err);
    if retry { interrupted(&message) } else { message }
}

fn api_error(status: u16, body: &[u8]) -> String {
    let lower = String::from_utf8_lossy(body).to_ascii_lowercase();
    let hint = match status {
        300..=399 => "주소가 리디렉션됩니다. 최종 API 주소를 입력하세요.",
        401 | 403 => "API 키와 접근 권한을 확인하세요.",
        404 => "API 주소와 모델 ID를 확인하세요.",
        413 => "입력 크기가 서버 허용 범위를 넘었습니다.",
        429 => "호출 한도 또는 할당량을 확인하세요.",
        _ if lower.contains("stream_options") || lower.contains("include_usage") =>
            "스트리밍 사용량 옵션을 확인하세요. 미지원 서버는 추가 옵션에 \"stream_options\":null 을 지정하세요.",
        _ if lower.contains("max_completion_tokens") =>
            "추가 옵션에서 max_completion_tokens를 사용하세요.",
        _ if lower.contains("seed") =>
            "시드 설정을 확인하세요. 미지원 서버는 추가 옵션에 \"seed\":null 을 지정하세요.",
        _ if lower.contains("context") => "모델의 문맥 한도와 최대 생성 길이를 확인하세요.",
        _ if status >= 500 => "추론 서버의 실행 상태와 로그를 확인하세요.",
        _ => "모델 ID와 요청 옵션을 확인하세요.",
    };
    if status == 0 {
        format!("API 오류. {hint}")
    } else {
        format!("HTTP {status} · {hint}")
    }
}

async fn checked(mut resp: Response) -> Result<Response, String> {
    let status = resp.status();
    if status.is_success() {
        return Ok(resp);
    }
    let first = timeout(Duration::from_secs(5), resp.chunk())
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
        .unwrap_or_default();
    Err(api_error(status.as_u16(), &first[..first.len().min(8192)]))
}

#[tauri::command]
pub async fn models(url: String, key: String) -> Result<Vec<String>, String> {
    let req = auth(client()?.get(endpoint(&url, "models")?), &key);
    let resp = req
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(network_error)?;
    let data: Value = checked(resp)
        .await?
        .json()
        .await
        .map_err(|_| "모델 목록이 JSON이 아닙니다. API 주소를 확인하세요.")?;
    let items = data
        .get("data")
        .or_else(|| data.get("models"))
        .unwrap_or(&data)
        .as_array()
        .ok_or("서버가 모델 목록을 제공하지 않습니다.")?;
    let mut ids: Vec<_> = items
        .iter()
        .filter_map(|x| {
            x.get("id")
                .or_else(|| x.get("model"))
                .or_else(|| x.get("name"))
                .unwrap_or(x)
                .as_str()
        })
        .filter(|x| !x.trim().is_empty())
        .map(String::from)
        .collect();
    ids.sort_unstable();
    ids.dedup();
    Ok(ids)
}

#[derive(Default)]
struct Requests {
    active: HashMap<String, Option<oneshot::Sender<()>>>,
    // A synchronous cancel command can arrive before the async generator is polled.
    // Late cancels after a completed request also land here, so expire stale IDs.
    early: HashMap<String, Instant>,
}

static REQUESTS: LazyLock<Mutex<Requests>> = LazyLock::new(|| Mutex::new(Requests::default()));

fn requests() -> std::sync::MutexGuard<'static, Requests> {
    let mut state = REQUESTS.lock().unwrap_or_else(|e| e.into_inner());
    state.early.retain(|_, at| at.elapsed() < Duration::from_secs(60));
    state
}

pub(crate) fn updating_busy() -> bool { !requests().active.is_empty() }

pub(crate) struct Reservation(String);
impl Reservation {
    fn start(id: &str) -> Result<(Self, oneshot::Receiver<()>), String> {
        let mut state = requests();
        if id.is_empty() || state.active.contains_key(id) {
            return Err("실행 ID가 비어 있거나 이미 실행 중입니다.".into());
        }
        if state.early.remove(id).is_some() {
            return Err("cancelled".into());
        }
        let (tx, rx) = oneshot::channel();
        state.active.insert(id.into(), Some(tx));
        Ok((Self(id.into()), rx))
    }

    pub(crate) fn for_save(id: &str) -> Result<Self, String> {
        // A database write runs on the blocking pool. It uses the active slot
        // itself, not a waiting future, to arbitrate cancellation vs commit.
        let (reservation, _) = Self::start(id)?;
        Ok(reservation)
    }

    pub(crate) fn claim_commit(&self) -> Result<(), String> {
        // Exactly one of cancel_request or claim_commit can take this slot.
        // No lock on other HTTP requests is held during SQLite I/O.
        let mut state = requests();
        if state.active.get_mut(&self.0).and_then(Option::take).is_none() {
            return Err("cancelled".into());
        }
        Ok(())
    }
}
impl Drop for Reservation {
    fn drop(&mut self) {
        requests().active.remove(&self.0);
    }
}

#[tauri::command]
pub fn cancel_request(id: String) {
    // Keep the reservation until the pending future actually drops.
    let mut state = requests();
    if let Some(slot) = state.active.get_mut(&id) {
        if let Some(tx) = slot.take() {
            let _ = tx.send(());
        }
    } else if !id.is_empty() {
        state.early.insert(id, Instant::now());
    }
}

// Both saved settings and requests (including older resumed runs) go through
// this check. A credential belongs only in the transient API key field.
pub(crate) fn validate_extra(value: &Value) -> Result<(), String> {
    match value {
        Value::Array(items) => items.iter().try_for_each(validate_extra),
        Value::Object(options) => {
            for (key, v) in options {
                let name: String = key
                    .chars()
                    .filter(char::is_ascii_alphanumeric)
                    .map(|c| c.to_ascii_lowercase())
                    .collect();
                if matches!(
                    name.as_str(),
                    "auth" | "key" | "token" | "bearer" | "cookie" | "cookies"
                        | "credentials" | "headers" | "extraheaders"
                ) || [
                    "apikey", "authorization", "password", "secret", "privatekey",
                    "accesstoken", "refreshtoken", "authtoken", "bearertoken", "idtoken",
                ]
                .iter()
                .any(|suffix| name.ends_with(*suffix))
                {
                    return Err("추가 요청 옵션에서 인증 정보와 헤더를 제거하세요. API 키는 별도 입력란에 넣어 주세요.".into());
                }
                validate_extra(v)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn payload(config: &Config, prompt: String, seed: u32) -> Result<(Value, Duration), String> {
    if config.model.trim().is_empty() {
        return Err("모델 ID를 지정하세요.".into());
    }
    validate_extra(&config.extra)?;
    let mut body = match &config.extra {
        Value::Null => Map::new(),
        Value::Object(options) => options.clone(),
        _ => return Err("추가 옵션에는 JSON 객체를 입력하세요.".into()),
    };
    let idle = match body.remove("timeout_sec") {
        None => 300,
        Some(x) => x
            .as_u64()
            .filter(|&s| s > 0 && s <= u32::MAX as u64)
            .ok_or("timeout_sec에는 초 단위의 양의 정수를 지정하세요.")?,
    };
    let mut messages = Vec::new();
    if let Some(system) = body.remove("system") {
        let system = system.as_str().ok_or("system에는 문자열이 필요합니다.")?;
        messages.push(json!({"role":"system","content":system}));
    }
    messages.push(json!({"role":"user","content":prompt}));
    body.insert("messages".into(), Value::Array(messages));
    body.insert("model".into(), json!(config.model.trim()));
    body.insert("n".into(), json!(1));
    body.insert("temperature".into(), json!(config.temperature));
    body.insert("top_p".into(), json!(config.top_p));
    body.remove("max_tokens");
    if !body.contains_key("max_completion_tokens") && config.max_tokens > 0 {
        body.insert("max_tokens".into(), json!(config.max_tokens));
    }
    if !matches!(body.remove("seed"), Some(Value::Null | Value::Bool(false))) {
        body.insert("seed".into(), json!(seed));
    }
    let use_stream = body.get("stream").and_then(Value::as_bool).unwrap_or(true);
    body.insert("stream".into(), json!(use_stream));
    if !use_stream
        || matches!(
            body.get("stream_options"),
            Some(Value::Null | Value::Bool(false))
        )
    {
        body.remove("stream_options");
    } else {
        body.entry("stream_options")
            .or_insert_with(|| json!({"include_usage":true}));
    }
    Ok((Value::Object(body), Duration::from_secs(idle)))
}

#[derive(Clone, Default)]
struct Metrics {
    tokens: Option<u64>,
    prompt_tokens: Option<u64>,
    prefill_tps: Option<f64>,
    decode_tps: Option<f64>,
    more: Map<String, Value>,
}

fn number(obj: &Value, names: &[&str]) -> Option<f64> {
    names
        .iter()
        .find_map(|name| obj.get(*name).and_then(Value::as_f64))
        .filter(|v| *v >= 0.0)
}

fn count(obj: &Value, names: &[&str]) -> Option<u64> {
    names
        .iter()
        .find_map(|name| obj.get(*name).and_then(Value::as_u64))
}

fn rate(n: f64, ms: f64) -> Option<f64> {
    let tps = n * 1000.0 / ms;
    (tps.is_finite() && tps > 0.).then_some(tps)
}

// UI-only progress. No slot data enters Metrics, the saved completion or the scorer.
#[derive(Default, Serialize, Debug, PartialEq)]
struct Live {
    tokens: Option<u64>,
    decode_tps: Option<f64>,
    prefill_tps: Option<f64>,
    prompt_tokens: Option<u64>,
    source: &'static str,
}

impl Live {
    fn progress(p: &Value) -> Option<Self> {
        let total = p["total"].as_u64()?;
        let read = p["processed"].as_u64().filter(|n| *n <= total);
        let prefill_tps = read
            .and_then(|n| n.checked_sub(p["cache"].as_u64()?))
            .and_then(|n| rate(n as f64, p["time_ms"].as_f64()?));
        Some(Self { prompt_tokens: Some(total), prefill_tps, source: "prompt_progress", ..Self::default() })
    }

    fn slot(row: &Value) -> Option<Self> {
        let prompt = row["prompt_tokens"].as_u64()?;
        let prefill_tps = row["reused"].as_u64()
            .and_then(|n| prompt.checked_sub(n))
            .and_then(|n| rate(n as f64, row["prompt_ms"].as_f64()?));
        Some(Self {
            tokens: Some(row["generated"].as_u64()?),
            decode_tps: row["tok_s"].as_f64().filter(|v| *v > 0.),
            prefill_tps,
            prompt_tokens: Some(prompt),
            source: "slots",
        })
    }
}

// Basalt's /slots uses physical slot numbers, unrelated to the SSE request id.
// Match only at first output. If two slots qualify or a slot is reused, stop
// observing this request instead of guessing by arrival order.
struct SlotMatch<'a> {
    model: &'a str,
    prompt: u64,
    limit: u64,
    sent: f64,
    first: f64,
    pinned: Option<(u64, f64)>,
}

impl SlotMatch<'_> {
    fn sample(&mut self, rows: &Value) -> Option<Live> {
        let mut matched = None;
        for row in rows.as_array()? {
            if row["is_processing"] != true || row["model"] != self.model
                || row["max_tokens"] != self.limit || row["prompt_tokens"] != self.prompt
            {
                continue;
            }
            let started = row["started"].as_f64()?;
            let key = (row["id"].as_u64()?, started);
            if let Some(pinned) = self.pinned {
                if pinned != key { continue; }
            } else {
                // started is the engine admission time in epoch seconds.
                // ttft_s is rounded to centiseconds. Local SSE can arrive
                // slightly later than generation, never earlier than it.
                if started < self.sent - 0.002 || started > self.first + 0.002 { continue; }
                let delay = self.first - (started + row["ttft_s"].as_f64()?);
                if !(-0.008..=0.25).contains(&delay) { continue; }
            }
            if matched.is_some() || row["state"] != "decoding" { return None; }
            matched = Some((key, row));
        }
        let (key, row) = matched?;
        self.pinned = Some(key);
        Live::slot(row)
    }
}

fn slot_origin(url: &Url, peer: std::net::SocketAddr, request_id: &str) -> bool {
    let local = match url.host_str() {
        Some("localhost") => true,
        Some("[::1]") => peer.ip() == std::net::Ipv6Addr::LOCALHOST,
        Some(host) => host.parse::<std::net::Ipv4Addr>().is_ok_and(|ip| peer.ip() == ip),
        None => false,
    };
    local && peer.ip().is_loopback() && Some(peer.port()) == url.port_or_known_default()
        && url.path() == "/v1/chat/completions"
        && request_id.strip_prefix("chatcmpl-").is_some_and(|s| s.len() == 24 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn basalt_model(models: &Value, model: &str) -> bool {
    models["data"].as_array().is_some_and(|list| list.iter().any(|entry|
        entry["id"] == model && entry["owned_by"] == "basalt"))
}

async fn local_json(req: reqwest::RequestBuilder) -> Option<Value> {
    let mut response = req.send().await.ok()?;
    if !response.status().is_success() { return None; }
    let mut data = Vec::new();
    while let Some(bytes) = response.chunk().await.ok()? {
        if data.len() + bytes.len() > 2 * 1024 * 1024 { return None; }
        data.extend_from_slice(&bytes);
    }
    serde_json::from_slice(&data).ok()
}

// Runs alongside the original response, not as a detached task. All HTTP
// futures disappear as soon as the caller cancels or the stream ends.
async fn watch_slots(
    chat: Url,
    peer: std::net::SocketAddr,
    key: &str,
    body: &Value,
    sent: f64,
    first: oneshot::Receiver<(f64, Option<u64>)>,
    stream: &Channel<Delta>,
) -> Option<()> {
    let model = body["model"].as_str()?;
    let limit = count(body, &["max_completion_tokens", "max_tokens"]).filter(|n| *n > 0)?;
    let (first_ms, known_prompt) = first.await.ok()?;
    // Use the connected loopback peer, without system proxies or redirects.
    // Never forward keys to an origin, port or route from a server payload.
    let http = Client::builder().no_proxy().resolve("localhost", peer)
        .redirect(Policy::none()).retry(reqwest::retry::never())
        .timeout(Duration::from_secs(2)).build().ok()?;
    let models = local_json(auth(http.get(chat.join("/v1/models").ok()?), key)).await?;
    if !basalt_model(&models, model) { return None; }
    let prompt = if let Some(total) = known_prompt {
        total
    } else {
        let rendered = local_json(auth(http.post(chat.join("/apply-template").ok()?), key)
            .json(body)).await?;
        let text = rendered["prompt"].as_str()?;
        let ids = local_json(auth(http.post(chat.join("/tokenize").ok()?), key)
            .json(&json!({"model":model, "content":text, "parse_special":true}))).await?;
        ids["tokens"].as_array()?.len() as u64
    };
    let mut matcher = SlotMatch {
        model, prompt, limit, sent, first: sent + first_ms / 1000., pinned: None,
    };
    let url = chat.join("/slots").ok()?;
    let mut last = None;
    loop {
        let rows = local_json(auth(http.get(url.clone()), key)).await?;
        let live = matcher.sample(&rows)?;
        if last != live.tokens {
            last = live.tokens;
            stream.send(Delta {
                live: Some(live), first_ms: Some(first_ms), ..Delta::default()
            }).ok()?;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

impl Metrics {
    fn read(&mut self, event: &Value) {
        let usage = &event["usage"];
        let timings = &event["timings"];
        // Latest server sample wins when per-token timing events are enabled.
        self.tokens = count(usage, &["completion_tokens", "output_tokens"])
            .or_else(|| count(timings, &["predicted_n"]))
            .or(self.tokens);
        self.prompt_tokens = count(usage, &["prompt_tokens", "input_tokens"])
            .or_else(|| count(timings, &["prompt_n"]))
            .or(self.prompt_tokens);
        // Only retain known numeric fields; never persist an entire provider payload.
        for area in [
            timings,
            usage,
            &event["stats"],
            &event["mtp"],
            &event["speculative"],
            &usage["prompt_tokens_details"],
            &usage["completion_tokens_details"],
            event,
        ] {
            if !area.is_object() {
                continue;
            }
            self.prefill_tps = number(
                area,
                &[
                    "prompt_per_second",
                    "prefill_tps",
                    "prompt_tokens_per_second",
                ],
            )
            .filter(|v| *v > 0.)
            .or(self.prefill_tps);
            self.decode_tps = number(
                area,
                &[
                    "predicted_per_second",
                    "decode_tps",
                    "tokens_per_second",
                    "generation_tokens_per_second",
                ],
            )
            .filter(|v| *v > 0.)
            .or(self.decode_tps);
            let fields: &[(&str, &[&str])] = &[
                ("prompt_ms", &["prompt_ms", "prefill_ms"]),
                (
                    "predicted_ms",
                    &["predicted_ms", "decode_ms", "generation_ms"],
                ),
                ("predicted_n", &["predicted_n"]),
                ("prompt_n", &["prompt_n"]),
                ("cached_tokens", &["cached_tokens", "cache_n"]),
                ("reasoning_tokens", &["reasoning_tokens"]),
                (
                    "draft_proposed",
                    &[
                        "draft_n",
                        "draft_tokens",
                        "draft_proposed",
                        "mtp_proposed",
                        "proposed_tokens",
                    ],
                ),
                (
                    "draft_accepted",
                    &[
                        "draft_n_accepted",
                        "accepted_draft_tokens",
                        "draft_accepted",
                        "mtp_accepted",
                        "accepted_tokens",
                    ],
                ),
                (
                    "verify_rounds",
                    &["verify_rounds", "verification_rounds", "mtp_rounds"],
                ),
                ("verify_ms", &["verify_ms", "verification_ms"]),
                ("server_ttft_ms", &["ttft_ms", "time_to_first_token_ms"]),
            ];
            for (dest, aliases) in fields {
                if let Some(x) = number(area, aliases) {
                    self.more.insert((*dest).into(), json!(x));
                }
            }
        }
    }

    fn finalize(&mut self) {
        let metric = |name: &str| self.more.get(name).and_then(Value::as_f64);
        if self.prefill_tps.is_none() {
            // prompt_n measures the work after prompt cache reuse.
            if let (Some(n), Some(ms)) = (metric("prompt_n"), metric("prompt_ms")) {
                self.prefill_tps = rate(n, ms);
            }
        }
        if self.decode_tps.is_none() {
            if let (Some(n), Some(ms)) = (
                metric("predicted_n").or_else(|| self.tokens.map(|x| x as f64)),
                metric("predicted_ms"),
            ) {
                self.decode_tps = rate(n, ms);
            }
        }
        if let (Some(proposed), Some(accepted)) =
            (metric("draft_proposed"), metric("draft_accepted"))
        {
            if proposed > 0.0 && accepted <= proposed {
                self.more
                    .insert("mtp_acceptance".into(), json!(accepted / proposed));
            }
        }
    }
}

fn text_field(obj: &Value, field: &str) -> String {
    match obj.get(field) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(pieces)) => pieces
            .iter()
            .filter_map(|v| v.get("text")?.as_str())
            .collect(),
        _ => String::new(),
    }
}

// Some chat templates send only the closing tag; some return reasoning_content
// separately. Do not strip literal tags embedded inside an ordinary answer.
fn split_reasoning(text: &mut String, reasoning: &mut String) {
    let raw = text.trim_start();
    let split = if let Some(opened) = raw.strip_prefix("<think>") {
        Some(opened.split_once("</think>").unwrap_or((opened, "")))
    } else if !raw.contains("<think>") && (reasoning.is_empty() || raw.starts_with("</think>")) {
        raw.split_once("</think>")
    } else {
        None
    };
    if let Some((hidden, answer)) = split {
        if !hidden.is_empty() && reasoning.trim() != hidden.trim() {
            if !reasoning.is_empty() {
                reasoning.push('\n');
            }
            reasoning.push_str(hidden);
        }
        *text = answer.trim_start_matches(['\r', '\n']).to_string();
    }
}

#[derive(Default)]
struct Completion {
    text: String,
    reasoning: String,
    pending: Delta,
    last_sent: Option<f64>,
    first_ms: Option<f64>,
    last_ms: Option<f64>,
    finish: String,
    metrics: Metrics,
    metrics_changed: bool,
    progress_total: Option<u64>,
    done: bool,
}

impl Completion {
    fn decode_rate(&self, m: &Metrics) -> (Option<f64>, &'static str) {
        if let Some(tps) = m.decode_tps {
            return (Some(tps), "server");
        }
        // A chunk can contain many tokens. Never use the count of chunks as a
        // stand-in for usage when the server doesn't publish token counts.
        let estimate = self.first_ms.zip(self.last_ms).zip(m.tokens)
            .and_then(|((first,last), n)| rate(n.saturating_sub(1) as f64, last-first));
        (estimate, if estimate.is_some() { "client" } else { "unavailable" })
    }

    fn has_pending(&self) -> bool {
        self.metrics_changed || self.pending.live.is_some()
            || !self.pending.text.is_empty() || !self.pending.reasoning.is_empty()
    }

    fn flush(&mut self, stream: &Channel<Delta>, ms: f64) -> Result<(), String> {
        if !self.has_pending() { return Ok(()); }
        self.metrics_changed = false;
        let mut metrics = self.metrics.clone();
        metrics.finalize();
        let (decode, source) = self.decode_rate(&metrics);
        self.pending.ms = self.last_ms.unwrap_or(ms);
        self.pending.first_ms = self.first_ms;
        self.pending.tokens = metrics.tokens;
        self.pending.prompt_tokens = metrics.prompt_tokens;
        self.pending.prefill_tps = metrics.prefill_tps;
        self.pending.decode_tps = decode;
        self.pending.source = source;
        self.pending.more = metrics.more;
        self.last_sent = Some(ms);
        stream
            .send(std::mem::take(&mut self.pending))
            .map_err(|_| "벤치마크 화면 연결이 끊겼습니다.".into())
    }

    fn event(&mut self, event: &Value, ms: f64, streaming: bool) -> Result<(), String> {
        if let Some(err) = event.get("error").filter(|v| !v.is_null()) {
            return Err(api_error(0, err.to_string().as_bytes()));
        }
        if let Some(p) = event.get("prompt_progress").and_then(Live::progress) {
            self.progress_total = p.prompt_tokens;
            self.pending.live = Some(p);
        }
        if ["usage", "timings", "stats", "mtp", "speculative"].iter()
            .any(|&k| event.get(k).is_some_and(Value::is_object))
        {
            self.metrics.read(event);
            self.metrics_changed = true;
        }
        let Some(choice) = event.get("choices").and_then(|x| x.get(0)) else {
            return Ok(());
        };
        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            match reason {
                "content_filter" => return Err("서버의 콘텐츠 필터가 출력을 중단했습니다.".into()),
                "tool_calls" | "function_call" => {
                    return Err("벤치마크 답변 대신 도구 호출을 반환했습니다.".into())
                }
                "error" => return Err("추론 서버가 오류로 생성을 중단했습니다.".into()),
                _ => self.finish = reason.into(),
            }
            self.metrics.read(event);
        }
        let msg = choice
            .get("delta")
            .filter(|v| v.is_object())
            .or_else(|| choice.get("message"))
            .unwrap_or(choice);
        let mut text = text_field(msg, "content");
        if text.is_empty() {
            text = text_field(choice, "text");
        }
        let mut reasoning = text_field(msg, "reasoning_content");
        if reasoning.is_empty() {
            reasoning = text_field(msg, "reasoning");
        }
        if text.is_empty() && reasoning.is_empty() {
            return Ok(());
        }
        if streaming {
            self.first_ms.get_or_insert(ms);
            self.last_ms = Some(ms);
        }
        self.text.push_str(&text);
        self.pending.text.push_str(&text);
        self.reasoning.push_str(&reasoning);
        self.pending.reasoning.push_str(&reasoning);
        Ok(())
    }

    fn output(mut self, elapsed_ms: f64) -> Result<Output, String> {
        if !self.done && self.finish.is_empty() {
            return Err(interrupted("생성 도중 스트림이 종료됐습니다. 미완료 응답은 채점하지 않습니다."));
        }
        split_reasoning(&mut self.text, &mut self.reasoning);
        if self.text.trim().is_empty() && !matches!(self.finish.as_str(), "length" | "max_tokens") {
            return Err("서버 응답에서 답변을 찾지 못했습니다.".into());
        }
        self.metrics.finalize();
        let (decode, source) = self.decode_rate(&self.metrics);
        let m = self.metrics;
        Ok(Output {
            text: self.text,
            reasoning: self.reasoning,
            finish: if self.finish.is_empty() {
                "done".into()
            } else {
                self.finish
            },
            tokens: m.tokens,
            prompt_tokens: m.prompt_tokens,
            elapsed_ms,
            first_ms: self.first_ms,
            prefill_tps: m.prefill_tps,
            decode_tps: decode,
            source,
            more: m.more,
        })
    }
}

// Keep UTF-8 and JSON fragments as bytes until a complete SSE event arrives.
#[derive(Default)]
struct Wire {
    line: Vec<u8>,
    data: Vec<u8>,
    after_cr: bool,
    json: bool,
    started: bool,
}

impl Wire {
    fn dispatch(&mut self, out: &mut Completion, ms: f64) -> Result<(), String> {
        if self.data.is_empty() {
            return Ok(());
        }
        if self.data.trim_ascii() == b"[DONE]" {
            out.done = true;
        } else {
            let obj: Value = match serde_json::from_slice(&self.data) {
                Ok(v) => v,
                Err(e) if e.is_eof() && !out.finish.is_empty() => {
                    // Only the optional trailer was interrupted.
                    self.data.clear();
                    out.done = true;
                    return Ok(());
                }
                Err(e) if e.is_eof() => {
                    return Err(interrupted("응답이 끝나기 전에 연결이 끊겼습니다."));
                }
                Err(_) => return Err("서버의 응답 형식이 올바른 JSON이 아닙니다.".into()),
            };
            out.event(&obj, ms, !self.json)?;
        }
        self.data.clear();
        Ok(())
    }

    fn newline(&mut self, out: &mut Completion, ms: f64) -> Result<(), String> {
        let line = self
            .line
            .strip_prefix(b"\xef\xbb\xbf")
            .unwrap_or(&self.line);
        if line.is_empty() {
            self.dispatch(out, ms)?;
        } else if let Some(d) = line.strip_prefix(b"data:") {
            if !self.data.is_empty() {
                self.data.push(b'\n');
            }
            self.data
                .extend_from_slice(d.strip_prefix(b" ").unwrap_or(d));
        }
        self.line.clear();
        Ok(())
    }

    fn push(&mut self, chunk: &[u8], out: &mut Completion, ms: f64) -> Result<(), String> {
        if !self.started {
            let Some(&first) = chunk.iter().find(|x| !x.is_ascii_whitespace()) else {
                return Ok(());
            };
            if first == b'<' {
                return Err("API 응답 대신 웹 페이지를 받았습니다. 서버 주소를 확인하세요.".into());
            }
            self.json = first == b'{';
            self.started = true;
        }
        if self.json {
            self.data.extend_from_slice(chunk);
            return Ok(());
        }
        for &b in chunk {
            if self.after_cr && b == b'\n' {
                self.after_cr = false;
                continue;
            }
            self.after_cr = b == b'\r';
            if self.after_cr || b == b'\n' {
                self.newline(out, ms)?;
                if out.done {
                    break;
                }
            } else {
                self.line.push(b);
            }
        }
        Ok(())
    }

    fn finish(&mut self, out: &mut Completion, ms: f64) -> Result<(), String> {
        if !self.line.is_empty() {
            self.newline(out, ms)?;
        }
        self.dispatch(out, ms)?;
        if self.json {
            out.done = true;
        }
        Ok(())
    }
}

async fn run(
    config: Config,
    prompt: String,
    seed: u32,
    stream: Channel<Delta>,
) -> Result<Output, String> {
    let (body, idle) = payload(&config, prompt, seed)?;
    let mut req = auth(
        client()?.post(endpoint(&config.url, "chat/completions")?),
        &config.key,
    )
    .json(&body);
    if let Some(key) = config.retry_key {
        let key = uuid::Uuid::try_parse(&key).map_err(|_| "잘못된 재연결 ID입니다.")?;
        req = req.header("Idempotency-Key", key.to_string());
    }
    let sent = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default().as_secs_f64();
    let start = Instant::now();
    let stalled = "추론 서버의 응답 대기 시간을 초과했습니다. timeout_sec 설정을 확인하세요.";
    let response = checked(
        timeout(idle, req.send())
            .await
            .map_err(|_| interrupted(stalled))?
            .map_err(request_error)?,
    )
    .await?;
    let peer = response.remote_addr();
    let rid = response.headers().get("x-request-id").and_then(|v| v.to_str().ok()).unwrap_or("");
    if let Some(addr) = peer.filter(|&addr| {
        body["stream"] == true && slot_origin(response.url(), addr, rid)
    }) {
        let (tx, rx) = oneshot::channel();
        let watch = watch_slots(response.url().clone(), addr, &config.key, &body, sent, rx, &stream);
        let read = read_completion(response, idle, start, &stream, Some(tx));
        tokio::pin!(read);
        tokio::select! {
            biased;
            result = &mut read => result,
            _ = watch => read.await,
        }
    } else {
        read_completion(response, idle, start, &stream, None).await
    }
}

async fn read_completion(
    mut response: Response,
    idle: Duration,
    start: Instant,
    stream: &Channel<Delta>,
    mut first: Option<oneshot::Sender<(f64, Option<u64>)>>,
) -> Result<Output, String> {
    let ms = || start.elapsed().as_secs_f64() * 1000.;
    let stalled = "추론 서버의 응답 대기 시간을 초과했습니다. timeout_sec 설정을 확인하세요.";
    let mut out = Completion::default();
    let mut wire = Wire::default();
    while !out.done {
        let next = match timeout(idle, response.chunk()).await {
            Ok(Ok(next)) => next,
            // A server can close before the optional usage trailer. A finished
            // response must not be scheduled twice because of that trailer.
            _ if !out.finish.is_empty() => break,
            Ok(Err(e)) => return Err(request_error(e)),
            Err(_) => return Err(interrupted(stalled)),
        };
        let at = ms();
        let Some(bytes) = next else {
            wire.finish(&mut out, at)?;
            break;
        };
        wire.push(&bytes, &mut out, at)?;
        if let Some(first_ms) = out.first_ms {
            if let Some(tx) = first.take() {
                let _ = tx.send((first_ms, out.progress_total));
            }
        }
        if out.last_sent.map_or(true, |t| at - t >= 33.) {
            out.flush(stream, at)?;
        }
    }
    let total = ms();
    out.flush(stream, total)?;
    out.output(total)
}

#[tauri::command]
pub async fn generate(
    config: Config,
    prompt: String,
    seed: u32,
    stream: Channel<Delta>,
) -> Result<Output, String> {
    let (_reservation, cancelled) = Reservation::start(&config.id)?;
    tokio::select! {
        biased;
        _ = cancelled => Err("cancelled".into()),
        result = run(config,prompt,seed,stream) => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn address_and_controls() {
        assert_eq!(
            endpoint("localhost:9000/v1/chat/completions", "models")
                .unwrap()
                .as_str(),
            "http://localhost:9000/v1/models"
        );
        assert_eq!(
            endpoint("https://example.org", "models").unwrap().as_str(),
            "https://example.org/v1/models"
        );
        assert_eq!(
            endpoint("http://[::1]:8080/api/v1/", "models")
                .unwrap()
                .as_str(),
            "http://[::1]:8080/api/v1/models"
        );
        assert!(endpoint("file:///something", "models").is_err());
        assert!(endpoint("https://key@example.org", "models").is_err());
        assert!(!api_error(403, b"access-key").contains("access-key"));
        let cfg:Config=serde_json::from_value(json!({"id":"x","model":"m","url":"http://localhost:1000","max_tokens":10,"temperature":0.5,"top_p":1.0,"extra":{"n":3,"stream_options":null,"seed":false,"timeout_sec":12,"system":"SYS"}})).unwrap();
        let (req, t) = payload(&cfg, "X".into(), 7).unwrap();
        assert_eq!(t.as_secs(), 12);
        assert_eq!(req["messages"][1]["content"], "X");
        assert_eq!(req["n"], 1);
        for k in ["seed", "system", "timeout_sec", "stream_options"] {
            assert!(req.get(k).is_none());
        }
    }

    #[test]
    fn observe_only_basalt_chat_on_a_local_direct_connection() {
        let id = "chatcmpl-abcd1234abcd1234abcd1234";
        let peer = "127.0.0.1:13340".parse().unwrap();
        let local = endpoint("localhost:13340", "chat/completions").unwrap();
        assert!(slot_origin(&local, peer, id));
        assert!(!slot_origin(&local, peer, "resp-01"));
        assert!(!slot_origin(&local, "127.0.0.1:8100".parse().unwrap(), id));
        assert!(!slot_origin(&local, "192.0.2.1:13340".parse().unwrap(), id));
        for host in ["192.0.2.1:13340", "localhost.example:13340", "127.0.0.1:13340/proxy/v1"] {
            assert!(!slot_origin(&endpoint(host, "chat/completions").unwrap(), peer, id));
        }
        let models = json!({"data":[{"id":"a","owned_by":"basalt"},{"id":"b","owned_by":"other"}]});
        assert!(basalt_model(&models, "a"));
        assert!(!basalt_model(&models, "b"));
        assert!(!basalt_model(&models, "missing"));
    }

    #[test]
    fn slots_match_once_and_never_follow_another_job() {
        let mut matcher = SlotMatch {
            model: "a", prompt: 323, limit: 32768, sent: 100., first: 100.515, pinned: None,
        };
        let row = json!({"id":1,"started":100.01,"is_processing":true,"state":"decoding",
            "model":"a","prompt_tokens":323,"max_tokens":32768,"generated":111,
            "tok_s":122.1,"ttft_s":0.5,"reused":23,"prompt_ms":100.});
        let mut other = row.clone();
        other["id"] = json!(2);
        assert!(matcher.sample(&json!([row, other])).is_none());
        assert!(matcher.pinned.is_none());
        for (k, v) in [
            ("started", json!(99.8)), ("started", json!(101.0)), ("ttft_s", json!(0.6)),
            ("max_tokens", json!(4096)), ("model", json!("b")), ("prompt_tokens", json!(320)),
            ("is_processing", json!(false)),
        ] {
            let mut changed = row.clone();
            changed[k] = v;
            assert!(matcher.sample(&json!([changed])).is_none());
        }
        other["prompt_tokens"] = json!(80);
        let m = matcher.sample(&json!([other, row])).unwrap();
        assert_eq!(m.tokens, Some(111));
        assert_eq!(m.decode_tps, Some(122.1));
        assert_eq!(m.prefill_tps, Some(3000.0));
        assert_eq!(m.source, "slots");
        let mut next = row.clone();
        next["prompt_ms"] = Value::Null;
        assert_eq!(matcher.sample(&json!([next])).unwrap().prefill_tps, None);
        next["started"] = json!(100.011);
        assert!(matcher.sample(&json!([next])).is_none());
        next["started"] = row["started"].clone();
        next["id"] = json!(2);
        assert!(matcher.sample(&json!([next])).is_none());
    }

    #[test]
    fn prompt_progress_does_not_set_ttft_or_persist() {
        let mut out = Completion::default();
        out.event(&json!({"prompt_progress":{"total":42,"cache":2,"processed":32,"time_ms":10},
            "choices":[{"delta":{"content":null}}]}),10.,true).unwrap();
        assert!(out.has_pending());
        assert_eq!(out.first_ms, None);
        let preview = out.pending.live.as_ref().unwrap();
        assert_eq!(preview.prefill_tps, Some(3000.));
        assert_eq!(preview.prompt_tokens, Some(42));
        assert_eq!(preview.tokens, None);
        out.event(&json!({"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}),20.,true).unwrap();
        let result = out.output(25.).unwrap();
        assert_eq!(result.first_ms, Some(20.));
        assert_eq!(result.prefill_tps, None);
        assert_eq!(result.prompt_tokens, None);
        assert_eq!(result.tokens, None);
    }

    #[test]
    fn usage_without_text_is_a_ui_update() {
        let mut out = Completion::default();
        out.event(&json!({"choices":[],"usage":null}),20.,true).unwrap();
        assert!(!out.has_pending());
        out.event(&json!({"choices":[],"usage":{"completion_tokens":18}}),30.,true).unwrap();
        assert!(out.has_pending());
        assert_eq!(out.first_ms, None);
        assert_eq!(out.metrics.tokens, Some(18));
    }

    #[test]
    fn fragmented_korean_sse_and_usage_after_stop() {
        let bytes = concat!(
            ": comment\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"분석\"}}]}\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"답\"},\"finish_reason\":\"stop\"}]}\r\n\r\n",
            "data: {\"choices\":[],\"usage\":{\"completion_tokens\":6,\"prompt_tokens\":45},\n",
            "data: \"timings\":{\"prompt_n\":5,\"prompt_ms\":2.5,\"predicted_per_second\":234.5,\"draft_n\":5,\"draft_n_accepted\":4}}\n\n",
            "data: [DONE]\n\n"
        );
        let mut wire = Wire::default();
        let mut out = Completion::default();
        for (i, b) in bytes.as_bytes().chunks(1).enumerate() {
            wire.push(b, &mut out, i as f64).unwrap();
        }
        let result = out.output(bytes.len() as f64).unwrap();
        assert_eq!(result.text, "답");
        assert_eq!(result.reasoning, "분석");
        assert_eq!(result.tokens, Some(6));
        assert_eq!(result.prompt_tokens, Some(45));
        assert_eq!(result.prefill_tps, Some(2000.));
        assert_eq!(result.decode_tps, Some(234.5));
        assert_eq!(result.source, "server");
        assert_eq!(result.more["mtp_acceptance"], 0.8);
    }

    #[test]
    fn non_stream_and_truncation_are_distinct() {
        let mut out = Completion::default();
        let mut wire = Wire::default();
        wire.push(br#"{"choices":[{"message":{"content":"<think>work</think>\nanswer"},"finish_reason":"stop"}]}"#, &mut out, 250.).unwrap();
        wire.finish(&mut out, 250.).unwrap();
        let result = out.output(250.).unwrap();
        assert_eq!(result.reasoning, "work");
        assert_eq!(result.text, "answer");
        assert_eq!(result.tokens, None);
        assert_eq!(result.first_ms, None);
        assert_eq!(result.decode_tps, None);
        let mut partial = Completion::default();
        partial
            .event(
                &json!({"choices":[{"delta":{"content":"not finished"}}]}),
                12.,
                true,
            )
            .unwrap();
        assert!(partial.output(12.).is_err());
    }

    #[test]
    fn interrupted_stream_is_retryable_but_a_finished_answer_is_not() {
        let mut interrupted = Completion::default();
        let mut wire = Wire::default();
        wire.push(b"data: {\"choices\":[{\"delta\":{\"content\":\"abc\"}}]}\n\n", &mut interrupted, 45.).unwrap();
        assert!(matches!(interrupted.output(50.), Err(message) if message.starts_with("[connection] ")));
        assert!(!api_error(401, b"").starts_with("[connection] "));

        let mut ready = Completion::default();
        let mut wire = Wire::default();
        wire.push(b"data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: {\"usage\":", &mut ready, 55.).unwrap();
        wire.finish(&mut ready, 60.).unwrap();
        let result = ready.output(60.).unwrap();
        assert_eq!(result.text, "ok");
        assert_eq!(result.first_ms, Some(55.));
        assert_eq!(result.tokens, None);
        assert_eq!(result.decode_tps, None);
    }

    #[test]
    fn empty_answer_requires_a_limit_finish() {
        for finish in ["length", "max_tokens"] {
            let out = Completion {
                finish: finish.into(),
                ..Default::default()
            };
            assert_eq!(out.output(50.).unwrap().finish, finish);
        }
        for (text, reasoning) in [("  ", "analysis"), ("<think>work</think>\n", "")] {
            let out = Completion {
                text: text.into(),
                reasoning: reasoning.into(),
                finish: "stop".into(),
                ..Default::default()
            };
            assert!(out.output(50.).is_err());
        }
    }

    #[test]
    fn cancellation_before_registration_stops_request() {
        let id = "test-early-cancel";
        cancel_request(id.into());
        assert!(matches!(Reservation::start(id), Err(reason) if reason == "cancelled"));
        assert!(Reservation::start(id).is_ok());
    }

    #[test]
    fn cancellation_reserves_id_until_drop() {
        let (guard, mut rx) = Reservation::start("test-cancel").unwrap();
        cancel_request("test-cancel".into());
        assert!(rx.try_recv().is_ok());
        assert!(Reservation::start("test-cancel").is_err());
        drop(guard);
        assert!(Reservation::start("test-cancel").is_ok());
    }
}