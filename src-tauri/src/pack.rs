//! Local, data-only question libraries. Imported rows never reach the Python worker.
use crate::grade::Grader;
use flate2::read::GzDecoder;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::Read,
    path::Path,
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Manager};

type Res<T> = Result<T, String>;
type Pack = Arc<Value>;
const MAX_IMPORT: u64 = 64 * 1024 * 1024;
const MAX_BUILTIN: u64 = 256 * 1024 * 1024;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn limited(reader: impl Read, max: u64) -> Res<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(max + 1).read_to_end(&mut bytes).map_err(err)?;
    if bytes.len() as u64 > max {
        return Err(format!("파일이 {} MiB 제한을 초과합니다.", max >> 20));
    }
    Ok(bytes)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
    name: Option<String>,
    #[serde(alias = "questions")]
    items: Vec<Question>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Question {
    id: Option<String>,
    #[serde(alias = "question")]
    prompt: String,
    title: Option<String>,
    ko: Option<String>,
    en: Option<String>,
    category: Option<String>,
    source: Option<String>,
    seeds: Option<Vec<u32>>,
    grader: Option<String>,
    answer: Value,
    case_sensitive: Option<bool>,
    tolerance: Option<f64>,
}

fn label(field: &str, value: &str) -> Res<()> {
    if value.trim().is_empty() || value.len() > 1024 || value.chars().any(char::is_control) {
        return Err(format!(
            "{field} 값은 1~1,024바이트의 한 줄 문자열이어야 합니다."
        ));
    }
    Ok(())
}

fn numeric(text: &str) -> Option<f64> {
    text.trim().parse::<f64>().ok().filter(|n| n.is_finite())
}

fn normalize(q: Question, idx: usize) -> Res<Value> {
    if q.prompt.trim().is_empty() || q.prompt.contains('\0') {
        return Err("prompt가 비어 있거나 NUL 문자를 포함합니다.".into());
    }
    let id = q.id.unwrap_or_else(|| format!("q-{}", idx + 1));
    let id = id.trim();
    let title = q.title.as_deref().unwrap_or(id);
    let ko = q.ko.as_deref().unwrap_or(title);
    let en = q.en.as_deref().unwrap_or(title);
    let source = q.source.as_deref().unwrap_or(id);
    let category = q.category.as_deref().unwrap_or("Custom");
    for (k, v) in [
        ("id", id),
        ("title", title),
        ("ko", ko),
        ("en", en),
        ("source", source),
        ("category", category),
    ] {
        label(k, v)?;
    }
    let grader = q.grader.as_deref().unwrap_or("exact");
    if !matches!(grader, "exact" | "contains" | "number") {
        return Err("grader는 exact, contains, number 중 하나여야 합니다.".into());
    }
    let tolerance = q.tolerance.unwrap_or(0.0);
    if !tolerance.is_finite() || tolerance < 0.0 || (q.tolerance.is_some() && grader != "number") {
        return Err("tolerance는 number 채점에서만 허용되는 0 이상의 유한수입니다.".into());
    }
    if grader == "number" && q.case_sensitive.is_some() {
        return Err("number 채점에는 case_sensitive를 지정할 수 없습니다.".into());
    }
    let choices = match q.answer {
        Value::Array(values) => values,
        value => vec![value],
    };
    if choices.is_empty() {
        return Err("정답이 하나 이상 필요합니다.".into());
    }
    let mut answers = Vec::with_capacity(choices.len());
    for candidate in choices {
        let value = match candidate {
            Value::String(t) => t.trim().to_string(),
            Value::Number(n) => n.to_string(),
            Value::Bool(v) => v.to_string(),
            _ => {
                return Err("answer에는 문자열, 숫자, 불리언 또는 이들의 배열만 허용합니다.".into())
            }
        };
        if value.is_empty()
            || value.contains('\0')
            || (grader == "number" && numeric(&value).is_none())
        {
            return Err("answer가 비어 있거나 채점 형식과 맞지 않습니다.".into());
        }
        answers.push(value);
    }
    let i = u32::try_from(idx).map_err(err)?;
    let seeds = q
        .seeds
        .unwrap_or_else(|| vec![1000 + i, 2000 + i, 3000 + i]);
    if seeds.is_empty() {
        return Err("seeds에 하나 이상의 시드가 필요합니다.".into());
    }
    Ok(json!({
        "id":id,"prompt":q.prompt,"ko":ko,"en":en,"source":source,"source_id":id,
        "category":category,"seeds":seeds,"custom":true,"grader":grader,
        "case_sensitive":q.case_sensitive.unwrap_or(true),"tolerance":tolerance,"answers":answers
    }))
}

