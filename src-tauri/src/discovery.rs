//! User-authorized discovery only. Model files come from a local serving process,
//! never from /models or /props. Do not return paths, argv, device IDs or keys.
use crate::{community, runner};
use reqwest::Url;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::Manager;

fn local(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "[::1]"))
        || url
            .host_str()
            .and_then(|s| s.parse::<std::net::Ipv4Addr>().ok())
            .is_some_and(|a| a.is_loopback())
}

fn public_name(id: &str) -> String {
    let s = id.trim();
    let id = s.rsplit('/').next().unwrap_or_default();
    let lc = s.to_ascii_lowercase();
    if s.starts_with('/')
        || s.contains('\\')
        || s.contains(":/")
        || s.matches('/').count() > 1
        || s.contains("..")
        || [
            "sk-",
            "ghp_",
            "gho_",
            "ghu_",
            "ghs_",
            "ghr_",
            "github_pat_",
            "bearer ",
        ]
        .iter()
        .any(|x| lc.contains(x))
        || id.is_empty()
        || id.len() > 120
        || id
            .chars()
            .any(|c| !c.is_alphanumeric() && !" .+:-_()".contains(c))
        || [".gguf", ".basalt", ".safetensors", ".bin"]
            .iter()
            .any(|s| lc.ends_with(s))
    {
        return "Unnamed model".to_owned();
    }
    id.to_owned()
}

fn first<'a>(o: &'a Value, names: &[&str]) -> Option<&'a str> {
    names
        .iter()
        .find_map(|k| o.pointer(k).and_then(Value::as_str))
        .filter(|v| !v.is_empty())
}

fn uint(v: &Value) -> Option<u64> {
    v.as_u64()
        .or_else(|| v.as_str()?.parse().ok())
        .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
}
fn context(p: &mut Value, n: &Value) {
    if let Some(len) = uint(n).filter(|n| *n <= u32::MAX as u64) {
        p["context"] = json!(len.to_string())
    }
}
fn version(p: &mut Value, s: &str) {
    let s = s.trim();
    if s.len() <= 40
        && s.bytes().any(|b| b.is_ascii_digit())
        && s.bytes()
            .all(|b| b.is_ascii_digit() || b"b.BvV-+".contains(&b))
    {
        p["version"] = json!(s);
    }
}
fn kv(v: &str) -> Option<String> {
    let s = v.to_ascii_lowercase();
    [
        "fp16", "f16", "f32", "fp32", "bf16", "int8", "i8", "fp8", "fp8_e4m3", "fp8_e5m2",
        "fp8+fp4", "nvfp4", "q4_0", "q4_1", "q8_0", "q5_0", "q5_1", "iq4_nl", "k8v4", "k8v5",
        "auto",
    ]
    .contains(&s.as_str())
    .then(|| s.to_ascii_uppercase())
}
fn set_kv(p: &mut Value, k: Option<&str>, v: Option<&str>) {
    let k = k.and_then(kv);
    let v = v.and_then(kv);
    match (k, v) {
        (Some(k), Some(v)) if k == v => p["kv"] = json!(k),
        (Some(k), Some(v)) => p["kv"] = json!(format!("K {k} / V {v}")),
        (Some(k), None) => p["kv"] = json!(format!("K {k}")),
        (None, Some(v)) => p["kv"] = json!(format!("V {v}")),
        _ => {}
    }
}

