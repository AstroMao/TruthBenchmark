//! Verify the signed, platform-specific release before trusting its version or hashes.
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use ring::signature::{RsaPublicKeyComponents, RSA_PKCS1_2048_8192_SHA256};
use serde::Deserialize;
use sha2::{Digest, Sha256};

#[derive(Deserialize)]
struct Envelope {
    payload: String,
    signature: String,
}
#[derive(Deserialize)]
struct PublicKey {
    modulus: String,
    exponent: String,
}
#[derive(Deserialize)]
struct Project {
    github: String,
}
#[derive(Deserialize)]
pub struct Asset {
    pub bytes: u64,
    pub sha256: String,
}
#[derive(Deserialize)]
pub struct Feed {
    format: u32,
    repository: String,
    platform: String,
    pub version: String,
    pub setup: Asset,
    pub portable: Asset,
}

fn decode(s: &str) -> Result<Vec<u8>, String> {
    B64.decode(s).map_err(|_| "Invalid update encoding".into())
}
pub fn repo() -> Result<String, String> {
    let url = serde_json::from_str::<Project>(include_str!("../../release.json"))
        .map_err(|e| e.to_string())?
        .github;
    let id = url
        .strip_prefix("https://github.com/")
        .ok_or("Missing GitHub project")?;
    if id.split('/').count() != 2
        || id.split('/').any(|s| {
            matches!(s, "" | "." | "..")
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
    {
        return Err("Invalid repository".into());
    }
    Ok(url)
}
fn version_parts(v: &str) -> Result<[u32; 3], String> {
    let mut out = [0; 3];
    let mut it = v.split('.');
    for part in &mut out {
        let s = it.next().ok_or("Missing version component")?;
        *part = s.parse().map_err(|_| "Invalid version")?;
        if part.to_string() != s {
            return Err("Invalid version digits".into());
        }
    }
    if it.next().is_some() {
        return Err("Expected a stable version".into());
    }
    Ok(out)
}
impl Feed {
    pub fn parse(raw: &[u8]) -> Result<Self, String> {
        if raw.len() > 16384 {
            return Err("Unexpected update manifest size".into());
        }
        let env: Envelope = serde_json::from_slice(raw).map_err(|_| "Invalid release manifest")?;
        let key: PublicKey = serde_json::from_str(include_str!("../../update-key.json"))
            .map_err(|_| "Invalid public key")?;
        let public = RsaPublicKeyComponents {
            n: decode(&key.modulus)?,
            e: decode(&key.exponent)?,
        };
        let data = decode(&env.payload)?;
        public
            .verify(&RSA_PKCS1_2048_8192_SHA256, &data, &decode(&env.signature)?)
            .map_err(|_| "Release signature verification failed")?;
        let f: Feed = serde_json::from_slice(&data).map_err(|_| "Invalid signed release")?;
        if f.format != 1
            || f.platform != "windows-x64"
            || format!("https://github.com/{}", f.repository) != repo()?
        {
            return Err("Wrong release target".into());
        }
        version_parts(&f.version)?;
        for asset in [&f.setup, &f.portable] {
            if asset.bytes == 0
                || asset.sha256.len() != 64
                || !asset.sha256.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err("Malformed release asset".into());
            }
        }
        Ok(f)
    }
    pub fn newer(&self, current: &str) -> Result<bool, String> {
        Ok(version_parts(&self.version)? > version_parts(current)?)
    }
    pub fn asset(&self, portable: bool) -> &Asset {
        if portable {
            &self.portable
        } else {
            &self.setup
        }
    }
    pub fn filename(&self, portable: bool) -> String {
        format!(
            "Truth-Benchmark-{}-windows-x64-{}",
            self.version,
            if portable {
                "portable.zip"
            } else {
                "setup.exe"
            }
        )
    }
    pub fn url(&self, portable: bool) -> Result<String, String> {
        Ok(format!(
            "{}/releases/download/v{}/{}",
            repo()?,
            self.version,
            self.filename(portable)
        ))
    }
}
impl Asset {
    pub fn verify(&self, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() as u64 != self.bytes || format!("{:x}", Sha256::digest(bytes)) != self.sha256
        {
            return Err("Release file failed SHA-256 verification".into());
        }
        Ok(())
    }
}
