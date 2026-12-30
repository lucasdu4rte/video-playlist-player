use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

pub const CLOUDFLARED_VERSION: &str = "2026.9.1";

const BINARY_NAME: &str = if cfg!(windows) { "cloudflared.exe" } else { "cloudflared" };
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);

pub struct Asset {
    pub os: &'static str,
    pub arch: &'static str,
    pub name: &'static str,
    pub sha256: &'static str,
    pub bytes: u64,
}

// Cloudflare publishes neither checksums nor signatures for release assets, so
// these were computed from the 2026.9.1 downloads when the version was pinned.
// Bumping CLOUDFLARED_VERSION means recomputing every row.
const ASSETS: &[Asset] = &[
    Asset {
        os: "macos",
        arch: "aarch64",
        name: "cloudflared-darwin-arm64.tgz",
        sha256: "c27ab8fd0aa489449e3d201eb02f957ef460a13b613662928b1b23394bf1bcfe",
        bytes: 19_217_478,
    },
    Asset {
        os: "macos",
        arch: "x86_64",
        name: "cloudflared-darwin-amd64.tgz",
        sha256: "ff0d3b51d5ff70eceef89d6b32145fee985018a2174596a5dbe405e2766e2ac4",
        bytes: 21_118_723,
    },
    Asset {
        os: "windows",
        arch: "x86_64",
        name: "cloudflared-windows-amd64.exe",
        sha256: "2837888cc0f5d58f15b6dc478376de90b4d3ba5241c7947455d1e0a0df429712",
        bytes: 54_976_432,
    },
    Asset {
        os: "linux",
        arch: "x86_64",
        name: "cloudflared-linux-amd64",
        sha256: "03f1f25d1cc93b9ad6c60569d44060bc4f17ed97075760ed8cfca4b12dcd68cc",
        bytes: 39_838_488,
    },
    Asset {
        os: "linux",
        arch: "aarch64",
        name: "cloudflared-linux-arm64",
        sha256: "3d97437c71848bd8df68041e12436b484a661d95073ea1937f01a845ce88faa3",
        bytes: 37_466_252,
    },
];

pub fn asset_for(os: &str, arch: &str) -> Option<&'static Asset> {
    ASSETS.iter().find(|asset| asset.os == os && asset.arch == arch)
}

fn current_asset() -> Option<&'static Asset> {
    asset_for(std::env::consts::OS, std::env::consts::ARCH)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

pub fn matches_pinned_hash(bytes: &[u8], expected: &str) -> bool {
    sha256_hex(bytes).eq_ignore_ascii_case(expected)
}

#[cfg(windows)]
pub fn quiet_command(program: &Path) -> Command {
    use std::os::windows::process::CommandExt;
    // Without this flag Windows opens a console window for every spawn.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut command = Command::new(program);
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

#[cfg(not(windows))]
pub fn quiet_command(program: &Path) -> Command {
    Command::new(program)
}

fn find_on_path() -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(BINARY_NAME))
        .find(|candidate| candidate.is_file())
}

fn bundled_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("bin").join(BINARY_NAME))
        .map_err(|e| format!("no app data directory: {e}"))
}

pub fn locate(app: &AppHandle) -> Option<(PathBuf, &'static str)> {
    if let Some(found) = find_on_path() {
        return Some((found, "path"));
    }
    let bundled = bundled_path(app).ok()?;
    bundled.is_file().then_some((bundled, "bundled"))
}

pub fn status(app: &AppHandle) -> super::TunnelStatus {
    let located = locate(app);
    super::TunnelStatus {
        installed: located.is_some(),
        source: located.map(|(_, source)| source.to_string()),
        download_bytes: current_asset().map_or(0, |asset| asset.bytes),
    }
}

pub async fn install(app: &AppHandle) -> Result<(), String> {
    let asset = current_asset().ok_or_else(|| {
        format!(
            "cloudflared has no pinned build for {} {}; install it yourself and put it on PATH",
            std::env::consts::OS,
            std::env::consts::ARCH
        )
    })?;
    let bytes = download(asset).await?;
    if !matches_pinned_hash(&bytes, asset.sha256) {
        return Err("the downloaded cloudflared does not match its pinned checksum and was discarded".into());
    }

    let target = bundled_path(app)?;
    let bin_dir = target.parent().ok_or("invalid install directory")?;
    std::fs::create_dir_all(bin_dir).map_err(install_error)?;
    let staging = bin_dir.join(format!("{}.part", asset.name));
    std::fs::write(&staging, &bytes).map_err(install_error)?;

    let placed = place(&staging, &target, asset).and_then(|()| check_version(&target));
    let _ = std::fs::remove_file(&staging);
    if placed.is_err() {
        let _ = std::fs::remove_file(&target);
    }
    placed
}

