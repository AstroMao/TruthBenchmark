//! Read tensor tables, never weight payloads, model code, chat templates or labels.
//! The caller fingerprints the returned exact file set. Only one primary FFN
//! format is public, including when individual layers use different encodings.
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

type Result<T> = std::result::Result<T, String>;
const INVALID: &str = "Unrecognized or incomplete model metadata";
const MAX_HEADER: u64 = 100 * 1024 * 1024;
const MAX_SHARDS: usize = 4096;
type Stream = BufReader<File>;
fn open(p: &Path) -> Result<Stream> {
    if !p.is_file() {
        return Err(INVALID.into());
    }
    Ok(BufReader::new(File::open(p).map_err(|_| INVALID)?))
}
fn array<const N: usize>(r: &mut Stream) -> Result<[u8; N]> {
    let mut bytes = [0; N];
    r.read_exact(&mut bytes).map_err(|_| INVALID)?;
    Ok(bytes)
}
fn u32le(r: &mut Stream) -> Result<u32> {
    Ok(u32::from_le_bytes(array(r)?))
}
fn u64le(r: &mut Stream) -> Result<u64> {
    Ok(u64::from_le_bytes(array(r)?))
}
fn bytes(r: &mut Stream, n: u64) -> Result<Vec<u8>> {
    if n > MAX_HEADER {
        return Err(INVALID.into());
    }
    let mut v = vec![0; n as usize];
    r.read_exact(&mut v).map_err(|_| INVALID)?;
    Ok(v)
}
fn json_header(r: &mut Stream, n: u64) -> Result<Value> {
    serde_json::from_slice(&bytes(r, n)?).map_err(|_| INVALID.into())
}
fn product(it: impl IntoIterator<Item = u64>) -> Result<u64> {
    it.into_iter()
        .try_fold(1u64, |a, b| a.checked_mul(b).ok_or_else(|| INVALID.into()))
}
fn count(v: &Value) -> Result<u64> {
    product(
        v.as_array()
            .ok_or(INVALID)?
            .iter()
            .map(|v| v.as_u64().unwrap_or(0)),
    )
}
fn ggml(t: u64) -> &'static str {
    match t {
        0 => "F32",
        1 => "F16",
        2 => "Q4_0",
        3 => "Q4_1",
        6 => "Q5_0",
        7 => "Q5_1",
        8 => "Q8_0",
        9 => "Q8_1",
        10 => "Q2_K",
        11 => "Q3_K",
        12 => "Q4_K",
        13 => "Q5_K",
        14 => "Q6_K",
        15 => "Q8_K",
        16 => "IQ2_XXS",
        17 => "IQ2_XS",
        18 => "IQ3_XXS",
        19 => "IQ1_S",
        20 => "IQ4_NL",
        21 => "IQ3_S",
        22 => "IQ2_S",
        23 => "IQ4_XS",
        29 => "IQ1_M",
        30 => "BF16",
        34 => "TQ1_0",
        35 => "TQ2_0",
        39 | 9039 => "MXFP4",
        40 | 45 => "NVFP4",
        42 => "Q2_0",
        43 | 44 => "FP8",
        46 => "MXFP8",
        _ => "",
    }
}
fn encoding(s: &str) -> &'static str {
    match s {
        "FP16" => "F16",
        "FP32" => "F32",
        "NVFP4_PLANES" => "NVFP4",
        "F8_E4M3" | "F8_E4M3FN" | "F8_E5M2" => "FP8",
        _ => (0..=46).map(ggml).find(|x| *x == s).unwrap_or(""),
    }
}
#[derive(Default)]
struct Counts {
    total: u64,
    incomplete: bool,
    expert: bool,
    dense: bool,
    // unknown types also count toward the majority, to avoid exporting
    // a minority format just because it is the only one recognized.
    votes: BTreeMap<&'static str, u64>,
}
impl Counts {
    fn add(&mut self, n: u64) -> Result<()> {
        self.total = self.total.checked_add(n).ok_or(INVALID)?;
        if n == 0 {
            self.incomplete = true
        }
        Ok(())
    }
    fn vote(&mut self, expert: bool, kind: &'static str, n: u64) -> Result<()> {
        if expert && !self.expert {
            self.expert = true;
            self.votes.clear()
        }
        if !expert {
            self.dense = true
        }
        if expert == self.expert {
            let a = self.votes.entry(kind).or_default();
            *a = a.checked_add(n).ok_or(INVALID)?;
        }
        Ok(())
    }
    fn tensor(&mut self, key: &str, n: u64, kind: &'static str) -> Result<()> {
        self.add(n)?;
        let k = key.to_ascii_lowercase();
        if k.contains("vision")
            || k.contains("projector")
            || k.starts_with("mtp.")
            || k.contains("shared_expert")
            || k.contains("shexp")
            || k.contains("scale")
            || k.contains("norm")
            || k.contains("bias")
        {
            return Ok(());
        }
        let expert = k.contains("_exps.")
            || k.contains(".experts.")
            || k.contains(".experts_")
            || k.contains("routed_experts.")
            || k.starts_with("experts.");
        let dense = [
            "ffn_up.",
            "ffn_gate.",
            "ffn_down.",
            "ffn_gate_up.",
            ".mlp.",
            ".feed_forward.",
            ".ffn.",
            "fc1.weight",
            "fc2.weight",
        ]
        .iter()
        .any(|s| k.contains(s));
        if expert || dense {
            self.vote(expert, kind, n)?
        }
        Ok(())
    }
    fn profile(&self, size: u64) -> Value {
        let mut out = json!({"sizeBytes":size});
        if self.total > 0 && self.total <= 9_007_199_254_740_991 && !self.incomplete {
            out["params"] = json!(self.total);
            out["bpw"] = json!((size as f64 * 800000.0 / self.total as f64).round() / 100000.);
        }
        if self.expert || self.dense {
            out["block"] = json!(if self.expert { "MoE" } else { "Dense" })
        }
        if let Some((&kind, &n)) = self.votes.iter().max_by_key(|(_, n)| *n) {
            if !kind.is_empty() && n > 0 && self.votes.values().filter(|&&x| x == n).count() == 1 {
                out["quant"] = json!(kind)
            }
        }
        out
    }
}

