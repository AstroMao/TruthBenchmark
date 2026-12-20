//! Public installers contain the recipe only. Keep prepared files out of the application directory.
use serde_json::Value;
use std::{path::PathBuf, process::Stdio};
use tauri::{ipc::Channel, AppHandle, Manager};
use tokio::{io::{AsyncBufReadExt, BufReader}, process::Command, sync::Mutex};

type Res<T> = Result<T, String>;
static PREPARING: Mutex<()> = Mutex::const_new(());
pub(crate) const DATA_SHA: &str = "56a51aeed719710b329fe33ea38bea24123b96c787acb05517b3041f27077aa3";
fn err(e: impl std::fmt::Display) -> String { e.to_string() }

pub(crate) fn public(app: &AppHandle) -> bool {
    app.config().identifier == "io.bairedon.truthbench.public"
}
pub(crate) fn root(app: &AppHandle) -> Res<PathBuf> {
    Ok(app.path().app_local_data_dir().map_err(err)?.join("Truth200-v1"))
}
pub(crate) fn grader(app: &AppHandle) -> Res<PathBuf> {
    if public(app) { Ok(root(app)?.join("grader")) } else { Ok(crate::resource(app, "grader")) }
}

#[tauri::command]
pub fn public_build(app: AppHandle) -> bool { public(&app) }

#[tauri::command]
pub async fn public_setup(app: AppHandle) -> Res<bool> {
    if !public(&app) { return Ok(false); }
    let dir = root(&app)?;
    Ok(!["truth200.json.gz","grader/runtime.sha256","grader/python.exe","grader/worker.py",
        "grader/wasi/python.wasm","grader/wasi/lib/python313.zip","grader/wasmtime/win32-x86_64/_wasmtime.dll",
        "grader/lm_eval/tasks/ifeval/utils.py","grader/nltk_data/tokenizers/punkt_tab/english/ortho_context.tab"]
        .iter().all(|name|dir.join(name).is_file()))
}

#[tauri::command]
pub async fn prepare_truth(app: AppHandle, from_file: bool, events: Channel<Value>) -> Res<bool> {
    if !public(&app) { return Err("Only available in the public installer".into()); }
    let _exclusive = PREPARING.try_lock().map_err(|_| "Setup already in progress")?;
    let home = crate::resource(&app, "bootstrap");
    let mut cmd = Command::new(home.join("python.exe"));
    cmd.current_dir(&home).args(["-I","-B","-X","utf8","-u","bootstrap.py"]).arg(root(&app)?)
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    if from_file {
        let Some(picked) = rfd::AsyncFileDialog::new()
            .add_filter("Truth 200", &["json", "gz"]).pick_file().await else {return Ok(false)};
        cmd.arg(picked.path());
    }
    let mut child = cmd.spawn().map_err(err)?;
    let mut lines = BufReader::new(child.stdout.take().ok_or("No setup output")?).lines();
    let mut failed = None;
    while let Some(line) = lines.next_line().await.map_err(err)? {
        let ev: Value = serde_json::from_str(&line).map_err(err)?;
        if ev["step"].as_i64() == Some(-1) {
            failed = ev["detail"].as_str().map(str::to_owned);
        } else {
            events.send(ev).map_err(err)?;
        }
    }
    let result = child.wait().await.map_err(err)?;
    if let Some(reason) = failed { return Err(reason); }
    if !result.success() || public_setup(app).await? {
        return Err("Truth 200 setup did not finish".into());
    }
    Ok(true)
}