async fn download(asset: &Asset) -> Result<Vec<u8>, String> {
    let url = format!(
        "https://github.com/cloudflare/cloudflared/releases/download/{CLOUDFLARED_VERSION}/{}",
        asset.name
    );
    let client = reqwest::Client::builder()
        .timeout(DOWNLOAD_TIMEOUT)
        .build()
        .map_err(download_error)?;
    let response = client
        .get(url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(download_error)?;
    let bytes = response.bytes().await.map_err(download_error)?;
    Ok(bytes.to_vec())
}

fn place(staging: &Path, target: &Path, asset: &Asset) -> Result<(), String> {
    if asset.name.ends_with(".tgz") {
        extract(staging, target)?;
    } else {
        std::fs::rename(staging, target).map_err(install_error)?;
    }
    make_executable(target)
}

// The macOS archive holds a single `cloudflared` entry, so extracting into the
// target's directory writes exactly the target file. Only macOS assets are
// archives, and macOS ships `tar`, so no archive crate is needed.
fn extract(archive: &Path, target: &Path) -> Result<(), String> {
    let dir = target.parent().ok_or("invalid install directory")?;
    let status = Command::new("tar")
        .arg("-xzf")
        .arg(archive)
        .arg("-C")
        .arg(dir)
        .status()
        .map_err(|e| format!("could not run tar: {e}"))?;
    if !status.success() {
        return Err(format!("tar could not extract cloudflared ({status})"));
    }
    Ok(())
}

#[cfg(unix)]
fn make_executable(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).map_err(install_error)
}

#[cfg(not(unix))]
fn make_executable(_path: &Path) -> Result<(), String> {
    Ok(())
}

fn check_version(binary: &Path) -> Result<(), String> {
    let output = quiet_command(binary)
        .arg("--version")
        .output()
        .map_err(|e| format!("the installed cloudflared does not run: {e}"))?;
    let reported = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    if !reported.contains(CLOUDFLARED_VERSION) {
        return Err(format!(
            "the installed cloudflared reports an unexpected version: {}",
            reported.trim()
        ));
    }
    Ok(())
}

fn install_error(e: std::io::Error) -> String {
    format!("could not install cloudflared: {e}")
}

fn download_error(e: reqwest::Error) -> String {
    format!("could not download cloudflared: {e}")
}

#[cfg(test)]
mod tests {
    use super::*;

    const ABC_SHA256: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    #[test]
    fn picks_the_asset_for_each_supported_target() {
        let name = |os, arch| asset_for(os, arch).map(|a| a.name);
        assert_eq!(name("macos", "aarch64"), Some("cloudflared-darwin-arm64.tgz"));
        assert_eq!(name("macos", "x86_64"), Some("cloudflared-darwin-amd64.tgz"));
        assert_eq!(name("windows", "x86_64"), Some("cloudflared-windows-amd64.exe"));
        assert_eq!(name("linux", "x86_64"), Some("cloudflared-linux-amd64"));
        assert_eq!(name("linux", "aarch64"), Some("cloudflared-linux-arm64"));
    }

    #[test]
    fn has_no_asset_for_unsupported_targets() {
        assert!(asset_for("windows", "aarch64").is_none());
        assert!(asset_for("freebsd", "x86_64").is_none());
        assert!(asset_for("linux", "arm").is_none());
    }

    #[test]
    fn every_pinned_hash_is_lowercase_sha256_hex() {
        for asset in ASSETS {
            assert_eq!(asset.sha256.len(), 64, "{}", asset.name);
            assert!(
                asset.sha256.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')),
                "{}",
                asset.name
            );
            assert!(asset.bytes > 0, "{}", asset.name);
        }
    }

    #[test]
    fn hashes_bytes_as_lowercase_hex() {
        assert_eq!(sha256_hex(b"abc"), ABC_SHA256);
    }

    #[test]
    fn accepts_matching_bytes_regardless_of_hex_case() {
        assert!(matches_pinned_hash(b"abc", ABC_SHA256));
        assert!(matches_pinned_hash(b"abc", &ABC_SHA256.to_uppercase()));
    }

    #[test]
    fn rejects_tampered_bytes_or_hash() {
        assert!(!matches_pinned_hash(b"abd", ABC_SHA256));
        let tampered = format!("0{}", &ABC_SHA256[1..]);
        assert!(!matches_pinned_hash(b"abc", &tampered));
    }
}