fn parse_file(path: &Path, kind: &str) -> Res<Pack> {
    if !path.is_file() {
        return Err("일반 문제집 파일을 선택하세요.".into());
    }
    let ext = path
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let bytes = limited(File::open(path).map_err(err)?, MAX_IMPORT)?;
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| "UTF-8 파일을 선택하세요.")?
        .trim_start_matches('\u{feff}')
        .trim();
    let doc: Document = match ext.as_str() {
        "jsonl" => {
            let mut items = Vec::new();
            for (i, line) in text.lines().enumerate() {
                if line.trim().is_empty() {
                    continue;
                }
                items.push(
                    serde_json::from_str::<Question>(line)
                        .map_err(|e| format!("JSONL {}행: {e}", i + 1))?,
                );
            }
            Document { name: None, items }
        }
        "json" if text.starts_with('[') => Document {
            name: None,
            items: serde_json::from_str(text).map_err(err)?,
        },
        "json" => serde_json::from_str(text).map_err(err)?,
        _ => return Err("JSON 또는 JSONL 문제집을 선택하세요.".into()),
    };
    if doc.items.is_empty() {
        return Err("문항이 없는 문제집입니다.".into());
    }
    let name = doc.name.unwrap_or_else(|| {
        path.file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Custom")
            .to_string()
    });
    label("name", &name)?;
    let mut ids = HashSet::new();
    let mut items = Vec::with_capacity(doc.items.len());
    for (idx, q) in doc.items.into_iter().enumerate() {
        let row = normalize(q, idx).map_err(|e| format!("{}번 문항: {e}", idx + 1))?;
        if !ids.insert(row["id"].as_str().unwrap_or_default().to_owned()) {
            return Err(format!("{}번 문항의 ID가 앞 문항과 중복됩니다.", idx + 1));
        }
        items.push(row);
    }
    let rows = Value::Array(items);
    let hash = digest(&serde_json::to_vec(&rows).map_err(err)?);
    Ok(Arc::new(
        json!({"kind":kind,"hash":hash,"name":name.trim(),"items":rows}),
    ))
}

fn builtin(app: &AppHandle) -> Res<Pack> {
    let public = crate::bootstrap::public(app);
    let path = if public {
        crate::bootstrap::root(app)?.join("truth200.json.gz")
    } else {
        crate::resource(app, "pack/truth200.json.gz")
    };
    let bytes = limited(File::open(path).map_err(err)?, MAX_BUILTIN)?;
    if !public {
        let checksum = fs::read_to_string(crate::resource(app, "pack/truth200.sha256")).map_err(err)?;
        if digest(&bytes) != checksum.trim() {
            return Err("Truth 200 integrity check failed.".into());
        }
    }
    let data = limited(GzDecoder::new(&bytes[..]), MAX_BUILTIN)?;
    if public && digest(&data) != crate::bootstrap::DATA_SHA {
        return Err("Truth 200 integrity check failed.".into());
    }
    let mut p: Value = serde_json::from_slice(&data).map_err(err)?;
    if p["items"].as_array().map(Vec::len) != Some(200) || p["hash"].as_str().is_none() {
        return Err("Incomplete Truth 200 pack".into());
    }
    p["kind"] = json!("truth200");
    p["name"] = json!("Truth 200");
    Ok(Arc::new(p))
}

fn data_items(p: &Value) -> Res<&Vec<Value>> {
    p["items"]
        .as_array()
        .ok_or_else(|| "저장된 문제집 형식 오류".into())
}
fn pack_id(p: &Value) -> Res<&str> {
    p["hash"]
        .as_str()
        .ok_or_else(|| "문제집 식별자가 없습니다.".into())
}
fn view(p: &Value) -> Res<Value> {
    let mut items = Vec::new();
    for q in data_items(p)? {
        let mut obj = serde_json::Map::new();
        for k in [
            "id",
            "ko",
            "en",
            "category",
            "source",
            "source_id",
            "grader",
            "difficulty",
            "domain",
            "platform",
            "prompt",
            "seeds",
            "custom",
            "case_sensitive",
            "tolerance",
        ] {
            if let Some(v) = q.get(k) {
                obj.insert(k.to_owned(), v.clone());
            }
        }
        items.push(Value::Object(obj));
    }
    Ok(json!({"name":p["name"],"kind":p["kind"],"hash":p["hash"],"items":items}))
}

