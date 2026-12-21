//! GitHub owns the device flow and persists the credential. The WebView receives
//! only the short-lived device code and the public account name.
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tauri::Emitter;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    sync::Mutex,
    time::timeout,
};

// Official github.com/cli/cli release. Pin the archive and extracted binary
// separately, including on future launches. No admin rights or PATH edits.
const URL: &str =
    "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_windows_amd64.zip";
const ZIP_SHA: &str = "fbf16c540c4c167fd0b55da15e52cd62ee47a36bdb54e3092583699eff301ef7";
const EXE_SHA: &str = "0f91a3524706cd8dd4842ba269d972952683e5380dbf73c86330195e7a6e8cab";
const ZIP_SIZE: usize = 15_420_133;
const EXE_SIZE: u64 = 42_445_624;
const DEVICE: &str = "https://github.com/login/device";
const PREPARE: &str = "Could not prepare GitHub CLI. Check the network or install GitHub CLI.";
const LOGIN: &str = "GitHub sign-in failed or was cancelled. Please retry.";
static SIGN_IN: Mutex<()> = Mutex::const_new(());

fn cache_path() -> Result<PathBuf, String> {
    Ok(PathBuf::from(env::var_os("LOCALAPPDATA").ok_or(PREPARE)?)
        .join("TruthBenchmark/Tools/gh-2.108.0/gh.exe"))
}
fn verified(path: &Path) -> bool {
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    if !file
        .metadata()
        .is_ok_and(|m| m.is_file() && m.len() == EXE_SIZE)
    {
        return false;
    }
    let mut hash = Sha256::new();
    let mut block = vec![0; 256 * 1024];
    loop {
        match file.read(&mut block) {
            Ok(0) => return format!("{:x}", hash.finalize()) == EXE_SHA,
            Ok(n) => hash.update(&block[..n]),
            Err(_) => return false,
        }
    }
}
pub fn gh_path() -> Result<PathBuf, String> {
    if let Some(dir) = env::var_os("ProgramFiles") {
        let sys = PathBuf::from(dir).join("GitHub CLI/gh.exe");
        if sys.is_file() {
            return Ok(sys);
        }
    }
    if let Ok(exe) = env::current_exe() {
        let bundled = exe.with_file_name("gh.exe");
        if verified(&bundled) {
            return Ok(bundled);
        }
    }
    let path = cache_path()?;
    if verified(&path) {
        Ok(path)
    } else {
        Err("Connect GitHub in Settings.".into())
    }
}
fn system_tool(relative: &str) -> Result<PathBuf, String> {
    Ok(PathBuf::from(env::var_os("SystemRoot").ok_or(PREPARE)?)
        .join("System32")
        .join(relative))
}
fn extract(bytes: Vec<u8>) -> Result<PathBuf, String> {
    if bytes.len() != ZIP_SIZE || format!("{:x}", Sha256::digest(&bytes)) != ZIP_SHA {
        return Err("GitHub CLI archive verification failed.".into());
    }
    let dest = cache_path()?;
    let dir = dest.parent().ok_or(PREPARE)?;
    fs::create_dir_all(dir).map_err(|_| PREPARE)?;
    // Windows' ZipArchive reads only these two entries from the verified ZIP.
    // No script interpolation, no archive-provided destination paths.
    let script = r#"
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression
$stream=New-Object IO.MemoryStream
[Console]::OpenStandardInput().CopyTo($stream)
$stream.Position=0
$zip=[IO.Compression.ZipArchive]::new($stream,[IO.Compression.ZipArchiveMode]::Read)
$zip.GetEntry('bin/gh.exe').Open().CopyTo([Console]::OpenStandardOutput())
$zip.GetEntry('LICENSE').Open().CopyTo([Console]::OpenStandardOutput())
$zip.Dispose()
"#;
    let mut cmd = std::process::Command::new(system_tool("WindowsPowerShell/v1.0/powershell.exe")?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            script,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| PREPARE)?;
    let sent = child.stdin.take().ok_or(PREPARE)?.write_all(&bytes);
    let result = child.wait_with_output().map_err(|_| PREPARE)?;
    if sent.is_err() || !result.status.success() || result.stdout.len() != EXE_SIZE as usize + 1089
    {
        return Err(PREPARE.into());
    }
    let (exe, license) = result.stdout.split_at(EXE_SIZE as usize);
    if format!("{:x}", Sha256::digest(exe)) != EXE_SHA {
        return Err("GitHub CLI verification failed.".into());
    }
    let tmp = dir.join(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut f = fs::File::create_new(&tmp).map_err(|_| PREPARE)?;
    let saved = f.write_all(exe);
    drop(f);
    if saved.is_err()
        || fs::write(dir.join("LICENSE"), license).is_err()
        || fs::rename(&tmp, &dest).is_err()
    {
        let _ = fs::remove_file(&tmp);
        if !verified(&dest) {
            return Err(PREPARE.into());
        }
    }
    Ok(dest)
}
async fn prepare() -> Result<PathBuf, String> {
    if let Ok(path) = tokio::task::spawn_blocking(gh_path)
        .await
        .map_err(|_| PREPARE)?
    {
        return Ok(path);
    }
    let mut response = reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(120))
        .user_agent("TruthBenchmark")
        .build()
        .map_err(|_| PREPARE)?
        .get(URL)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| PREPARE)?;
    let mut bytes = Vec::with_capacity(ZIP_SIZE);
    while let Some(b) = response.chunk().await.map_err(|_| PREPARE)? {
        if bytes.len() + b.len() > ZIP_SIZE {
            return Err(PREPARE.into());
        }
        bytes.extend_from_slice(&b);
    }
    tokio::task::spawn_blocking(move || extract(bytes))
        .await
        .map_err(|_| PREPARE)?
}
fn hidden(path: &Path) -> Command {
    let mut cmd = Command::new(path);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env_remove("GH_TOKEN")
        .env_remove("GITHUB_TOKEN")
        .env_remove("GH_DEBUG")
        .env_remove("GH_FORCE_TTY")
        .env("NO_COLOR", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GH_PROMPT_DISABLED", "1")
        .kill_on_drop(true);
    cmd
}
fn account_info(headers_and_login: &str) -> Option<String> {
    let user = headers_and_login.lines().last()?.trim();
    if user.is_empty()
        || user.len() > 39
        || !user.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
    {
        return None;
    }
    if let Some(scopes) = headers_and_login
        .lines()
        .filter_map(|s| s.split_once(':'))
        .find_map(|(k, v)| k.eq_ignore_ascii_case("x-oauth-scopes").then_some(v))
    {
        let mut scopes = scopes.split(',').map(str::trim);
        if !scopes.clone().any(|s| s == "gist")
            || !scopes.any(|s| matches!(s, "repo" | "public_repo"))
        {
            return None;
        }
    }
    Some(user.to_string())
}
async fn account(path: &Path) -> Option<String> {
    let output = timeout(
        Duration::from_secs(15),
        hidden(path)
            .args([
                "api",
                "--hostname",
                "github.com",
                "user",
                "--include",
                "--jq",
                ".login",
            ])
            .stdout(Stdio::piped())
            .output(),
    )
    .await
    .ok()?
    .ok()?;
    if !output.status.success() {
        return None;
    }
    account_info(std::str::from_utf8(&output.stdout).ok()?)
}
fn device_code(line: &str) -> Option<&str> {
    let (_, raw) = line.split_once("one-time code:")?;
    let code = raw.trim();
    (code.len() == 9
        && code.bytes().enumerate().all(|(i, b)| {
            if i == 4 {
                b == b'-'
            } else {
                b.is_ascii_uppercase() || b.is_ascii_digit()
            }
        }))
    .then_some(code)
}
async fn authorize(app: &tauri::AppHandle, path: &Path) -> Result<(), String> {
    // With a pipe instead of a TTY, gh prints the device code but does not
    // open a browser. Only launch the fixed GitHub URL, never CLI output.
    let mut child = hidden(path)
        .args([
            "auth",
            "login",
            "--hostname",
            "github.com",
            "--web",
            "--skip-ssh-key",
            "--scopes",
            "gist,public_repo",
        ])
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| LOGIN)?;
    let mut lines = BufReader::new(child.stderr.take().ok_or(LOGIN)?).lines();
    let mut shown = false;
    while let Some(line) = lines.next_line().await.map_err(|_| LOGIN)? {
        if let Some(code) = device_code(&line).filter(|_| !shown) {
            app.emit_to("main", "community-login-code", code)
                .map_err(|_| LOGIN)?;
            shown = true;
            let mut browser = hidden(&system_tool("rundll32.exe")?);
            browser
                .kill_on_drop(false)
                .args(["url.dll,FileProtocolHandler", DEVICE]);
            let _ = browser.spawn();
        }
    }
    if !child.wait().await.map_err(|_| LOGIN)?.success() {
        return Err(LOGIN.into());
    }
    Ok(())
}
#[tauri::command]
pub async fn community_login(app: tauri::AppHandle) -> Result<String, String> {
    let _guard = SIGN_IN
        .try_lock()
        .map_err(|_| "GitHub sign-in already in progress.")?;
    let path = prepare().await?;
    if let Some(name) = account(&path).await {
        return Ok(name);
    }
    timeout(Duration::from_secs(900), authorize(&app, &path))
        .await
        .map_err(|_| "GitHub sign-in expired.")??;
    account(&path).await.ok_or_else(|| LOGIN.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn device_event_only_contains_the_user_code() {
        assert_eq!(
            device_code("! First copy your one-time code: ABCD-23EF\r"),
            Some("ABCD-23EF")
        );
        for line in [
            "debug: ABCD-23EF",
            "one-time code: ABCD-23EF trailing",
            "one-time code: https://example.com",
            "one-time code: abcde",
        ] {
            assert!(device_code(line).is_none())
        }
    }
    #[test]
    fn account_requires_public_issue_and_gist_grants() {
        assert_eq!(
            account_info(
                "HTTP/2.0 200 OK\r\nX-OAuth-Scopes: read:org, repo, gist\r\n\r\nexample-user\n"
            )
            .as_deref(),
            Some("example-user")
        );
        assert!(account_info("x-oauth-scopes: gist\n\nexample").is_none());
        assert!(account_info("x-oauth-scopes: public_repo\n\nexample").is_none());
        assert!(account_info("{\"message\":\"unauthorized\"}").is_none());
    }
    #[test]
    fn invalid_archive_is_rejected_before_install() {
        assert!(extract(vec![]).is_err());
    }
}