async fn read_json(url: Url, key: &str) -> Option<Value> {
    let mut r = runner::auth(runner::client().ok()?.get(url), key)
        .timeout(Duration::from_secs(4))
        .send()
        .await
        .ok()?;
    if !r.status().is_success() {
        return None;
    }
    let mut data = Vec::new();
    while let Some(chunk) = r.chunk().await.ok()? {
        if data.len() + chunk.len() > 2 * 1024 * 1024 {
            return None;
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).ok()
}
fn matching<'a>(data: &'a Value, model: &str) -> (Option<&'a Value>, usize) {
    let Some(rows) = data["data"]
        .as_array()
        .or_else(|| data["models"].as_array())
        .or_else(|| data.as_array())
    else {
        return (None, 0);
    };
    let mut hits = rows
        .iter()
        .filter(|x| first(x, &["/id", "/model", "/name"]).or_else(|| x.as_str()) == Some(model));
    let one = hits.next();
    (if hits.next().is_none() { one } else { None }, rows.len())
}
fn api_profile(model: &str, entry: &Value) -> Value {
    let mut p = json!({"name":public_name(model),"engine":"Unknown"});
    let owner = entry["owned_by"]
        .as_str()
        .unwrap_or("")
        .to_ascii_lowercase();
    let engine = match owner.as_str() {
        "basalt" => "Basalt",
        "ogre" | "basalt-ogre" => "Basalt Ogre",
        "llamacpp" | "llama.cpp" => "llama.cpp",
        "ollama" => "Ollama",
        "vllm" => "vLLM",
        "lmstudio" | "lm studio" => "LM Studio",
        "sglang" => "SGLang",
        _ => "Unknown",
    };
    p["engine"] = json!(engine);
    for n in [
        &entry["meta"]["n_ctx"],
        &entry["max_model_len"],
        &entry["context_length"],
    ] {
        context(&mut p, n);
    }
    if let Some(size) = uint(&entry["meta"]["size"]) {
        p["sizeBytes"] = json!(size)
    }
    if let Some(q) = uint(&entry["meta"]["n_params"]) {
        p["params"] = json!(q);
        if let Some(bytes) = uint(&p["sizeBytes"]) {
            p["bpw"] = json!(((bytes as f64 * 800000.) / q as f64).round() / 100000.)
        }
    }
    if let Some(v) = first(
        entry,
        &[
            "/kv_cache_dtype",
            "/kv",
            "/kv/active",
            "/basalt/kv",
            "/meta/kv_cache_dtype",
        ],
    ) {
        if let Some(q) = kv(v) {
            p["kv"] = json!(q)
        }
    }
    p
}