struct Catalog {
    db: Connection,
    built: Pack,
    active: Pack,
}
#[derive(Default)]
pub(crate) struct Library(Mutex<Option<Catalog>>);

impl Catalog {
    fn open(app: &AppHandle) -> Res<Self> {
        let root = app.path().app_local_data_dir().map_err(err)?;
        fs::create_dir_all(&root).map_err(err)?;
        let db = Connection::open(root.join("question-packs.sqlite3")).map_err(err)?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS packs (
              hash TEXT PRIMARY KEY, name TEXT NOT NULL, count INTEGER NOT NULL, items BLOB NOT NULL
            );
            CREATE TABLE IF NOT EXISTS selection (id INTEGER PRIMARY KEY CHECK(id=1), hash TEXT NOT NULL);")
            .map_err(err)?;
        let built = builtin(app)?;
        let mut catalog = Self {
            db,
            active: built.clone(),
            built,
        };
        let selected = catalog
            .db
            .query_row("SELECT hash FROM selection WHERE id=1", [], |r| {
                r.get::<_, String>(0)
            })
            .optional()
            .map_err(err)?;
        if let Some(hash) = selected {
            if hash != pack_id(&catalog.built)? && catalog.known(&hash)?.is_some() {
                catalog.active = catalog.resolve(Some(&hash))?;
            }
        }
        Ok(catalog)
    }
    fn known(&self, hash: &str) -> Res<Option<usize>> {
        if hash == pack_id(&self.built)? {
            return Ok(Some(data_items(&self.built)?.len()));
        }
        self.db
            .query_row("SELECT count FROM packs WHERE hash=?1", [hash], |r| {
                r.get(0)
            })
            .optional()
            .map_err(err)
    }
    fn resolve(&self, hash: Option<&str>) -> Res<Pack> {
        let Some(hash) = hash else {
            return Ok(self.active.clone());
        };
        if hash == pack_id(&self.active)? {
            return Ok(self.active.clone());
        }
        if hash == pack_id(&self.built)? {
            return Ok(self.built.clone());
        }
        let (name, bytes): (String, Vec<u8>) = self
            .db
            .query_row("SELECT name,items FROM packs WHERE hash=?1", [hash], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()
            .map_err(err)?
            .ok_or("이 기기에서 해당 문제집을 찾을 수 없습니다.")?;
        if digest(&bytes) != hash {
            return Err("저장된 문제집이 손상되었습니다.".into());
        }
        let items: Value = serde_json::from_slice(&bytes).map_err(err)?;
        Ok(Arc::new(
            json!({"name":name,"hash":hash,"kind":"custom","items":items}),
        ))
    }
    fn activate(&mut self, p: Pack, imported: bool) -> Res<Value> {
        let hash = pack_id(&p)?;
        let tx = self.db.transaction().map_err(err)?;
        if imported {
            let items = data_items(&p)?;
            tx.execute(
                "INSERT INTO packs(hash,name,count,items) VALUES (?1,?2,?3,?4)",
                params![
                    hash,
                    p["name"].as_str(),
                    items.len(),
                    serde_json::to_vec(items).map_err(err)?
                ],
            )
            .map_err(err)?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO selection(id,hash) VALUES(1,?1)",
            [hash],
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        self.active = p;
        view(&self.active)
    }
    fn list(&self) -> Res<Vec<Value>> {
        let current = pack_id(&self.active)?;
        let first = &self.built;
        let mut out = vec![
            json!({"hash":first["hash"],"name":first["name"],"kind":first["kind"],
            "count":data_items(first)?.len(),"active":current == pack_id(first)?}),
        ];
        let mut stmt = self
            .db
            .prepare("SELECT hash,name,count FROM packs ORDER BY rowid DESC")
            .map_err(err)?;
        let mut rows = stmt.query([]).map_err(err)?;
        while let Some(row) = rows.next().map_err(err)? {
            let key: String = row.get(0).map_err(err)?;
            if key == pack_id(first)? {
                continue;
            }
            out.push(json!({"hash":key,"name":row.get::<_,String>(1).map_err(err)?,
                "count":row.get::<_,usize>(2).map_err(err)?,"kind":"custom","active":current == key}));
        }
        Ok(out)
    }
}

fn catalog<T>(app: &AppHandle, f: impl FnOnce(&mut Catalog) -> Res<T>) -> Res<T> {
    let state = app.state::<Grader>();
    let mut guard = state
        .packs
        .0
        .lock()
        .map_err(|_| "문제집을 열 수 없습니다.")?;
    if guard.is_none() {
        *guard = Some(Catalog::open(app)?);
    }
    f(guard.as_mut().ok_or("문제집을 열 수 없습니다.")?)
}
pub fn count(app: &AppHandle, hash: &str) -> Res<usize> {
    catalog(app, |lib| {
        lib.known(hash)?
            .ok_or_else(|| "알 수 없는 문제집입니다.".into())
    })
}
pub(crate) fn resolve(app: &AppHandle, hash: Option<&str>) -> Res<Pack> {
    catalog(app, |lib| lib.resolve(hash))
}
pub(crate) fn get(app: &AppHandle, hash: Option<&str>) -> Res<Value> {
    let pack = resolve(app, hash)?;
    view(&pack)
}

#[tauri::command]
pub async fn list_packs(app: AppHandle) -> Res<Vec<Value>> {
    tauri::async_runtime::spawn_blocking(move || catalog(&app, |lib| lib.list()))
        .await
        .map_err(err)?
}
#[tauri::command]
pub async fn select_pack(app: AppHandle, hash: String) -> Res<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        catalog(&app, |lib| {
            let p = lib.resolve(Some(&hash))?;
            lib.activate(p, false)
        })
    })
    .await
    .map_err(err)?
}
#[tauri::command]
pub async fn import_pack(app: AppHandle) -> Res<Option<Value>> {
    let file = rfd::AsyncFileDialog::new()
        .add_filter("JSON / JSONL", &["json", "jsonl"])
        .pick_file()
        .await;
    let Some(file) = file else {
        return Ok(None);
    };
    let path = file.path().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        let incoming = parse_file(&path, "custom")?;
        catalog(&app, |lib| {
            let hash = pack_id(&incoming)?;
            if lib.known(hash)?.is_some() {
                let old = lib.resolve(Some(hash))?;
                lib.activate(old, false)
            } else {
                lib.activate(incoming, true)
            }
        })
        .map(Some)
    })
    .await
    .map_err(err)?
}

