//! Local observations are immutable once scored. Aggregation is a view; it never
//! changes the rows or the imported archive. Shared files contain no text logs.
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{Manager, State};
use uuid::Uuid;

type Res<T> = Result<T, String>;
type Object = Map<String, Value>;

const SCHEMA: &str = "
    PRAGMA journal_mode=WAL;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, created INTEGER NOT NULL, meta TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, updated INTEGER NOT NULL, meta TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS removed_projects (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS detached_runs (run_id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS attempts (
        run_id TEXT NOT NULL REFERENCES runs(id), idx INTEGER NOT NULL CHECK(idx>=0),
        rep INTEGER NOT NULL CHECK(rep>=0), status TEXT NOT NULL, summary TEXT NOT NULL,
        detail BLOB, PRIMARY KEY(run_id,idx,rep)
    ) WITHOUT ROWID;";

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn lock(m: &Mutex<Connection>) -> Res<MutexGuard<'_, Connection>> {
    m.lock()
        .map_err(|_| "기록 데이터베이스에 접근할 수 없습니다.".into())
}
fn read_json(path: &Path) -> Res<Value> {
    serde_json::from_slice(&fs::read(path).map_err(err)?).map_err(err)
}
fn list(data: Value) -> Res<Vec<Value>> {
    if let Value::Array(rows) = data {
        Ok(rows)
    } else {
        Err("기록 목록 형식이 잘못됐습니다.".into())
    }
}
fn text<'a>(row: &'a Value, key: &str) -> Res<&'a str> {
    row[key]
        .as_str()
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(|| format!("{key} 값을 확인하세요."))
}
fn integer(row: &Value, key: &str) -> Res<u64> {
    row[key]
        .as_u64()
        .filter(|v| *v <= 9_007_199_254_740_991)
        .ok_or_else(|| format!("{key} 값이 유효하지 않습니다."))
}
fn uuid(id: &str) -> Res<()> {
    if !Uuid::try_parse(id).is_ok_and(|x| x.hyphenated().to_string() == id) {
        return Err("기록 ID가 올바르지 않습니다.".into());
    }
    Ok(())
}
fn reference(id: &str) -> bool {
    matches!(id, "ref-iq3" | "ref-r8" | "ref-official")
}

struct Inner {
    root: PathBuf,
    references: Vec<Value>,
    reader: Mutex<Connection>,
    writer: Mutex<Connection>,
}

#[derive(Clone)]
pub struct Db(Arc<Inner>);
impl Db {
    pub fn open(app: &tauri::AppHandle) -> Res<Self> {
        let folder = app.path().app_local_data_dir().map_err(err)?;
        fs::create_dir_all(&folder).map_err(err)?;
        let index = crate::resource(app, "records/index.json");
        let root = index
            .parent()
            .ok_or("기본 기록 폴더가 없습니다.")?
            .to_owned();
        let references = if !crate::bootstrap::public(app) && index.is_file() {
            list(read_json(&index)?)?
        } else {
            Vec::new()
        };
        if references
            .iter()
            .any(|r| !reference(r["id"].as_str().unwrap_or_default()))
        {
            return Err("내장 기록 ID 오류".into());
        }
        let file = folder.join("truth-benchmark.sqlite3");
        let mut writer = Connection::open(&file).map_err(err)?;
        writer.busy_timeout(Duration::from_secs(5)).map_err(err)?;
        writer.execute_batch(SCHEMA).map_err(err)?;
        // Relax the original 200-item CHECK atomically, retaining all saved details.
        let ddl: String=writer.query_row("SELECT sql FROM sqlite_master WHERE type='table' AND name='attempts'",[],|row|row.get(0)).map_err(err)?;
        if ddl.contains("idx<200") {
            let tx=writer.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(err)?;
            tx.execute_batch("ALTER TABLE attempts RENAME TO attempts_v1;
                CREATE TABLE attempts (
                  run_id TEXT NOT NULL REFERENCES runs(id), idx INTEGER NOT NULL CHECK(idx>=0),
                  rep INTEGER NOT NULL CHECK(rep>=0), status TEXT NOT NULL, summary TEXT NOT NULL,
                  detail BLOB, PRIMARY KEY(run_id,idx,rep)
                ) WITHOUT ROWID;
                INSERT INTO attempts SELECT run_id,idx,rep,status,summary,detail FROM attempts_v1;").map_err(err)?;
            let kept: bool=tx.query_row("SELECT (SELECT COUNT(*) FROM attempts)=(SELECT COUNT(*) FROM attempts_v1)",[],|row|row.get(0)).map_err(err)?;
            if !kept {return Err("기록 이전 실패".into())}
            tx.execute_batch("DROP TABLE attempts_v1").map_err(err)?;
            tx.commit().map_err(err)?;
        }
        let reader = Connection::open_with_flags(&file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(err)?;
        reader.busy_timeout(Duration::from_secs(5)).map_err(err)?;
        Ok(Self(Arc::new(Inner {
            root,
            references,
            reader: Mutex::new(reader),
            writer: Mutex::new(writer),
        })))
    }
    async fn task<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Inner) -> Res<T> + Send + 'static,
    ) -> Res<T> {
        let inner = self.0.clone();
        tauri::async_runtime::spawn_blocking(move || f(&inner))
            .await
            .map_err(err)?
    }
}