fn file_size(p: &Path) -> Result<u64> {
    let m = fs::metadata(p).map_err(|_| INVALID)?;
    if !m.is_file() || m.len() == 0 {
        return Err(INVALID.into());
    }
    Ok(m.len())
}
fn shard_group(p: &Path) -> Result<Vec<PathBuf>> {
    let stem = p.file_stem().and_then(|v| v.to_str()).ok_or(INVALID)?;
    let Some((start, total)) = stem.rsplit_once("-of-") else {
        return Ok(vec![p.into()]);
    };
    let Some((prefix, index)) = start.rsplit_once('-') else {
        return Ok(vec![p.into()]);
    };
    if ![total, index]
        .iter()
        .all(|x| !x.is_empty() && x.len() <= 8 && x.bytes().all(|b| b.is_ascii_digit()))
    {
        return Ok(vec![p.into()]);
    }
    let n = total.parse::<usize>().map_err(|_| INVALID)?;
    if !(1..=MAX_SHARDS).contains(&n) {
        return Err(INVALID.into());
    }
    let ext = p.extension().and_then(|x| x.to_str()).ok_or(INVALID)?;
    let paths: Vec<_> = (1..=n)
        .map(|i| {
            p.with_file_name(format!(
                "{prefix}-{i:0width$}-of-{total}.{ext}",
                width = index.len()
            ))
        })
        .collect();
    if !paths.contains(&p.to_path_buf()) {
        return Err(INVALID.into());
    }
    Ok(paths)
}
fn safe_index(path: &Path) -> Result<Vec<PathBuf>> {
    let obj = json_header(&mut open(path)?, file_size(path)?)?;
    let mut parts = BTreeSet::new();
    for value in obj["weight_map"].as_object().ok_or(INVALID)?.values() {
        let name = value.as_str().ok_or(INVALID)?;
        if !name.ends_with(".safetensors") || name.contains(['/', '\\', ':']) || name.len() > 255 {
            return Err(INVALID.into());
        }
        parts.insert(path.with_file_name(name));
        if parts.len() > MAX_SHARDS {
            return Err(INVALID.into());
        }
    }
    if parts.is_empty() {
        return Err(INVALID.into());
    }
    Ok(parts.into_iter().collect())
}
fn resolve(p: &Path) -> Result<Vec<PathBuf>> {
    if p.is_dir() {
        let index = p.join("model.safetensors.index.json");
        if index.is_file() {
            return safe_index(&index);
        }
        let model = p.join("model.safetensors");
        if model.is_file() {
            return Ok(vec![model]);
        }
        let mut candidates = Vec::new();
        for entry in fs::read_dir(p).map_err(|_| INVALID)?.take(8192) {
            let f = entry.map_err(|_| INVALID)?.path();
            if matches!(
                f.extension().and_then(|x| x.to_str()),
                Some("safetensors" | "gguf" | "basalt")
            ) && f.is_file()
            {
                candidates.push(f)
            }
        }
        candidates.sort();
        let first = candidates.first().ok_or(INVALID)?;
        if candidates.len() > 1
            && shard_group(first)? != candidates
            && !first.to_string_lossy().ends_with("-01.basalt")
        {
            return Err(INVALID.into());
        }
        return resolve(first);
    }
    if p.file_name()
        .is_some_and(|s| s == "model.safetensors.index.json")
    {
        return safe_index(p);
    }
    shard_group(p)
}

