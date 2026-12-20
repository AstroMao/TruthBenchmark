use serde_json::{json, Value};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tauri::State;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::Mutex,
};
type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
struct Process {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}
impl Process {
    fn new(dir: &PathBuf) -> Result<Self> {
        let mut cmd = Command::new(dir.join("python.exe"));
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let mut child = cmd
            .current_dir(dir)
            .args(["-I", "-u", "worker.py"])
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(err)?;
        let input = child.stdin.take().ok_or("No grader input")?;
        let output = BufReader::new(child.stdout.take().ok_or("No grader output")?);
        Ok(Self {
            child,
            input,
            output,
        })
    }
    async fn send(&mut self, msg: &[u8]) -> Result<Value> {
        self.input.write_all(msg).await.map_err(err)?;
        self.input.write_all(b"\n").await.map_err(err)?;
        self.input.flush().await.map_err(err)?;
        let mut line = String::new();
        if self.output.read_line(&mut line).await.map_err(err)? == 0 {
            return Err("Scoring worker exited".into());
        }
        let v: Value = serde_json::from_str(&line).map_err(err)?;
        if let Some(error) = v["error"].as_str() {
            return Err(error.into());
        }
        if !v["correct"].is_boolean() {
            return Err("Invalid grading response".into());
        }
        Ok(v)
    }
}
#[derive(Default)]
pub struct Grader {
    child: Mutex<Option<Process>>,
    pub(crate) packs: crate::pack::Library,
}

#[tauri::command]
pub async fn get_pack(
    app: tauri::AppHandle,
    _state: State<'_, Grader>,
    hash: Option<String>,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || crate::pack::get(&app, hash.as_deref()))
        .await
        .map_err(err)?
}

enum Grade {
    Native(Value),
    Worker(Vec<u8>),
}

#[tauri::command]
pub async fn grade_answer(
    app: tauri::AppHandle,
    state: State<'_, Grader>,
    idx: usize,
    answer: String,
    pack: Option<String>,
) -> Result<Value> {
    let context = app.clone();
    let task = tauri::async_runtime::spawn_blocking(move || -> Result<Grade> {
        let p = crate::pack::resolve(&context, pack.as_deref())?;
        let q = p["items"].get(idx).ok_or("Unknown question")?;
        if p["kind"] == "truth200" {
            let msg = serde_json::to_vec(&json!({"item":q,"answer":answer})).map_err(err)?;
            Ok(Grade::Worker(msg))
        } else {
            crate::pack::score(q, &answer).map(Grade::Native)
        }
    })
    .await
    .map_err(err)??;
    let msg = match task {
        Grade::Native(grade) => return Ok(grade),
        Grade::Worker(msg) => msg,
    };
    let mut slot = state.child.lock().await;
    if slot.is_none() {
        *slot = Some(Process::new(&crate::bootstrap::grader(&app)?)?);
    }
    let worker = slot.as_mut().ok_or("Grading worker unavailable")?;
    let res = tokio::time::timeout(Duration::from_secs(650), worker.send(&msg))
        .await
        .unwrap_or_else(|_| Err("Grader timed out".into()));
    if res.is_err() {
        let _ = worker.child.kill().await;
        *slot = None;
    }
    res
}