fn user_meta(conn: &Connection, id: &str) -> Res<Value> {
    uuid(id)?;
    let raw: String = conn
        .query_row("SELECT meta FROM runs WHERE id=?1", [id], |row| row.get(0))
        .map_err(err)?;
    serde_json::from_str(&raw).map_err(err)
}

fn query_values(conn: &Connection, sql: &str, params: impl rusqlite::Params) -> Res<Vec<Value>> {
    let mut stmt = conn.prepare(sql).map_err(err)?;
    let mut results = Vec::new();
    let mut rows = stmt.query(params).map_err(err)?;
    while let Some(row) = rows.next().map_err(err)? {
        results.push(
            serde_json::from_str(row.get_ref(0).map_err(err)?.as_str().map_err(err)?)
                .map_err(err)?,
        );
    }
    Ok(results)
}
impl Inner {
    fn meta(&self, id: &str) -> Res<Value> {
        if reference(id) {
            return self
                .references
                .iter()
                .find(|v| v["id"] == id)
                .cloned()
                .ok_or("내장 기록이 없습니다.".into());
        }
        let conn = lock(&self.reader)?;
        user_meta(&conn, id)
    }
    fn attempts(&self, id: &str) -> Res<Vec<Value>> {
        if reference(id) {
            self.meta(id)?;
            return list(read_json(&self.root.join(format!("{id}.json")))?);
        }
        uuid(id)?;
        let conn = lock(&self.reader)?;
        query_values(
            &conn,
            "SELECT summary FROM attempts WHERE run_id=?1 ORDER BY idx,rep",
            [id],
        )
    }
    fn detail(&self, id: &str, idx: usize, rep: usize) -> Res<Option<Value>> {
        if idx >= pack_size(&self.meta(id)?) || rep > u32::MAX as usize {
            return Err("문항이나 회차 번호가 유효하지 않습니다.".into());
        }
        let bytes: Option<Vec<u8>> = if reference(id) {
            self.meta(id)?;
            let file = self.root.join(id).join(format!("{idx}-{rep}.json.gz"));
            match fs::read(file) {
                Ok(b) => Some(b),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => return Err(err(e)),
            }
        } else {
            uuid(id)?;
            lock(&self.reader)?
                .query_row(
                    "SELECT detail FROM attempts WHERE run_id=?1 AND idx=?2 AND rep=?3",
                    params![id, idx, rep],
                    |r| r.get::<_, Option<Vec<u8>>>(0),
                )
                .optional()
                .map_err(err)?
                .flatten()
        };
        bytes
            .map(|b| serde_json::from_reader(GzDecoder::new(&b[..])).map_err(err))
            .transpose()
    }
}

#[tauri::command]
pub async fn list_runs(db: State<'_, Db>) -> Res<Vec<Value>> {
    db.task(|s| {
        let mut runs = s.references.clone();
        let conn = lock(&s.reader)?;
        runs.extend(query_values(
            &conn,
            "SELECT meta FROM runs ORDER BY created DESC, id",
            [],
        )?);
        Ok(runs)
    })
    .await
}

// Projects keep ordered references to runs. Progress belongs to the run, so
// two projects can show the same observations under different scoring modes.
#[tauri::command]
pub async fn list_projects(db: State<'_, Db>) -> Res<Vec<Value>> {
    db.task(|s| {
        let reader = lock(&s.reader)?;
        query_values(&reader, "SELECT meta FROM projects ORDER BY updated DESC, id", [])
    })
    .await
}

