use serde_json::{json, Value};
use sha2::{Digest, Sha256};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::{
    fs,
    io::{Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::Manager;
type R = Result<Value, String>;
static ENABLED: AtomicBool = AtomicBool::new(false);
pub fn enabled() -> bool { ENABLED.load(Ordering::SeqCst) }
fn hidden(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd
}
fn stamp(p: &std::path::Path, m: &fs::Metadata) -> Result<String, String> {
    let ns = m
        .modified()
        .map_err(|_| "Modification time unavailable")?
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "Invalid timestamp")?
        .as_nanos();
    Ok(format!(
        "{:x}",
        Sha256::digest(format!("{:?}:{}:{}", p, m.len(), ns).as_bytes())
    ))
}
#[tauri::command]
pub async fn community_unchanged(app: tauri::AppHandle, sha: String) -> Result<bool, String> {
    if !hex(&sha, 64) {
        return Err("Invalid file ID".into());
    }
    let file = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "Storage")?
        .join("fingerprints")
        .join(format!("{sha}.json"));
    tauri::async_runtime::spawn_blocking(move || {
        let entries: Vec<(PathBuf, String)> =
            serde_json::from_slice(&fs::read(file).map_err(|_| "Re-select the model or engine")?)
                .map_err(|_| "Fingerprint cache")?;
        for (p, s) in entries {
            if stamp(&p, &fs::metadata(&p).map_err(|_| "File missing")?)? != s {
                return Ok(false);
            }
        }
        Ok(true)
    })
    .await
    .map_err(|_| "File check")?
}
fn gh(method: &str, path: &str, data: Value) -> R {
    let exe = crate::github_login::gh_path()?;
    let mut cmd = Command::new(exe);
    hidden(&mut cmd)
        .args(["api", "--hostname", "github.com", "-X", method, path])
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env_remove("GH_TOKEN")
        .env_remove("GITHUB_TOKEN");
    if !data.is_null() {
        cmd.args(["--input", "-"]);
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Install GitHub CLI, then run gh auth login")?;
    if !data.is_null() {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(data.to_string().as_bytes())
            .map_err(|_| "GitHub request interrupted")?
    }
    let output = child.wait_with_output().map_err(|_| "GitHub offline")?;
    if !output.status.success() {
        return Err(
            "GitHub request failed. Check network and gh auth status (gist, public_repo).".into(),
        );
    }
    serde_json::from_slice(&output.stdout).map_err(|_| "Invalid GitHub response".into())
}
fn answer_files(extra: &str) -> Result<serde_json::Map<String, Value>, String> {
    if extra.is_empty() || extra.len() > 9_000_000 || !extra.is_ascii() {
        return Err("Invalid answer attachment".into());
    }
    let mut files=serde_json::Map::new();
    for (i,chunk) in extra.as_bytes().chunks(750000).enumerate() {
        files.insert(format!("answers-{i:02}.txt"), json!({"content":std::str::from_utf8(chunk).map_err(|e| e.to_string())?}));
    }
    files.insert("answers.sha256".into(),json!({"content":format!("{:x}",Sha256::digest(extra.as_bytes()))}));
    Ok(files)
}

fn hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}
#[tauri::command]
pub fn community_enabled(enabled: bool) {
    ENABLED.store(enabled, Ordering::SeqCst)
}
#[tauri::command]
pub async fn community_github(action: String, payload: Value) -> R {
    tauri::async_runtime::spawn_blocking(move||{
 if action=="account"{return Ok(gh("GET","user",Value::Null)?["login"].clone())}
 if !ENABLED.load(Ordering::SeqCst){return Err("Sharing disabled".into())}
 let id=payload["gist"].as_str().unwrap_or("");
 let sha=payload["sha"].as_str().unwrap_or("");
 let data=payload["data"].as_str().unwrap_or("");
 let extra=payload["extra"].as_str().unwrap_or("");
 match action.as_str(){
 "begin" if data.len()<8192=>{
 let header:Value=serde_json::from_str(data).map_err(|_|"Invalid header")?;
 if header["pack"]!="12993ba9c675d81cc15a88d91929643b6ba5aabfd8d36a09722a7da14ba95c02"||header["schema"]!=1{return Err("Invalid pack".into())}
 let r=gh("POST","gists",json!({"public":true,"description":"Truth Benchmark · session","files":{"start.json":{"content":data}}}))?;
 Ok(json!({"gist":r["id"],"user":r["owner"]["login"]}))
 },
 "append_answers" if hex(id,32)&&hex(sha,64)=>{
    let n=payload["issue"].as_u64().ok_or("Missing issue")?;
    let path=format!("repos/yunjingyu/TruthBenchmark-Results/issues/{n}");
    let issue=gh("GET",&path,Value::Null)?;
    let reference:Value=serde_json::from_str(issue["body"].as_str().ok_or("Missing reference")?).map_err(|e| e.to_string())?;
    let me=gh("GET","user",Value::Null)?;
    if issue["state"]!="open" || issue["title"]!=format!("Run {id}") || me["id"].is_null() ||
        me["id"]!=issue["user"]["id"] || reference["gist"]!=id || reference["sha"]!=sha ||
        reference["rev"]!=payload["rev"] {return Err("Submission changed".into())}
    let gist=gh("GET",&format!("gists/{id}"),Value::Null)?;
    let header:Value=serde_json::from_str(gist["files"]["start.json"]["content"].as_str().ok_or("Missing header")?).map_err(|e| e.to_string())?;
    if gist["public"]!=true || gist["owner"]["id"]!=me["id"] || header["legacy"]!=true ||
        header["pack"]!="12993ba9c675d81cc15a88d91929643b6ba5aabfd8d36a09722a7da14ba95c02" {return Err("Not an owned legacy submission".into())}
    let files=answer_files(extra)?;
    if !ENABLED.load(Ordering::SeqCst){return Err("Upload paused".into())}
    // A retry after a failed issue edit may reuse the identical attachment.
    let latest=if gist["history"][0]["version"]==reference["rev"] {
        gh("PATCH",&format!("gists/{id}"),json!({"files":files}))?
    }else if gist["files"]["answers.sha256"]["content"]==files["answers.sha256"]["content"] {
        gist
    }else{return Err("Gist changed".into())};
    let latest=if latest["history"][0]["version"].is_string(){latest}else{gh("GET",&format!("gists/{id}"),Value::Null)?};
    let rev=latest["history"][0]["version"].as_str().ok_or("Missing revision")?;
    if !hex(rev,40){return Err("Invalid revision".into())}
    gh("PATCH",&path,json!({"body":json!({"gist":id,"sha":sha,"rev":rev}).to_string()}))?;
    Ok(json!(n))
 },
 "finish" if hex(id,32)&&hex(sha,64)&&data.len()<=9_000_000&&format!("{:x}",Sha256::digest(data.as_bytes()))==sha=>{
 let mut files=if extra.is_empty(){serde_json::Map::new()}else{answer_files(extra)?};
 if !data.is_ascii(){return Err("Encoding error".into())}
 for (i,b) in data.as_bytes().chunks(750000).enumerate(){
 files.insert(format!("run-{i:02}.txt"),json!({"content":std::str::from_utf8(b).unwrap()}));
 }
 let r=gh("PATCH",&format!("gists/{id}"),json!({"files":files}))?;
 let r=if r["history"][0]["version"].is_string(){r}else{gh("GET",&format!("gists/{id}"),Value::Null)?};
 let rev=r["history"][0]["version"].as_str().ok_or("No revision")?;
 if !hex(rev,40)||!ENABLED.load(Ordering::SeqCst){return Err("Upload paused".into())}
 let issue=gh("POST","repos/yunjingyu/TruthBenchmark-Results/issues",json!({"title":format!("Run {}",id),"body":json!({"gist":id,"sha":sha,"rev":rev}).to_string()}))?;
 Ok(issue["number"].clone())
 },
 _=>Err("Invalid request".into())
 }
 }).await.map_err(|_|"GitHub client failed")?
}
#[tauri::command]
pub async fn community_read(resource: String) -> R {
    let url = if resource == "rankings" {
        "https://yunjingyu.github.io/TruthBenchmark-Results/index.json".to_string()
    } else {
        let (id, rev) = resource.split_once('/').ok_or("Invalid reference")?;
        if !hex(id, 32) || !hex(rev, 40) {
            return Err("Invalid reference".into());
        }
        format!("https://api.github.com/gists/{id}/{rev}")
    };
    let mut r = reqwest::Client::builder()
        .user_agent("TruthBenchmark")
        .timeout(std::time::Duration::from_secs(35))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Client")?
        .get(url)
        .send()
        .await
        .map_err(|_| "Offline")?;
    if r.status() != 200 {
        return Err(format!("GitHub HTTP {}", r.status()));
    }
    let mut bytes = Vec::new();
    while let Some(b) = r.chunk().await.map_err(|_| "Read failed")? {
        if bytes.len() + b.len() > 16_000_000 {
            return Err("Data too large".into());
        }
        bytes.extend_from_slice(&b)
    }
    serde_json::from_slice(&bytes).map_err(|_| "Invalid JSON".into())
}
#[tauri::command]
pub async fn community_file(app: tauri::AppHandle, engine: bool) -> R {
    let dialog = rfd::AsyncFileDialog::new();
    let paths = if engine {
        dialog
            .add_filter("Engine", &["exe", "dll"])
            .pick_file()
            .await
            .map(|v| vec![v])
    } else {
        dialog
            .add_filter(
                "Model",
                &[
                    "gguf",
                    "basalt",
                    "safetensors",
                    "bin",
                    "ggml",
                    "onnx",
                    "pt",
                    "pth",
                    "mlx",
                ],
            )
            .pick_files()
            .await
    };
    let Some(list) = paths else {
        return Ok(Value::Null);
    };
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "Storage")?
        .join("fingerprints");
    let paths = list.iter().map(|h| h.path().to_owned()).collect();
    tauri::async_runtime::spawn_blocking(move || fingerprint(&root, paths))
        .await.map_err(|_|"Hash failed")?
}
pub fn fingerprint(root: &std::path::Path, paths: Vec<PathBuf>) -> R {
        if paths.is_empty(){return Err("No files".into())}
        fs::create_dir_all(root).map_err(|_| "Storage")?;
        let mut parts = Vec::new();
        let mut total = 0u64;
        let mut files = Vec::new();
        for path in &paths {
            let p = path.as_path();
            let mut f = fs::File::open(p).map_err(|_| "Cannot open file")?;
            let m = f.metadata().map_err(|_| "Metadata")?;
            if !m.is_file() || m.len() == 0 {
                return Err("Invalid model file".into());
            }
            let key = stamp(p, &m)?;
            files.push((p.to_path_buf(), key.clone()));
            let cache = root.join(key);
            let mut hash = fs::read_to_string(&cache).unwrap_or_default();
            if !hex(&hash, 64) {
                let mut hasher = Sha256::new();
                let mut buf = vec![0; 4 * 1024 * 1024];
                loop {
                    let n = f.read(&mut buf).map_err(|_| "File read")?;
                    if n == 0 {
                        break;
                    }
                    hasher.update(&buf[..n]);
                }
                let after = f.metadata().map_err(|_| "Metadata")?;
                if after.len() != m.len() || after.modified().ok() != m.modified().ok() {
                    return Err("File changed during hashing".into());
                }
                hash = format!("{:x}", hasher.finalize());
                let _ = fs::write(cache, &hash);
            }
            total += m.len();
            parts.push(hash);
        }
        parts.sort();
        let sha = if parts.len() == 1 {
            parts[0].clone()
        } else {
            format!("{:x}", Sha256::digest(parts.join("\n").as_bytes()))
        };
        fs::write(
            root.join(format!("{sha}.json")),
            serde_json::to_vec(&files).map_err(|_| "File index")?,
        )
        .map_err(|_| "File index")?;
        Ok(json!({"sha":sha,"bytes":total,"parts":parts.len()}))
}
#[tauri::command]
pub async fn community_hardware() -> R {
    tauri::async_runtime::spawn_blocking(||{
 let root=PathBuf::from(std::env::var_os("SystemRoot").ok_or("Windows required")?).join("System32");
 let o=hidden(&mut Command::new(root.join("WindowsPowerShell/v1.0/powershell.exe"))).args(["-NoProfile","-NonInteractive","-Command",r#"[Console]::OutputEncoding=[Text.Encoding]::UTF8;@{cpu=(Get-CimInstance Win32_Processor|Select-Object -First 1).Name;ram=(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory;os=(Get-CimInstance Win32_OperatingSystem).Caption;gpu=@(Get-CimInstance Win32_VideoController|ForEach-Object {$_.Name})}|ConvertTo-Json -Compress"#]).output().map_err(|_|"Hardware query failed")?;
 let mut info:Value=serde_json::from_slice(&o.stdout).map_err(|_|"Hardware unavailable")?;
 if let Ok(out)=hidden(&mut Command::new(root.join("nvidia-smi.exe"))).args(["--query-gpu=name,memory.total,driver_version,pcie.link.gen.current,pcie.link.width.current","--format=csv,noheader,nounits"]).output(){
 if out.status.success(){info["gpu"]=json!(String::from_utf8_lossy(&out.stdout).lines().collect::<Vec<_>>())}
 }
 Ok(info)
 }).await.map_err(|_|"Hardware")?
}