// The gguf KV table can contain millions of tokenizer entries. Skip payloads
// without allocating them, and bound both the number of visits and the lengths.
fn skip(r: &mut Stream, n: u64) -> Result<()> {
    if n > 1 << 30 {
        return Err(INVALID.into());
    }
    r.seek_relative(n as i64).map_err(|_| INVALID.into())
}
fn skip_kv(r: &mut Stream, t: u32, n: u64, budget: &mut u64) -> Result<()> {
    let width = match t {
        0 | 1 | 7 => 1,
        2 | 3 => 2,
        4 | 5 | 6 => 4,
        10..=12 => 8,
        8 => {
            *budget = budget.checked_sub(n).ok_or(INVALID)?;
            for _ in 0..n {
                let len = u64le(r)?;
                skip(r, len)?
            }
            return Ok(());
        }
        _ => return Err(INVALID.into()),
    };
    skip(r, n.checked_mul(width).ok_or(INVALID)?)
}
fn gguf(r: &mut Stream, s: &mut Counts, parts: usize) -> Result<()> {
    if array::<4>(r)? != *b"GGUF" || !matches!(u32le(r)?, 2 | 3) {
        return Err(INVALID.into());
    }
    let tensors = u64le(r)?;
    let fields = u64le(r)?;
    if tensors > 1_000_000 || fields > 100_000 {
        return Err(INVALID.into());
    }
    let mut budget = 4_000_000;
    for _ in 0..fields {
        let len = u64le(r)?;
        if len > 4096 {
            return Err(INVALID.into());
        }
        let name = bytes(r, len)?;
        let t = u32le(r)?;
        if name == b"split.count" && t == 2 {
            if u16::from_le_bytes(array(r)?) as usize != parts {
                return Err(INVALID.into());
            }
        } else if t == 9 {
            let sub = u32le(r)?;
            let n = u64le(r)?;
            skip_kv(r, sub, n, &mut budget)?
        } else {
            skip_kv(r, t, 1, &mut budget)?
        }
    }
    for _ in 0..tensors {
        let len = u64le(r)?;
        if len > 4096 {
            return Err(INVALID.into());
        }
        let name = bytes(r, len)?;
        let nd = u32le(r)?;
        if !(1..=4).contains(&nd) {
            return Err(INVALID.into());
        }
        let mut n = 1u64;
        for _ in 0..nd {
            n = n.checked_mul(u64le(r)?).ok_or(INVALID)?
        }
        let kind = ggml(u32le(r)?.into());
        s.tensor(&String::from_utf8_lossy(&name), n, kind)?;
        let _offset = u64le(r)?;
    }
    Ok(())
}
fn safe(r: &mut Stream, s: &mut Counts, size: u64) -> Result<()> {
    let n = u64le(r)?;
    let obj = json_header(r, n)?;
    let mut packed = false;
    for (key, t) in obj.as_object().ok_or(INVALID)? {
        if key == "__metadata__" {
            continue;
        }
        let dtype = t["dtype"].as_str().ok_or(INVALID)?;
        let offsets = t["data_offsets"].as_array().ok_or(INVALID)?;
        if offsets.len() != 2 || offsets[1].as_u64().ok_or(INVALID)? > size.saturating_sub(n + 8) {
            return Err(INVALID.into());
        }
        let mut cells = count(&t["shape"])?;
        let mut kind = encoding(dtype);
        if key.contains("qweight")
            || key.contains("weight_packed")
            || ((dtype == "U8" || dtype == "I8" || dtype == "I32") && key.ends_with(".weight"))
        {
            packed = true
        }
        if key.ends_with(".blocks")
            && dtype == "U8"
            && t["shape"]
                .as_array()
                .and_then(|s| s.last())
                .and_then(Value::as_u64)
                == Some(16)
        {
            let prefix = key.trim_end_matches(".blocks");
            if obj.get(format!("{prefix}.scales")).is_some() {
                cells = cells.checked_mul(2).ok_or(INVALID)?;
                kind = "MXFP4"
            }
        }
        if key.contains("scale") || key.contains("zero_point") || key.ends_with(".g_idx") {
            continue;
        }
        s.tensor(key, cells, kind)?;
    }
    // Storage dimensions (e.g. packed int32) aren't logical parameter counts.
    s.incomplete |= packed;
    Ok(())
}
fn part_names(p: &Path, h: &[u8]) -> Result<Vec<PathBuf>> {
    let n = usize::from(h[25]) + 1;
    if h[24] != 0 || n > 99 {
        return Err(INVALID.into());
    }
    if n == 1 {
        return Ok(vec![p.into()]);
    }
    let base = p
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| s.strip_suffix("-01.basalt"))
        .ok_or(INVALID)?;
    Ok((1..=n)
        .map(|i| p.with_file_name(format!("{base}-{i:02}.basalt")))
        .collect())
}
fn width(v: &[u8]) -> u64 {
    u64::from_le_bytes(v[..8].try_into().unwrap())
}
fn basalt(p: &Path, r: &mut Stream, s: &mut Counts) -> Result<Vec<PathBuf>> {
    let header = bytes(r, 65536)?;
    let h = &header[..64];
    let n = u32::from_le_bytes(h[12..16].try_into().unwrap()) as usize;
    if &h[..8] != b"BASALTMF"
        || !matches!(u32::from_le_bytes(h[8..12].try_into().unwrap()), 2 | 3)
        || n > 511
        || width(&h[16..]) != file_size(p)?
    {
        return Err(INVALID.into());
    }
    let files = part_names(p, h)?;
    for (i, part) in files.iter().enumerate().skip(1) {
        let other = array::<64>(&mut open(part)?)?;
        if other[..8] != h[..8]
            || usize::from(other[24]) != i
            || other[32..] != h[32..]
            || width(&other[16..]) != file_size(part)?
        {
            return Err(INVALID.into());
        }
    }
    let mut meta = Value::Null;
    let mut layout = String::new();
    let mut dense = String::new();
    let mut experts = false;
    for row in header[64..].chunks_exact(128).take(n) {
        let name = row[..64].split(|&b| b == 0).next().ok_or(INVALID)?;
        if name == b"experts" {
            experts = true
        }
        if !matches!(name, b"meta" | b"experts.layout" | b"dense.index") {
            continue;
        }
        let part = files.get(usize::from(row[112])).ok_or(INVALID)?;
        let off = width(&row[64..]);
        let n = width(&row[72..]);
        if off.checked_add(n).ok_or(INVALID)? > file_size(part)? {
            return Err(INVALID.into());
        }
        let mut f = open(part)?;
        f.seek(SeekFrom::Start(off)).map_err(|_| INVALID)?;
        match name {
            b"meta" => meta = json_header(&mut f, n)?,
            b"experts.layout" => {
                layout = String::from_utf8(bytes(&mut f, n)?).map_err(|_| INVALID)?
            }
            _ => dense = String::from_utf8(bytes(&mut f, n)?).map_err(|_| INVALID)?,
        }
    }
    let tensors = meta["tensors"].as_object().ok_or(INVALID)?;
    for (name, t) in tensors {
        if name.ends_with(".scale") || name.ends_with(".input_scale") {
            continue;
        }
        let ty = t["type_id"].as_u64().map(ggml).unwrap_or("");
        s.tensor(
            name,
            count(&t["shape"])?,
            if ty.is_empty() {
                encoding(t["type"].as_str().unwrap_or(""))
            } else {
                ty
            },
        )?;
    }
    for row in dense
        .lines()
        .filter(|x| !x.starts_with('#') && !x.is_empty())
    {
        let fields: Vec<_> = row.split_whitespace().collect();
        if fields.len() < 9 {
            return Err(INVALID.into());
        }
        if tensors.contains_key(fields[0]) {
            continue;
        }
        let a = fields[7].parse::<u64>().map_err(|_| INVALID)?;
        let b = fields[8].parse::<u64>().map_err(|_| INVALID)?;
        s.tensor(fields[0], product([a, b.max(1)])?, "")?
    }
    if experts && !s.expert {
        let kv = meta["gguf_kv"].as_object();
        let field = |suffix: &str| {
            kv?.iter()
                .find(|(k, _)| k.ends_with(suffix))
                .and_then(|(_, v)| v.as_u64())
        };
        let m = &meta["params"]["moe"];
        let no_gate = layout.lines().next().is_some_and(|l| l.contains("no gate"))
            || meta["experts"]["order"]
                .as_array()
                .is_some_and(|v| v.len() == 2);
        let matrices = if no_gate { 2 } else { 3 };
        let has_gate = layout
            .lines()
            .next()
            .is_some_and(|l| l.starts_with("# experts v"));
        let dimensions = [
            m["num_experts"].as_u64().or_else(|| field(".expert_count")),
            m["expert_latent_dim"]
                .as_u64()
                .or_else(|| field(".embedding_length")),
            m["expert_hidden_dim"]
                .as_u64()
                .or_else(|| field(".expert_feed_forward_length")),
        ];
        let mut layers = 0;
        for l in layout
            .lines()
            .filter(|l| !l.starts_with('#') && !l.is_empty())
        {
            let mut cols = l.split_whitespace().skip(1);
            for mul in [matrices - 1, 1] {
                let kind = cols
                    .next()
                    .and_then(|x| x.parse().ok())
                    .map(ggml)
                    .unwrap_or("");
                s.vote(true, kind, mul)?
            }
            layers += 1;
        }
        if layers == 0 {
            s.vote(
                true,
                encoding(meta["experts"]["type"].as_str().unwrap_or("")),
                1,
            )?;
        }
        if !has_gate || layers == 0 || dimensions.contains(&None) {
            s.incomplete = true
        } else {
            s.add(product(
                dimensions.into_iter().flatten().chain([matrices, layers]),
            )?)?
        }
    }
    Ok(files)
}

