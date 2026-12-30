use std::fs;
use std::io::{self, Write};
use std::path::Path;

use hmac::{Hmac, Mac};
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

const SECRET_FILE: &str = "share_secret";
const SECRET_LEN: usize = 32;

pub fn sign(secret: &[u8], user: &str, library: &str, rel: &str, exp: u64) -> String {
    hex::encode(mac(secret, user, library, rel, exp).finalize().into_bytes())
}

pub fn verify(
    secret: &[u8],
    user: &str,
    library: &str,
    rel: &str,
    exp: u64,
    sig: &str,
    now: u64,
) -> bool {
    if exp <= now {
        return false;
    }
    let Ok(sig) = hex::decode(sig) else {
        return false;
    };
    // verify_slice compares in constant time.
    mac(secret, user, library, rel, exp).verify_slice(&sig).is_ok()
}

fn mac(secret: &[u8], user: &str, library: &str, rel: &str, exp: u64) -> HmacSha256 {
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts keys of any length");
    mac.update(format!("{user}\n{library}\n{rel}\n{exp}").as_bytes());
    mac
}

/// Reads the per-machine signing secret, creating it on first use.
pub fn load_or_create_secret(dir: &Path) -> io::Result<Vec<u8>> {
    let path = dir.join(SECRET_FILE);
    if let Some(secret) = fs::read(&path).ok().filter(|s| s.len() == SECRET_LEN) {
        return Ok(secret);
    }
    let mut secret = vec![0u8; SECRET_LEN];
    getrandom::fill(&mut secret).map_err(|e| io::Error::other(e.to_string()))?;
    fs::create_dir_all(dir)?;
    write_private(&path, &secret)?;
    Ok(secret)
}

#[cfg(unix)]
fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?
        .write_all(bytes)
}

#[cfg(not(unix))]
fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    fs::File::create(path)?.write_all(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const SECRET: &[u8] = b"0123456789abcdef0123456789abcdef";
    const NOW: u64 = 1_000_000;
    const EXP: u64 = NOW + 60;

    fn signature() -> String {
        sign(SECRET, "user-1", "lib-1", "Module 1/01 Intro.mp4", EXP)
    }

    #[test]
    fn accepts_a_valid_signature() {
        assert!(verify(SECRET, "user-1", "lib-1", "Module 1/01 Intro.mp4", EXP, &signature(), NOW));
    }

    #[test]
    fn rejects_an_expired_signature() {
        assert!(!verify(SECRET, "user-1", "lib-1", "Module 1/01 Intro.mp4", EXP, &signature(), EXP));
    }

    #[test]
    fn rejects_a_tampered_path() {
        assert!(!verify(SECRET, "user-1", "lib-1", "Module 1/02 Other.mp4", EXP, &signature(), NOW));
    }

    #[test]
    fn rejects_a_tampered_user() {
        assert!(!verify(SECRET, "user-2", "lib-1", "Module 1/01 Intro.mp4", EXP, &signature(), NOW));
    }

    #[test]
    fn rejects_a_tampered_library() {
        assert!(!verify(SECRET, "user-1", "lib-2", "Module 1/01 Intro.mp4", EXP, &signature(), NOW));
    }

    #[test]
    fn rejects_a_tampered_expiry() {
        assert!(!verify(SECRET, "user-1", "lib-1", "Module 1/01 Intro.mp4", EXP + 1, &signature(), NOW));
    }

    #[test]
    fn rejects_a_different_secret() {
        let other = b"fedcba9876543210fedcba9876543210";
        assert!(!verify(other, "user-1", "lib-1", "Module 1/01 Intro.mp4", EXP, &signature(), NOW));
    }

    #[test]
    fn rejects_a_malformed_signature() {
        assert!(!verify(SECRET, "user-1", "lib-1", "Module 1/01 Intro.mp4", EXP, "not-hex", NOW));
    }

    #[test]
    fn keeps_the_secret_across_loads() {
        let dir = tempfile::tempdir().unwrap();
        let first = load_or_create_secret(dir.path()).unwrap();
        let second = load_or_create_secret(dir.path()).unwrap();
        assert_eq!(first.len(), SECRET_LEN);
        assert_eq!(first, second);
    }

    #[cfg(unix)]
    #[test]
    fn stores_the_secret_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        load_or_create_secret(dir.path()).unwrap();
        let mode = fs::metadata(dir.path().join(SECRET_FILE)).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}