pub(crate) fn score(q: &Value, answer: &str) -> Res<Value> {
    let grader = q["grader"].as_str().ok_or("채점 방식 누락")?;
    let sensitive = q["case_sensitive"].as_bool().ok_or("대소문자 설정 누락")?;
    let tolerance = q["tolerance"].as_f64().ok_or("오차 범위 누락")?;
    let values = q["answers"].as_array().ok_or("정답 누락")?;
    let normalize = |s: &str| {
        if sensitive {
            s.trim().to_string()
        } else {
            s.trim().to_lowercase()
        }
    };
    let actual = normalize(answer);
    let mut correct = false;
    for value in values {
        let expected = value.as_str().ok_or("정답 형식 오류")?;
        correct = match grader {
            "exact" => actual == normalize(expected),
            "contains" => actual.contains(normalize(expected).as_str()),
            "number" => numeric(&actual)
                .zip(numeric(expected))
                .is_some_and(|(a, b)| (a - b).abs() <= tolerance),
            _ => return Err("지원하지 않는 채점 방식입니다.".into()),
        };
        if correct {
            break;
        }
    }
    let (ko, en) = match grader {
        "number" => (
            format!("숫자 전체 비교, 허용 절대 오차 {tolerance}"),
            format!("Numeric response, absolute tolerance {tolerance}"),
        ),
        "contains" => (
            "지정 문자열 포함".to_string(),
            "Contains a listed answer".to_string(),
        ),
        _ => (
            "전체 문자열 일치".to_string(),
            "Exact text match".to_string(),
        ),
    };
    let reason = if grader == "number" {
        String::new()
    } else if sensitive {
        " · 대소문자 구분".into()
    } else {
        " · 대소문자 무시".into()
    };
    Ok(
        json!({"correct":correct,"note":format!("{ko}{reason} · {}", if correct {"통과"} else {"불일치"}),
        "note_en":format!("{en} · {}", if correct {"pass"} else {"fail"})}),
    )
}