pub fn inspect(path: &Path) -> Result<(Vec<PathBuf>, Value)> {
    let mut files = resolve(path)?;
    let mut s = Counts::default();
    for p in &files {
        let mut r = open(p)?;
        let magic = array::<8>(&mut r)?;
        r.rewind().map_err(|_| INVALID)?;
        if &magic == b"BASALTMF" && files.len() == 1 {
            files = basalt(p, &mut r, &mut s)?;
            break;
        } else if &magic[..4] == b"GGUF" {
            gguf(&mut r, &mut s, files.len())?
        } else if p.extension().is_some_and(|x| x == "safetensors") || width(&magic) <= MAX_HEADER {
            safe(&mut r, &mut s, file_size(p)?)?
        } else {
            return Err(INVALID.into());
        }
    }
    let size = files.iter().try_fold(0u64, |a, f| {
        a.checked_add(file_size(f)?)
            .ok_or_else(|| String::from(INVALID))
    })?;
    Ok((files, s.profile(size)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shard_expansion() {
        let p = Path::new("model-00002-of-00003.gguf");
        let group = shard_group(p).unwrap();
        assert_eq!(group.len(), 3);
        assert_eq!(group[0], PathBuf::from("model-00001-of-00003.gguf"));
        assert!(shard_group(Path::new("model-01-of-99999.gguf")).is_err());
    }
    #[test]
    fn only_primary_format() {
        let mut s = Counts::default();
        s.tensor("model.layers.1.mlp.up_proj.weight", 1024, "BF16")
            .unwrap();
        s.tensor("blk.1.ffn_up_exps.weight", 2048, "MXFP4").unwrap();
        let p = s.profile(1536);
        assert_eq!(p["params"], 3072);
        assert_eq!(p["bpw"], 4.0);
        assert_eq!(p["quant"], "MXFP4");
        assert_eq!(p["block"], "MoE");
        assert!(!p.to_string().contains("BF16"));
    }
    #[test]
    #[ignore = "set TRUTH_TEST_MODEL to a local GGUF, safetensors or Basalt pack"]
    fn actual_model() {
        let path = PathBuf::from(std::env::var_os("TRUTH_TEST_MODEL").expect("model path"));
        let (paths, p) = inspect(&path).expect("model metadata");
        assert!(p["sizeBytes"].as_u64().unwrap() > 0 && !paths.is_empty());
        println!("{p}");
    }
}