// Query the bound listener and immediate serving children only. Keep only recognized
// command options. User text, process arguments and server URLs are never executed.
#[cfg(windows)]
const LOCAL_INFO: &str = r#"
$ErrorActionPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$port=[int]$env:TRUTH_PORT
$ids=@(Get-NetTCPConnection -State Listen -LocalPort $port | Select-Object -ExpandProperty OwningProcess -Unique)
if($ids.Count -ne 1){return}
$id0=$ids[0]
$procs=@(Get-CimInstance Win32_Process -Filter "ProcessId=$id0 OR ParentProcessId=$id0")
$apps=@()
foreach($proc in $procs){
 $exe=[IO.Path]::GetFileNameWithoutExtension($proc.Name).ToLowerInvariant()
 $native=$exe -match '^(ogre|basalt|llama-server|llamafile|koboldcpp|ollama|lms|lm studio|llama-box|vllm|sglang)([-_.][\w.-]+)?$'
 if(!$native -and $exe -notmatch '^python(w|3|3\.\d+)?$'){continue}
 $line=$proc.CommandLine
 if(!$native -and $line -notmatch '(?i)(vllm|sglang|basalt|llama_cpp|ogre)'){continue}
 $flags=@{}
 $pattern='(?i)(?:^|\s)(--(?:model|model-path|model-dir|alias|served-model-name|gpu|device|main-gpu|ctx-size|max-context|max-model-len|context-length|kv|kv-cache-dtype|cache-type-k|cache-type-v|spec|spec-type|draft|drafter|draft-model|model-draft|mtp|draft-max|spec-draft-n-max|spec-draft-model)|-m|-a|-c|-ctk|-ctv|-dev|-mg|-md)(?:=|\s+)(?:"([^"]+)"|(\S+))'
 foreach($m in [regex]::Matches($line,$pattern)){
   $val=($m.Groups[2].Value+$m.Groups[3].Value)
   if(!$val.StartsWith('-')){$flags[$m.Groups[1].Value.ToLowerInvariant()]=$val}
 }
 if($line -match '(?i)(?:^|\s)--mtp(?:\s|$)'){$flags['--mtp']='on'}
 if(!$native){
    if($line -match '(?i)vllm'){$exe='vllm'}elseif($line -match '(?i)sglang'){$exe='sglang'}elseif($line -match '(?i)llama_cpp'){$exe='llama-server'}elseif($line -match '(?i)ogre'){$exe='ogre'}else{$exe='basalt'}
 }
 $bin='';$version=''
 if($native){$bin=$proc.ExecutablePath;$version=[Diagnostics.FileVersionInfo]::GetVersionInfo($bin).ProductVersion}
 $apps+=@{pid=[int]$proc.ProcessId;name=$exe;flags=$flags;bin=$bin;version=$version;listener=($proc.ProcessId -eq $id0)}
}
if(!$apps.Count){return}
$smi=Join-Path $env:SystemRoot 'System32\nvidia-smi.exe'
$gpu=@();$busy=@()
if(Test-Path -LiteralPath $smi){
 $gpu=@(& $smi --query-gpu=index,uuid,name,memory.total,driver_version '--format=csv,noheader,nounits' 2>$null)
 $busy=@(& $smi --query-compute-apps=pid,gpu_uuid '--format=csv,noheader,nounits' 2>$null)
}
@{apps=$apps;cards=$gpu;busy=$busy;cpu=(Get-CimInstance Win32_Processor|Select-Object -First 1).Name;ram=(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory;os=(Get-CimInstance Win32_OperatingSystem).Caption}|ConvertTo-Json -Compress -Depth 5
"#;
#[cfg(windows)]
async fn machine(port: u16) -> Option<Value> {
    let root = PathBuf::from(std::env::var_os("SystemRoot")?).join("System32");
    let mut cmd = tokio::process::Command::new(root.join("WindowsPowerShell/v1.0/powershell.exe"));
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", LOCAL_INFO])
        .env("TRUTH_PORT", port.to_string())
        .creation_flags(0x08000000)
        .kill_on_drop(true);
    let o = tokio::time::timeout(Duration::from_secs(12), cmd.output())
        .await
        .ok()?
        .ok()?;
    serde_json::from_slice(&o.stdout).ok()
}
#[cfg(not(windows))]
async fn machine(_: u16) -> Option<Value> {
    None
}

fn flag<'a>(app: &'a Value, names: &[&str]) -> Option<&'a str> {
    names.iter().find_map(|k| app["flags"][*k].as_str())
}
fn source(app: &Value) -> Option<&str> {
    flag(app, &["--model", "-m", "--model-path", "--model-dir"])
}
fn select_app<'a>(host: &'a Value, model: &str, count: usize, props: &Value) -> Option<&'a Value> {
    let path = props["model_path"]
        .as_str()
        .filter(|_| props["model_alias"].as_str() == Some(model));
    let mut best = 0;
    let mut choice = None;
    for a in host["apps"].as_array()? {
        let f = source(a);
        let alias = flag(a, &["--alias", "--served-model-name", "-a"]);
        if alias.is_some_and(|s| s != model) {
            continue;
        }
        let same = path.zip(f).map(|(x, y)| {
            x.replace('/', "\\")
                .eq_ignore_ascii_case(&y.replace('/', "\\"))
        });
        if same == Some(false) {
            continue;
        }
        let named = alias == Some(model)
            || f.is_some_and(|n| {
                n == model || Path::new(n).file_stem().and_then(|s| s.to_str()) == Some(model)
            });
        if count != 1 && !named && same != Some(true) {
            continue;
        }
        let native = a["bin"].as_str().is_some_and(|v| !v.is_empty());
        let score = 1
            + 6 * u8::from(native && f.is_some())
            + u8::from(native)
            + 2 * u8::from(f.is_some())
            + 4 * u8::from(named)
            + 16 * u8::from(same == Some(true));
        if score > best {
            best = score;
            choice = Some(a)
        } else if score == best {
            choice = None
        }
    }
    choice
}
fn cli_profile(p: &mut Value, a: &Value) {
    let engine = a["name"].as_str().unwrap_or("");
    for (prefix, label) in [
        ("ogre", "Basalt Ogre"),
        ("basalt", "Basalt"),
        ("llama-server", "llama.cpp"),
        ("llama-box", "llama-box"),
        ("llamafile", "llamafile"),
        ("koboldcpp", "KoboldCpp"),
        ("ollama", "Ollama"),
        ("vllm", "vLLM"),
        ("sglang", "SGLang"),
        ("lms", "LM Studio"),
        ("lm studio", "LM Studio"),
    ] {
        if engine.starts_with(prefix) {
            p["engine"] = json!(label);
            break;
        }
    }
    if let Some(v) = a["version"].as_str() {
        version(p, v)
    }
    if let Some(ctx) = flag(
        a,
        &[
            "--max-context",
            "--ctx-size",
            "--max-model-len",
            "--context-length",
            "-c",
        ],
    ) {
        context(p, &json!(ctx))
    }
    if let Some(v) = flag(a, &["--kv", "--kv-cache-dtype"]).and_then(kv) {
        p["kv"] = json!(v)
    }
    set_kv(
        p,
        flag(a, &["--cache-type-k", "-ctk"]),
        flag(a, &["--cache-type-v", "-ctv"]),
    );
    let spec = flag(
        a,
        &["--spec", "--draft-max", "--spec-draft-n-max", "--draft"],
    )
    .and_then(|s| s.parse::<u32>().ok())
    .filter(|n| *n <= 65536);
    let method = flag(a, &["--drafter", "--spec-type", "--draft"]).map(str::to_ascii_lowercase);
    let draft = flag(
        a,
        &[
            "--model-draft",
            "--spec-draft-model",
            "--draft-model",
            "-md",
        ],
    );
    let t = match method.as_deref() {
        _ if spec == Some(0) => "Off",
        Some("dmtp") => "DMTP",
        Some("mtp" | "draft-mtp") => "MTP",
        Some("dflash") => "DFlash",
        Some("dflash2") => "DFlash 2",
        Some("none") => "Off",
        Some("ngram" | "ngram-map-k" | "ngram-mod") => "N-gram",
        _ if flag(a, &["--mtp"]).is_some_and(|v| matches!(v, "1" | "on" | "true")) => "MTP",
        _ if draft.is_some() => "Draft model",
        _ if engine.starts_with("ogre") || engine.starts_with("basalt") => match spec {
            Some(0) => "Off",
            Some(_) => "Spec",
            _ => "",
        },
        _ => "",
    };
    if !t.is_empty() {
        p["draft"] = json!(match spec {
            Some(n) if t != "Off" => format!("{t} {n}"),
            _ => t.to_string(),
        })
    }
}
fn hardware(host: &Value, app: &Value, entry: &Value) -> Option<Value> {
    let pid = app["pid"].as_u64()?.to_string();
    let uuids: Vec<_> = host["busy"]
        .as_array()?
        .iter()
        .filter_map(|r| {
            let (id, uuid) = r.as_str()?.split_once(',')?;
            (id.trim() == pid).then_some(uuid.trim())
        })
        .collect();
    // Basalt publishes physical nvidia-smi indices in the exact model entry.
    // A CUDA ordinal on the command line can be remapped and is NOT a host index.
    let ids: Vec<u64> = if matches!(app["name"].as_str(), Some("basalt" | "ogre"))
        && entry["status"]["value"] == "loaded"
    {
        entry["basalt"]["gpu_ids"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_u64)
            .collect()
    } else {
        vec![]
    };
    let mut gpus = vec![];
    for row in host["cards"].as_array()? {
        let cols: Vec<_> = row.as_str()?.split(',').map(str::trim).collect();
        if cols.len() != 5
            || !(if uuids.is_empty() {
                ids.contains(&cols[0].parse::<u64>().ok()?)
            } else {
                uuids.contains(&cols[1])
            })
        {
            continue;
        }
        let mem = cols[3].parse::<u64>().ok()?;
        gpus.push(format!("{} · {} MiB · {}", cols[2], mem, cols[4]));
    }
    if gpus.is_empty() || (uuids.is_empty() && gpus.len() != ids.len()) {
        return None;
    }
    let cpu = host["cpu"].as_str()?.trim();
    let ram = uint(&host["ram"])?;
    let os = host["os"].as_str()?.trim();
    let mut gpu = gpus.join(" + ");
    if gpu.len() > 160 {
        gpu = format!("{} GPUs", gpus.len())
    }
    if [cpu, os, gpu.as_str()].iter().any(|s| {
        s.len() > 160 || s.is_empty() || s.chars().any(|c| c.is_control() || "<>\\/".contains(c))
    }) {
        return None;
    }
    Some(json!({"cpu":cpu,"ram":ram,"os":os,"gpu":gpu}))
}
fn disk_file(value: &str) -> Option<PathBuf> {
    let path = PathBuf::from(value);
    if !path.is_absolute()
        || !value.as_bytes().first()?.is_ascii_alphabetic()
        || !value[1..].starts_with(':')
        || value[2..].contains(':')
    {
        return None;
    }
    Some(path)
}
fn add_files(p: &mut Value, a: &Value, root: &Path) {
    if !community::enabled() {
        return;
    }
    if let Some(path) = source(a).and_then(disk_file) {
        if let Ok((files, meta)) = crate::modelmeta::inspect(&path) {
            for key in ["params", "quant", "block", "bpw", "sizeBytes"] {
                if !meta[key].is_null() {
                    p[key] = meta[key].clone()
                }
            }
            if !files.is_empty() && community::enabled() {
                if let Ok(fp) = community::fingerprint(root, files) {
                    p.as_object_mut().unwrap().remove("sizeBytes");
                    p["file"] = fp;
                }
            }
        }
    }
    if let Some(bin) = a["bin"].as_str().and_then(disk_file) {
        if community::enabled()
            && bin
                .extension()
                .is_some_and(|x| x.eq_ignore_ascii_case("exe"))
        {
            if let Ok(fp) = community::fingerprint(root, vec![bin]) {
                p["binary"] = fp
            }
        }
    }
}
#[tauri::command]
pub async fn community_discover(
    app: tauri::AppHandle,
    url: String,
    key: String,
    model: String,
) -> Result<Value, String> {
    if !community::enabled() {
        return Err("Sharing disabled".into());
    }
    let endpoint = runner::endpoint(&url, "models")?;
    let local = local(&endpoint);
    let (api, host) = tokio::join!(read_json(endpoint.clone(), &key), async {
        if local {
            machine(endpoint.port_or_known_default()?).await
        } else {
            None
        }
    });
    let data = api.unwrap_or(Value::Null);
    let (hit, count) = matching(&data, &model);
    let mut p = api_profile(&model, hit.unwrap_or(&Value::Null));
    if let Some(host) = host.filter(|_| hit.is_some() || count == 0) {
        let mut props = Value::Null;
        if endpoint.path() == "/v1/models"
            && host["apps"].as_array().is_some_and(|apps| {
                apps.iter().any(|a| {
                    a["name"].as_str().is_some_and(|s| {
                        ["ogre", "basalt", "llama-server"]
                            .iter()
                            .any(|prefix| s.starts_with(prefix))
                    })
                })
            })
        {
            let mut route = endpoint.clone();
            route.set_path("/props");
            if count > 1 {
                route.query_pairs_mut().append_pair("model", &model);
            }
            if let Some(info) = read_json(route, &key).await {
                if info["model_alias"].as_str().is_none_or(|s| s == model) {
                    if let Some(b) = first(&info, &["/basalt/version", "/build_info"]) {
                        version(&mut p, b.trim_start_matches("basalt "));
                    }
                    context(&mut p, &info["default_generation_settings"]["n_ctx"]);
                    props = info;
                }
            }
        }
        if let Some(proc) = select_app(&host, &model, count, &props) {
            cli_profile(&mut p, proc);
            if let Some(hw) = hardware(&host, proc, hit.unwrap_or(&Value::Null)) {
                p["hardware"] = hw
            }
            if let Ok(dir) = app.path().app_local_data_dir() {
                let a = proc.clone();
                let mut out = p.clone();
                if let Ok(profile) = tauri::async_runtime::spawn_blocking(move || {
                    add_files(&mut out, &a, &dir.join("fingerprints"));
                    out
                })
                .await
                {
                    p = profile
                }
            }
        }
    }
    if !community::enabled() {
        return Err("Sharing disabled".into());
    }
    Ok(json!({"profile":p,"local":local}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn discovery_public_fields_only() {
        for id in [
            r"C:\x\name.gguf",
            "/home/foo/weights",
            "sk-user123",
            "a/ghp_sample",
            "a/b/secret",
            "https://example.org",
            "model\nhidden",
            "name.basalt",
        ] {
            assert_eq!(public_name(id), "Unnamed model")
        }
        assert_eq!(public_name("org/Model-35B"), "Model-35B");
        assert!(!local(&Url::parse("https://localhost.example/v1").unwrap()));
        assert!(local(&Url::parse("http://[::1]:8000/v1").unwrap()));
        let data = json!({"data":[{"id":"a"},{"id":"b","owned_by":"basalt","meta":{"n_ctx":8192},"kv":{"default":"fp16"},"model_path":"PRIVATE"}]});
        let (entry, n) = matching(&data, "b");
        assert_eq!(n, 2);
        let mut p = api_profile("b", entry.unwrap());
        assert_eq!(p, json!({"name":"b","engine":"Basalt","context":"8192"}));
        cli_profile(
            &mut p,
            &json!({"name":"ogre","flags":{"--model":"PRIVATE","--max-context":"131072","--kv":"int8","--spec":"8","--mtp":"on"}}),
        );
        assert_eq!(
            p,
            json!({"name":"b","engine":"Basalt Ogre","context":"131072","kv":"INT8","draft":"MTP 8"})
        );
    }
    #[test]
    fn choose_matching_process_gpu() {
        let h = json!({"apps":[{"pid":12,"flags":{"--model":"x","--alias":"a"}},{"pid":13,"flags":{"--model":"y","--alias":"b"}}],"cpu":"chip","ram":1024,"os":"Windows","busy":["12, GPU-1","13, GPU-2"],"cards":["0, GPU-1, RTX A, 10240, 111","1, GPU-2, RTX B, 20480, 111"]});
        assert!(select_app(&h, "c", 1, &Value::Null).is_none());
        let entry = json!({"status":{"value":"loaded"},"basalt":{"gpu_ids":[1],"kv":"int8"}});
        assert_eq!(api_profile("nano", &entry)["kv"], "INT8");
        assert_eq!(
            hardware(&h, &json!({"pid":34,"name":"ogre"}), &entry).unwrap()["gpu"],
            "RTX B · 20480 MiB · 111"
        );
        let b = select_app(&h, "b", 2, &Value::Null).unwrap();
        assert_eq!(
            hardware(&h, b, &Value::Null).unwrap()["gpu"],
            "RTX B · 20480 MiB · 111"
        );
        assert!(hardware(&h, &json!({"pid":34}), &Value::Null).is_none());
        assert!(select_app(&h, "b", 2, &json!({"model_alias":"b","model_path":"x"})).is_none());
    }
}
