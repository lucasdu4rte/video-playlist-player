use std::path::{Path, PathBuf};

use crate::is_video;

#[derive(Debug, PartialEq, Eq)]
pub enum PathError {
    Invalid,
    NotFound,
    OutsideRoot,
    NotVideo,
}

/// Resolves a `/`-separated path relative to a library root to a playable file.
pub fn resolve_media_path(root: &Path, rel: &str) -> Result<PathBuf, PathError> {
    if !is_plain_rel_path(rel) {
        return Err(PathError::Invalid);
    }
    let root = root.canonicalize().map_err(|_| PathError::NotFound)?;
    // Canonicalising after the join resolves symlinks, so a link inside the
    // library that points at ~/.ssh fails the starts_with check below.
    let path = root.join(rel).canonicalize().map_err(|_| PathError::NotFound)?;
    if !path.starts_with(&root) {
        return Err(PathError::OutsideRoot);
    }
    if !path.is_file() {
        return Err(PathError::NotFound);
    }
    if !is_video(&path) {
        return Err(PathError::NotVideo);
    }
    Ok(path)
}

fn is_plain_rel_path(rel: &str) -> bool {
    !rel.is_empty()
        && !rel.starts_with('/')
        && !rel.contains(['\\', '\0'])
        && rel.split('/').all(|segment| !matches!(segment, "" | "." | ".."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn library() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("Module 1")).unwrap();
        fs::write(dir.path().join("Module 1/01 Intro.mp4"), b"video").unwrap();
        fs::write(dir.path().join("notes.txt"), b"text").unwrap();
        dir
    }

    #[test]
    fn resolves_a_nested_video() {
        let lib = library();
        let path = resolve_media_path(lib.path(), "Module 1/01 Intro.mp4").unwrap();
        assert!(path.ends_with("Module 1/01 Intro.mp4"));
    }

    #[test]
    fn rejects_parent_segments() {
        let lib = library();
        let result = resolve_media_path(lib.path(), "Module 1/../../etc/passwd");
        assert_eq!(result, Err(PathError::Invalid));
    }

    #[test]
    fn rejects_dot_and_empty_segments() {
        let lib = library();
        assert_eq!(resolve_media_path(lib.path(), "./Module 1/01 Intro.mp4"), Err(PathError::Invalid));
        assert_eq!(resolve_media_path(lib.path(), "Module 1//01 Intro.mp4"), Err(PathError::Invalid));
        assert_eq!(resolve_media_path(lib.path(), ""), Err(PathError::Invalid));
    }

    #[test]
    fn rejects_a_leading_slash() {
        let lib = library();
        let result = resolve_media_path(lib.path(), "/Module 1/01 Intro.mp4");
        assert_eq!(result, Err(PathError::Invalid));
    }

    #[test]
    fn rejects_backslashes() {
        let lib = library();
        let result = resolve_media_path(lib.path(), "Module 1\\01 Intro.mp4");
        assert_eq!(result, Err(PathError::Invalid));
    }

    #[test]
    fn rejects_non_video_files() {
        let lib = library();
        assert_eq!(resolve_media_path(lib.path(), "notes.txt"), Err(PathError::NotVideo));
    }

    #[test]
    fn rejects_folders() {
        let lib = library();
        assert_eq!(resolve_media_path(lib.path(), "Module 1"), Err(PathError::NotFound));
    }

    #[test]
    fn reports_missing_files() {
        let lib = library();
        let result = resolve_media_path(lib.path(), "Module 1/99 Missing.mp4");
        assert_eq!(result, Err(PathError::NotFound));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_a_symlink_that_escapes_the_root() {
        let lib = library();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.mp4"), b"secret").unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.mp4"), lib.path().join("escape.mp4")).unwrap();
        assert_eq!(resolve_media_path(lib.path(), "escape.mp4"), Err(PathError::OutsideRoot));
    }
}