fn upsert_project(s: &Inner, raw: &Value, registered: &str) -> Res<()> {
    let id = text(raw, "id")?;
    uuid(id)?;
    let name = text(raw, "name")?.trim();
    if name.chars().any(char::is_control) {
        return Err("프로젝트 이름에 제어 문자를 넣을 수 없습니다.".into());
    }
    let mode = clean_mode(&raw["mode"], true)?;
    let pack = text(raw, "pack")?;
    if registered != pack {
        return Err("현재 문제팩과 프로젝트의 SHA-256이 다릅니다.".into());
    }
    let ids = raw["ids"].as_array().ok_or("프로젝트의 기록 목록이 없습니다.")?;
    let mut seen = HashSet::new();
    for item in ids {
        let run = item.as_str().ok_or("프로젝트 기록 ID를 확인하세요.")?;
        if !seen.insert(run) {
            return Err("프로젝트에 같은 기록을 두 번 추가할 수 없습니다.".into());
        }
        if s.meta(run)?["pack"] != pack {
            return Err("프로젝트와 다른 문제팩의 기록이 포함되어 있습니다.".into());
        }
        if reference(run) && !s.root.join(format!("{run}.json")).is_file() {
            return Err("내장 기록 파일이 없습니다.".into());
        }
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(err)?.as_millis() as u64;
    let timestamp = |field: &str| {
        if raw.get(field).is_none() { Ok(now) } else { integer(raw, field) }
    };
    let mut writer = lock(&s.writer)?;
    let tx = writer.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(err)?;
    let prev: Option<String> = tx
        .query_row("SELECT meta FROM projects WHERE id=?1", [id], |r| r.get(0))
        .optional()
        .map_err(err)?;
    let (created, last) = if let Some(prev) = prev {
        let prev: Value = serde_json::from_str(&prev).map_err(err)?;
        if prev["pack"] != pack {
            return Err("저장된 프로젝트의 문제팩을 변경할 수 없습니다.".into());
        }
        // An explicitly unlinked run must remain in the library without being
        // re-imported as a new legacy project the next time the hub opens.
        for run in prev["ids"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            if !seen.contains(run) {
                tx.execute("INSERT OR IGNORE INTO detached_runs(run_id) VALUES(?1)", [run]).map_err(err)?;
            }
        }
        (integer(&prev, "created")?, integer(&prev, "updated")?)
    } else {
        if tx.query_row("SELECT EXISTS(SELECT 1 FROM removed_projects WHERE id=?1)", [id], |r| r.get::<_, bool>(0)).map_err(err)? {
            return Err("삭제된 프로젝트는 다시 저장할 수 없습니다.".into());
        }
        (timestamp("created")?, 0)
    };
    let updated = timestamp("updated")?;
    if updated < created || updated < last {
        return Err("이전 시각의 변경으로 프로젝트를 덮어쓸 수 없습니다.".into());
    }
    let meta = json!({"id":id,"name":name,"created":created,"updated":updated,
        "pack":pack,"ids":ids,"mode":mode});
    tx.execute(
        "INSERT INTO projects(id,updated,meta) VALUES(?1,?2,?3)
         ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,meta=excluded.meta",
        params![id, updated, meta.to_string()],
    ).map_err(err)?;
    tx.commit().map_err(err)
}

#[tauri::command]
pub async fn save_project(
    db: State<'_, Db>,
    project: Value,
    app: tauri::AppHandle,
) -> Res<()> {
    db.task(move |s| {
        let hash=text(&project, "pack")?;
        crate::pack::count(&app,hash)?;
        upsert_project(s, &project, hash)
    }).await
}

// Keep only identifiers for deletion and migration bookkeeping. Runs and
// attempts can be shared with any number of projects, including future ones.
fn remove_project(writer: &mut Connection, id: &str, updated: u64) -> Res<()> {
    uuid(id)?;
    let tx = writer.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(err)?;
    let removed: Option<String> = tx.query_row(
        "DELETE FROM projects WHERE id=?1 AND updated=?2 RETURNING meta",
        params![id, updated], |row| row.get(0),
    ).optional().map_err(err)?;
    let meta = removed.ok_or("프로젝트가 변경되었거나 이미 삭제되었습니다. 목록을 다시 열어 주세요.")?;
    tx.execute("INSERT INTO removed_projects(id) VALUES(?1)", [id]).map_err(err)?;
    tx.execute(
        "INSERT OR IGNORE INTO detached_runs(run_id)
         SELECT value FROM json_each(?1,'$.ids') WHERE type='text'",
        [&meta],
    ).map_err(err)?;
    tx.commit().map_err(err)
}

#[tauri::command]
pub async fn delete_project(db: State<'_, Db>, id: String, updated: u64) -> Res<()> {
    db.task(move |s| {
        let mut writer = lock(&s.writer)?;
        remove_project(&mut writer, &id, updated)
    }).await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    total: u64,
    by_question: Vec<u64>,
    correct: Vec<u64>,
    detached: bool,
}

fn pack_size(meta: &Value) -> usize {
    meta.get("packSize").and_then(Value::as_u64).unwrap_or(200) as usize
}
impl Counts {
    fn new(n: usize) -> Self {
        Self { total: 0, by_question: vec![0; n], correct: vec![0; n], detached: false }
    }
}

impl Counts {
    fn add(&mut self, idx: usize, n: u64, passes: u64) -> Res<()> {
        if idx >= self.by_question.len() || passes > n {
            return Err("저장된 문항 번호와 채점 결과를 확인하세요.".into());
        }
        self.total += n;
        self.by_question[idx] += n;
        self.correct[idx] += passes;
        Ok(())
    }
}

fn all_counts(s: &Inner) -> Res<BTreeMap<String, Counts>> {
    let mut result = BTreeMap::<String, Counts>::new();
    for meta in &s.references {
        let id = text(meta, "id")?;
        let counts = result.entry(id.into()).or_insert_with(||Counts::new(pack_size(meta)));
        for rec in s.attempts(id)? {
            let status = text(&rec, "status")?;
            if matches!(status, "pass" | "fail" | "limit") {
                counts.add(integer(&rec, "idx")? as usize, 1, u64::from(status == "pass"))?;
            }
        }
    }
    // Keep rows with no scored attempts (new runs or errors only). Do not
    // load answer blobs or invent last-activity times from run creation dates.
    let reader = lock(&s.reader)?;
    let mut stmt = reader.prepare(
        "SELECT r.id, a.idx, COUNT(a.idx), SUM(CASE WHEN a.status='pass' THEN 1 ELSE 0 END),COALESCE(json_extract(r.meta,'$.packSize'),200)
         FROM runs r LEFT JOIN attempts a
           ON r.id=a.run_id AND a.status IN ('pass','fail','limit')
         GROUP BY r.id, a.idx",
    ).map_err(err)?;
    let mut rows = stmt.query([]).map_err(err)?;
    while let Some(row) = rows.next().map_err(err)? {
        let length:usize = row.get(4).map_err(err)?;
        let counts = result.entry(row.get(0).map_err(err)?).or_insert_with(||Counts::new(length));
        if let Some(idx) = row.get::<_, Option<usize>>(1).map_err(err)? {
            counts.add(idx, row.get(2).map_err(err)?, row.get(3).map_err(err)?)?;
        }
    }
    let mut detached = reader.prepare("SELECT run_id FROM detached_runs").map_err(err)?;
    let ids = detached.query_map([], |r| r.get::<_,String>(0)).map_err(err)?;
    for id in ids {
        if let Some(counts) = result.get_mut(&id.map_err(err)?) {
            counts.detached = true;
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn project_counts(db: State<'_, Db>) -> Res<BTreeMap<String, Counts>> {
    db.task(all_counts).await
}

#[tauri::command]
pub async fn load_attempts(db: State<'_, Db>, id: String) -> Res<Vec<Value>> {
    db.task(move |s| s.attempts(&id)).await
}

#[tauri::command]
pub async fn load_detail(
    db: State<'_, Db>,
    id: String,
    idx: usize,
    rep: usize,
) -> Res<Option<Value>> {
    db.task(move |s| s.detail(&id, idx, rep)).await
}

fn numeric(from: &Value, to: &mut Object, fields: &[&str]) -> Res<()> {
    for &name in fields {
        if let Some(n) = from.get(name).filter(|v| !v.is_null()) {
            if !n.as_f64().is_some_and(|v| v.is_finite() && v >= 0.) {
                return Err(format!("{name} 수치가 올바르지 않습니다."));
            }
            to.insert(name.into(), n.clone());
        }
    }
    Ok(())
}

fn clean_mode(mode: &Value, allow_archive: bool) -> Res<Value> {
    let kind = text(mode, "kind")?;
    let count = integer(mode, "count")?;
    let need = integer(mode, "need")?;
    let valid = match kind {
        "quick" => count == 1 && need == 1,
        "standard" => count == 3 && need == 2,
        "archive" => allow_archive && count == 4 && need == 2,
        "custom" => count <= u32::MAX as u64 && need > 0 && need <= count,
        _ => false,
    };
    if !valid {
        return Err("평가 모드와 반복 또는 정답 횟수를 확인하세요.".into());
    }
    Ok(json!({"kind":kind, "count":count, "need":need}))
}

// Never serialize an arbitrary input object into a shared file. Rebuild only
// public, typed fields, including nested mode, measurement and settings keys.
fn metadata(raw: &Value, shared: bool) -> Res<Value> {
    let mode = clean_mode(&raw["mode"], shared)?;
    let hash = text(raw, "pack")?;
    if hash.len() != 64 || !hash.bytes().all(|x| x.is_ascii_hexdigit()) {
        return Err("문제팩 식별자가 올바르지 않습니다.".into());
    }
    let name = |key| -> Res<String> {
        let value = text(raw, key)?;
        if value.chars().any(char::is_control) || value.contains("://") || value.contains("Bearer ")
        {
            return Err(format!(
                "{key}에 주소·인증 정보나 제어 문자를 넣을 수 없습니다."
            ));
        }
        Ok(value.to_owned())
    };
    let mut meta = json!({"model":name("model")?, "label":name("label")?, "created":integer(raw,"created")?,
        "pack":hash, "mode":mode});
    if meta["mode"]["kind"] == "archive" {
        meta["archive"] = json!(true);
    }
    if !shared {
        // Local server hints only. Never include endpoints in a shared record.
        if let Some(endpoint) = raw.get("endpoint").and_then(Value::as_str) {
            let addr = reqwest::Url::parse(endpoint).map_err(err)?;
            if matches!(addr.scheme(), "http" | "https")
                && matches!(addr.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
                && matches!(addr.path(), "/" | "/v1" | "/v1/")
                && addr.username().is_empty() && addr.password().is_none()
                && addr.query().is_none() && addr.fragment().is_none()
            {
                meta["endpoint"] = json!(addr.as_str());
            }
        }
    }
    if let Some(settings) = raw.get("settings").filter(|x| !x.is_null()) {
        if !settings.is_object() {
            return Err("실행 설정 형식 오류".into());
        }
        let mut out = Map::new();
        numeric(
            settings,
            &mut out,
            &["max_tokens", "temperature", "top_p", "seed"],
        )?;
        // Schedules are independent of the evaluation mode. Old records
        // without a schedule retain the original full-pack serial defaults.
        if ["execution", "concurrency", "start", "end"]
            .iter().any(|k| settings.get(*k).is_some())
        {
            let execution = text(settings, "execution")?;
            let concurrency = integer(settings, "concurrency")?;
            let start = integer(settings, "start")?;
            let end = integer(settings, "end")?;
            if !matches!(execution, "serial" | "parallel" | "independent")
                || concurrency == 0
                || (execution != "parallel" && concurrency != 1) || end < start
            {
                return Err("동시 요청 수나 문항 범위가 올바르지 않습니다.".into());
            }
            if execution=="independent" {
                if let Some(lanes)=settings["lanes"].as_u64().filter(|v| (1..=256).contains(v)){
                    out.insert("lanes".into(),json!(lanes));
                }
            }
            for key in ["execution", "concurrency", "start", "end"] {
                out.insert(key.into(), settings[key].clone());
            }
        }
        if !shared {
            if let Some(extra) = settings.get("extra").filter(|v| v.is_object()) {
                crate::runner::validate_extra(extra)?;
                out.insert("extra".into(), extra.clone());
            }
        }
        meta["settings"] = Value::Object(out);
    }
    Ok(meta)
}

fn validate_schedule(meta: &Value) -> Res<()> {
    if let Some(end) = meta["settings"]["end"].as_u64() {
        if end >= integer(meta, "packSize")? {
            return Err("실행 범위가 문제집을 벗어났습니다.".into());
        }
    }
    Ok(())
}

fn observation(raw: &Value, shared: bool, size:usize) -> Res<Value> {
    let idx = integer(raw, "idx")?;
    let rep = integer(raw, "rep")?;
    let seed = integer(raw, "seed")?;
    if idx >= size as u64 || rep >= u32::MAX as u64 || seed > u32::MAX as u64 {
        return Err("문항·회차·시드 값이 범위를 벗어났습니다.".into());
    }
    let status = text(raw, "status")?;
    if !matches!(status, "pass" | "fail" | "limit" | "error") {
        return Err("저장할 수 없는 채점 상태입니다.".into());
    }
    let mut out = Map::new();
    for field in ["idx", "rep", "seed", "status"] {
        out.insert(field.into(), raw[field].clone());
    }
    if !raw["tokens"].is_null() {
        integer(raw, "tokens")?;
    }
    out.insert("tokens".into(), raw["tokens"].clone());
    out.insert(
        "note".into(),
        json!(if shared {
            ""
        } else {
            raw["note"].as_str().unwrap_or("")
        }),
    );
    if !shared {
        if let Some(english) = raw["note_en"].as_str() {
            out.insert("note_en".into(), json!(english));
        }
    }
    numeric(
        raw,
        &mut out,
        &[
            "elapsed_ms",
            "first_ms",
            "prompt_tokens",
            "prefill_tps",
            "decode_tps",
        ],
    )?;
    if let Some(src @ ("server" | "client" | "unavailable")) = raw["source"].as_str() {
        out.insert("source".into(), json!(src));
    }
    if let Some(finish @ ("stop" | "length" | "done" | "error" | "eos" | "max_tokens")) =
        raw["finish"].as_str()
    {
        out.insert("finish".into(), json!(finish));
    }
    let mut more = Map::new();
    numeric(
        &raw["more"],
        &mut more,
        &[
            "prompt_ms",
            "predicted_ms",
            "predicted_n",
            "prompt_n",
            "cached_tokens",
            "reasoning_tokens",
            "draft_proposed",
            "draft_accepted",
            "verify_rounds",
            "verify_ms",
            "server_ttft_ms",
            "mtp_acceptance",
        ],
    )?;
    if !more.is_empty() {
        out.insert("more".into(), Value::Object(more));
    }
    Ok(Value::Object(out))
}

fn insert_run(conn: &Connection, meta: &Value) -> Res<()> {
    conn.execute(
        "INSERT INTO runs(id,created,meta) VALUES(?1,?2,?3)",
        params![
            text(meta, "id")?,
            integer(meta, "created")?,
            meta.to_string()
        ],
    )
    .map_err(err)?;
    Ok(())
}
fn insert_attempt(conn: &Connection, id: &str, obs: &Value, detail: Option<Vec<u8>>) -> Res<()> {
    // A run's original mode is immutable. It is valid to extend Quick with new
    // attempts for Standard/Custom, but never leave holes in an item's history.
    let idx = integer(obs, "idx")?;
    let rep = integer(obs, "rep")?;
    if rep > 0
        && !conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM attempts WHERE run_id=?1 AND idx=?2 AND rep=?3)",
                params![id, idx, rep - 1],
                |r| r.get::<_, bool>(0),
            )
            .map_err(err)?
    {
        return Err("이 문항의 직전 회차가 없습니다.".into());
    }
    let n = conn
        .execute(
            "INSERT INTO attempts(run_id,idx,rep,status,summary,detail) VALUES(?1,?2,?3,?4,?5,?6)
         ON CONFLICT(run_id,idx,rep) DO UPDATE SET
            status=excluded.status,summary=excluded.summary,detail=excluded.detail
         WHERE attempts.status='error'",
            params![id, idx, rep, text(obs, "status")?, obs.to_string(), detail],
        )
        .map_err(err)?;
    if n == 0 {
        return Err("이미 채점된 회차를 덮어쓸 수 없습니다.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn save_run(db: State<'_, Db>, meta: Value, app: tauri::AppHandle) -> Res<()> {
    db.task(move |s| {
        let id = text(&meta, "id")?;
        uuid(id)?;
        let mut clean = metadata(&meta, false)?;
        clean["app"]=json!(env!("CARGO_PKG_VERSION"));
        clean["packSize"]=json!(crate::pack::count(&app,text(&meta,"pack")?)?);
        validate_schedule(&clean)?;
        clean["id"] = json!(id);
        let conn = lock(&s.writer)?;
        insert_run(&conn, &clean)
    })
    .await
}

// Historical imports can contain old error rows. Only the live write path
// requires a final grade or an actual generation-limit finish reason.
fn validate_completed(obs: &Value, detail: &Value) -> Res<()> {
    let answer = detail["text"].as_str().ok_or("답변 기록 형식 오류")?;
    if !detail["reasoning"].is_string() {
        return Err("답변 기록 형식 오류".into());
    }
    match (obs["status"].as_str(), obs["finish"].as_str()) {
        (Some("pass" | "fail"), Some("stop" | "eos" | "done")) if !answer.trim().is_empty() => Ok(()),
        (Some("limit"), Some("length" | "max_tokens")) => Ok(()),
        _ => Err("미완료 응답은 저장할 수 없습니다.".into()),
    }
}

fn commit_attempt(
    conn: &mut Connection,
    id: &str,
    obs: &Value,
    bytes: Vec<u8>,
    reservation: &crate::runner::Reservation,
) -> Res<()> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(err)?;
    insert_attempt(&tx, id, obs, Some(bytes))?;
    // A stop while compressing, queued for the writer or inserting the row
    // rolls back the entire transaction, including a replaced legacy error.
    reservation.claim_commit()?;
    tx.commit().map_err(err)
}

#[tauri::command]
pub async fn save_attempt(
    db: State<'_, Db>,
    id: String,
    attempt: Value,
    detail: Value,
    request_id: String,
) -> Res<()> {
    uuid(&request_id)?;
    let reservation = crate::runner::Reservation::for_save(&request_id)?;
    db.task(move |s| {
        uuid(&id)?;
        let meta = s.meta(&id)?;
        if meta["imported"] == true {
            return Err("가져온 기록은 읽기 전용입니다.".into());
        }
        let obs = observation(&attempt, false, pack_size(&meta))?;
        validate_completed(&obs, &detail)?;
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        serde_json::to_writer(&mut encoder, &detail).map_err(err)?;
        let bytes = encoder.finish().map_err(err)?;
        let mut conn = lock(&s.writer)?;
        commit_attempt(&mut conn, &id, &obs, bytes, &reservation)
    })
    .await
}

fn shared_attempts(rows: &[Value], size: usize) -> Res<Vec<Value>> {
    let mut values = rows
        .iter()
        .map(|v| observation(v, true, size))
        .collect::<Res<Vec<_>>>()?;
    values.sort_unstable_by_key(|v| (v["idx"].as_u64(), v["rep"].as_u64()));
    let mut next = vec![0u64; size];
    for item in &values {
        let idx = integer(item, "idx")? as usize;
        if integer(item, "rep")? != next[idx] {
            return Err(format!(
                "{}번 문항에 누락되거나 중복된 회차가 있습니다.",
                idx + 1
            ));
        }
        next[idx] += 1;
    }
    Ok(values)
}

fn import_json(conn: &mut Connection, file: Value, pack: &str, size: usize) -> Res<String> {
    if file["format"] != "truth-benchmark" || file["version"] != 1 {
        return Err("지원하지 않는 Truth Benchmark 파일 형식입니다.".into());
    }
    let mut meta = metadata(&file["run"], true)?;
    if meta["pack"] != pack {
        return Err("현재 문제팩과 기록의 SHA-256이 다릅니다.".into());
    }
    let rows = file["attempts"].as_array().ok_or("회차 목록이 없습니다.")?;
    let observations = shared_attempts(rows, size)?;
    meta["packSize"] = json!(size);
    validate_schedule(&meta)?;
    let id = Uuid::new_v4().to_string();
    meta["id"] = json!(id);
    meta["imported"] = json!(true);
    let tx = conn.transaction().map_err(err)?;
    insert_run(&tx, &meta)?;
    for obs in observations {
        insert_attempt(&tx, &id, &obs, None)?;
    }
    tx.commit().map_err(err)?;
    Ok(id)
}

fn check_file(p: &Path) -> Res<()> {
    if !p
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|v| v.eq_ignore_ascii_case("truth"))
    {
        return Err(".truth 확장자 파일을 선택하세요.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn export_record(db: State<'_, Db>, id: String) -> Res<bool> {
    db.task(move |s| {
        let local=s.meta(&id)?;
        let meta = metadata(&local, true)?;
        let rows = shared_attempts(&s.attempts(&id)?, pack_size(&local))?;
        let Some(path) = rfd::FileDialog::new()
            .add_filter("Truth Benchmark", &["truth"])
            .set_file_name(format!("truth-{}.truth", integer(&meta, "created")?))
            .save_file()
        else {
            return Ok(false);
        };
        check_file(&path)?;
        let payload = json!({"format":"truth-benchmark","version":1,"run":meta,"attempts":rows});
        let encoded = serde_json::to_vec(&payload).map_err(err)?;
        let mut file = fs::File::create(path).map_err(err)?;
        file.write_all(&encoded).map_err(err)?;
        file.sync_all().map_err(err)?;
        Ok(true)
    })
    .await
}

#[tauri::command]
pub async fn import_record(db: State<'_, Db>, pack: String, app: tauri::AppHandle) -> Res<Option<String>> {
    db.task(move |s| {
        let Some(path) = rfd::FileDialog::new()
            .add_filter("Truth Benchmark", &["truth"])
            .pick_file()
        else {
            return Ok(None);
        };
        check_file(&path)?;
        let file = read_json(&path)?;
        let mut conn = lock(&s.writer)?;
        import_json(&mut conn, file, &pack,crate::pack::count(&app,&pack)?).map(Some)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memory() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(SCHEMA).unwrap();
        c
    }
    fn quick() -> Value {
        json!({"id":Uuid::new_v4().to_string(),"label":"Local","model":"model","created":1,
            "pack":"a".repeat(64),"mode":{"kind":"quick","need":1,"count":1},
            "url":"https://private","key":"private","settings":{"seed":1,"temperature":0.0,
            "top_p":1.0,"max_tokens":32768,"extra":{"secret":"private"}}})
    }
    fn row(i: u64, r: u64, status: &str) -> Value {
        json!({"idx":i,"rep":r,"seed":i+1000*r,"status":status,"tokens":null,"note":"private",
            "answer":"private","prompt":"private","more":{"secret":"private","draft_accepted":4}})
    }

    #[test]
    fn only_completed_answers_and_real_limits_are_live_observations() {
        let answer = json!({"text":"A","reasoning":""});
        let partial = json!({"text":"","reasoning":"thinking"});
        let pass = json!({"status":"pass","finish":"stop"});
        assert!(validate_completed(&pass, &answer).is_ok());
        assert!(validate_completed(&pass, &partial).is_err());
        for status in ["running","error","waiting","limit"] {
            assert!(validate_completed(&json!({"status":status,"finish":"stop"}), &answer).is_err());
        }
        for finish in ["length","max_tokens"] {
            assert!(validate_completed(&json!({"status":"limit","finish":finish}), &partial).is_ok());
        }
    }

    #[test]
    fn cancellation_and_commit_have_only_one_winner() {
        use crate::runner::{cancel_request, Reservation};
        let mut conn = memory();
        let run = quick();
        let id = run["id"].as_str().unwrap();
        insert_run(&conn, &run).unwrap();
        insert_attempt(&conn, id, &row(0,0,"pass"), None).unwrap();
        let obs = row(0,1,"fail");
        let first = Reservation::for_save("cancel-save-1").unwrap();
        cancel_request("cancel-save-1".into());
        assert_eq!(commit_attempt(&mut conn,id,&obs,vec![1],&first).unwrap_err(),"cancelled");
        let saved = query_values(&conn,"SELECT summary FROM attempts",[]).unwrap();
        assert_eq!(saved, vec![row(0,0,"pass")]);
        let next = Reservation::for_save("cancel-save-2").unwrap();
        commit_attempt(&mut conn,id,&obs,vec![2],&next).unwrap();
        cancel_request("cancel-save-2".into());
        let saved = query_values(&conn,"SELECT summary FROM attempts ORDER BY rep",[]).unwrap();
        assert_eq!(saved, vec![row(0,0,"pass"),obs]);
    }

    #[test]
    fn endpoints_stay_local() {
        let mut run = quick();
        run["settings"]["extra"] = json!({});
        run["endpoint"] = json!("http://127.0.0.1:8080/v1");
        assert_eq!(metadata(&run, false).unwrap()["endpoint"], run["endpoint"]);
        assert!(metadata(&run, true).unwrap().get("endpoint").is_none());
        run["endpoint"] = json!("http://user:secret@localhost:8000/v1?token=private");
        assert!(metadata(&run, false).unwrap().get("endpoint").is_none());
    }

    #[test]
    fn project_removal_preserves_the_library_and_rejects_stale_writes() {
        let r = quick();
        let run = r["id"].as_str().unwrap();
        let id = Uuid::new_v4().to_string();
        let other = Uuid::new_v4().to_string();
        let p = json!({"id":id,"name":"one","pack":r["pack"],"ids":[run,"ref-r8"],
            "created":1,"updated":4,"mode":r["mode"]});
        let mut conn = memory();
        insert_run(&conn, &r).unwrap();
        insert_attempt(&conn, run, &row(1,0,"pass"), None).unwrap();
        for key in [&id, &other] {
            let mut record = p.clone();
            record["id"] = json!(key);
            conn.execute("INSERT INTO projects VALUES(?1,4,?2)", params![key,record.to_string()]).unwrap();
        }
        assert!(remove_project(&mut conn, &id, 3).is_err());
        remove_project(&mut conn, &id, 4).unwrap();
        assert!(remove_project(&mut conn, &id, 4).is_err());
        assert_eq!(query_values(&conn,"SELECT meta FROM projects",[]).unwrap()[0]["id"], other);
        assert_eq!(user_meta(&conn, run).unwrap(), r);
        let detached: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM detached_runs WHERE run_id='ref-r8')",
            [], |row| row.get(0),
        ).unwrap();
        assert!(detached);
        let s = Inner {
            root: PathBuf::new(), references: vec![],
            reader: Mutex::new(conn), writer: Mutex::new(memory()),
        };
        let counts = all_counts(&s).unwrap();
        assert!(counts[run].detached);
        assert_eq!(counts[run].total, 1);
        let s = Inner { writer: s.reader, reader: s.writer, ..s };
        let mut stale = p;
        stale["ids"] = json!([]);
        assert!(upsert_project(&s, &stale, &"a".repeat(64)).is_err());
    }

    #[test]
    fn projects_reuse_runs_and_count_only_scored_attempts() {
        let reader = memory();
        let first = quick();
        let second = quick();
        let a = first["id"].as_str().unwrap();
        let b = second["id"].as_str().unwrap();
        insert_run(&reader, &first).unwrap();
        insert_run(&reader, &second).unwrap();
        for (idx, rep, status) in [(0,0,"pass"), (0,1,"fail"), (1,0,"limit"), (2,0,"error")] {
            insert_attempt(&reader, a, &row(idx, rep, status), None).unwrap();
        }
        let s = Inner {
            root: PathBuf::new(),
            references: vec![],
            reader: Mutex::new(reader),
            writer: Mutex::new(memory()),
        };
        let mut project = json!({
            "id":Uuid::new_v4().to_string(),"name":"최초","created":1,"updated":2,
            "pack":first["pack"],"ids":[],"mode":first["mode"]
        });
        upsert_project(&s, &project, &"a".repeat(64)).unwrap();
        project["name"] = json!("두 모델 비교");
        project["mode"] = json!({"kind":"standard","count":3,"need":2});
        project["ids"] = json!([b, a]);
        project["updated"] = json!(3);
        upsert_project(&s, &project, &"a".repeat(64)).unwrap();
        let saved = query_values(&s.writer.lock().unwrap(), "SELECT meta FROM projects", []).unwrap();
        assert_eq!(saved, vec![project.clone()]);
        project["ids"] = json!([a, a]);
        assert!(upsert_project(&s, &project, &"a".repeat(64)).is_err());
        project["ids"] = json!(["ref-r8"]);
        assert!(upsert_project(&s, &project, &"a".repeat(64)).is_err());
        project["ids"] = json!([]);
        project["pack"] = json!("b".repeat(64));
        assert!(upsert_project(&s, &project, &"a".repeat(64)).is_err());
        let counts = serde_json::to_value(all_counts(&s).unwrap()).unwrap();
        assert_eq!(counts[a]["total"], 3);
        assert_eq!(counts[a]["byQuestion"][0], 2);
        assert_eq!(counts[a]["byQuestion"][1], 1);
        assert_eq!(counts[a]["byQuestion"][2], 0);
        assert_eq!(counts[a]["correct"][0], 1);
        assert_eq!(counts[b]["total"], 0);
        assert_eq!(counts[b]["correct"].as_array().unwrap().len(), 200);
    }

    #[test]
    fn saved_run_rejects_nested_credentials() {
        let mut meta = quick();
        for extra in [
            json!({"provider":{"headers":{"Authorization":"private"}}}),
            json!({"providers":[{"access_token":"private"}]}),
            json!({"options":{"X-API-Key":"private"}}),
        ] {
            meta["settings"]["extra"] = extra;
            let err = metadata(&meta, false).unwrap_err();
            assert!(!err.contains("private"));
            assert!(!metadata(&meta, true).unwrap().to_string().contains("private"));
        }
        let safe = json!({"chat_template_kwargs":{"enable_thinking":true},"max_completion_tokens":16});
        meta["settings"]["extra"] = safe.clone();
        assert_eq!(metadata(&meta, false).unwrap()["settings"]["extra"], safe);
    }

    #[test]
    fn quick_can_extend_to_standard_and_roundtrip() {
        let mut conn = memory();
        let meta = quick();
        let id = meta["id"].as_str().unwrap();
        insert_run(&conn, &meta).unwrap();
        for rep in 0..3 {
            for idx in 0..200 {
                let obs = observation(&row(idx, rep, "pass"), false, 200).unwrap();
                insert_attempt(&conn, id, &obs, None).unwrap();
            }
        }
        let raw = query_values(
            &conn,
            "SELECT summary FROM attempts WHERE run_id=?1 ORDER BY rep DESC",
            [id],
        )
        .unwrap();
        let record = json!({"format":"truth-benchmark", "version":1, "run":metadata(&meta,true).unwrap(),
            "attempts":shared_attempts(&raw, 200).unwrap()});
        assert!(!record.to_string().contains("private"));
        assert_eq!(record["attempts"][2]["more"]["draft_accepted"], 4);
        assert_eq!(record["attempts"][599]["rep"], 2);
        let copy = import_json(&mut conn, record, &"a".repeat(64), 200).unwrap();
        assert_ne!(copy, id);
        let imported = user_meta(&conn, &copy).unwrap();
        assert_eq!(imported["mode"]["kind"], "quick");
        assert_eq!(imported["imported"], true);
        let n: u64 = conn
            .query_row(
                "SELECT COUNT(*) FROM attempts WHERE run_id=?1",
                [copy],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 600);
    }

    #[test]
    fn only_errors_can_be_replaced_and_no_gaps() {
        let conn = memory();
        let meta = quick();
        let id = meta["id"].as_str().unwrap();
        insert_run(&conn, &meta).unwrap();
        assert!(insert_attempt(&conn, id, &row(1, 1, "pass"), None).is_err());
        insert_attempt(&conn, id, &row(1, 0, "error"), None).unwrap();
        insert_attempt(&conn, id, &row(1, 0, "fail"), None).unwrap();
        assert!(insert_attempt(&conn, id, &row(1, 0, "pass"), None).is_err());
        let saved =
            query_values(&conn, "SELECT summary FROM attempts WHERE run_id=?1", [id]).unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0]["status"], "fail");
    }

    #[test]
    fn import_rejects_bad_pack_sparse_duplicate_and_malformed() {
        let mut conn = memory();
        let pack = "a".repeat(64);
        let mut file = json!({"format":"truth-benchmark","version":1,"run":quick(),"attempts":[row(0,0,"limit")]});
        assert!(import_json(&mut conn, file.clone(), &"b".repeat(64), 200).is_err());
        for bad in [
            row(0, 0, "pass"),
            row(0, 9, "pass"),
            row(0, 4294967295, "pass"),
            row(200, 0, "pass"),
            row(0, 1, "other"),
        ] {
            file["attempts"] = json!([row(0, 0, "limit"), bad]);
            assert!(import_json(&mut conn, file.clone(), &pack, 200).is_err());
        }
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM runs", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
}