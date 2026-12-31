use std::borrow::Cow;
use std::collections::HashSet;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, UNIX_EPOCH};

use tauri::http::{header::*, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, UriSchemeContext, UriSchemeResponder};

const MAX_CHUNK: u64 = 1024 * 1024;
const TRANSCODE_EXTS: &[&str] = &["mkv", "avi", "wmv", "ts", "mpg", "mpeg"];
const FFMPEG_SEARCH_PATHS: &[&str] = &[
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg",
];

pub fn needs_browser_transcode(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| TRANSCODE_EXTS.contains(&ext.to_lowercase().as_str()))
        .unwrap_or(false)
}

pub fn find_ffmpeg() -> PathBuf {
    if let Some(found) = find_on_path(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" }) {
        return found;
    }
    for candidate in FFMPEG_SEARCH_PATHS {
        let path = Path::new(candidate);
        if path.is_file() {
            return path.to_path_buf();
        }
    }
    PathBuf::from("ffmpeg")
}

fn find_on_path(binary: &str) -> Option<PathBuf> {
    let paths = std::env::var_os("PATH")?;
    std::env::split_paths(&paths)
        .map(|dir| dir.join(binary))
        .find(|candidate| candidate.is_file())
}

pub fn read_media_chunk(
    path: &Path,
    range_header: Option<&str>,
) -> Result<(u16, Vec<(String, String)>, Vec<u8>), String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    if len == 0 {
        return Ok((
            200,
            vec![
                ("content-type".into(), mime_for(path)),
                ("accept-ranges".into(), "bytes".into()),
                ("content-length".into(), "0".into()),
            ],
            Vec::new(),
        ));
    }

    let (start, mut end) = if let Some(header) = range_header {
        parse_range(header, len)?
    } else if len > MAX_CHUNK {
        (0, MAX_CHUNK - 1)
    } else {
        (0, len - 1)
    };
    end = start + (end - start).min(MAX_CHUNK - 1);
    if start >= len || end >= len || end < start {
        return Err("range not satisfiable".into());
    }

    let nbytes = end + 1 - start;
    let mut body = vec![0u8; nbytes as usize];
    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    file.read_exact(&mut body).map_err(|e| e.to_string())?;

    let partial = range_header.is_some() || len > MAX_CHUNK;
    let mut headers = vec![
        ("content-type".into(), mime_for(path)),
        ("accept-ranges".into(), "bytes".into()),
        ("content-length".into(), body.len().to_string()),
    ];
    if partial {
        headers.push(("content-range".into(), format!("bytes {start}-{end}/{len}")));
        Ok((206, headers, body))
    } else {
        Ok((200, headers, body))
    }
}

fn parse_range(header: &str, len: u64) -> Result<(u64, u64), String> {
    let spec = header
        .strip_prefix("bytes=")
        .ok_or_else(|| "range not satisfiable".to_string())?;
    let first = spec.split(',').next().unwrap_or(spec).trim();
    let (start_s, end_s) = first
        .split_once('-')
        .ok_or_else(|| "range not satisfiable".to_string())?;
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().map_err(|_| "range not satisfiable".to_string())?;
        let start = len.saturating_sub(suffix);
        return Ok((start, len - 1));
    }
    let start: u64 = start_s
        .parse()
        .map_err(|_| "range not satisfiable".to_string())?;
    let end = if end_s.is_empty() {
        len - 1
    } else {
        end_s
            .parse()
            .map_err(|_| "range not satisfiable".to_string())?
    };
    Ok((start, end))
}

fn playlist_response(path: &Path, uri: &tauri::http::Uri) -> Response<Cow<'static, [u8]>> {
    let Ok(text) = std::fs::read_to_string(path) else {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Cow::Borrowed(b"missing".as_slice()))
            .unwrap();
    };
    let rewritten = rewrite_playlist(&text, &uri.to_string());
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "application/vnd.apple.mpegurl")
        .header("Access-Control-Allow-Origin", "*")
        .header(CONTENT_LENGTH, rewritten.len())
        .body(Cow::Owned(rewritten.into_bytes()))
        .unwrap()
}

fn rewrite_playlist(text: &str, playlist_uri: &str) -> String {
    text.lines()
        .map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                line.to_string()
            } else {
                segment_url(playlist_uri, trimmed)
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n"
}

fn segment_url(playlist_uri: &str, segment: &str) -> String {
    const SEGMENT: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'.')
        .remove(b'-')
        .remove(b'_');
    let encoded = percent_encoding::utf8_percent_encode(segment, SEGMENT).to_string();
    if let Some(idx) = playlist_uri.to_ascii_lowercase().rfind("%2f") {
        format!("{}{}", &playlist_uri[..idx + 3], encoded)
    } else if let Some(idx) = playlist_uri.rfind('/') {
        format!("{}/{}", &playlist_uri[..idx], encoded)
    } else {
        encoded
    }
}

fn mime_for(path: &Path) -> String {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_lowercase()
        .as_str()
    {
        "mp4" | "m4v" | "mov" => "video/mp4".into(),
        "webm" => "video/webm".into(),
        "mkv" => "video/x-matroska".into(),
        "m3u8" => "application/vnd.apple.mpegurl".into(),
        "ts" => "video/mp2t".into(),
        _ => "application/octet-stream".into(),
    }
}

pub fn protocol<R: tauri::Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let app = ctx.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        responder.respond(protocol_response(&app, request));
    });
}

fn protocol_response<R: tauri::Runtime>(
    app: &AppHandle<R>,
    request: Request<Vec<u8>>,
) -> Response<Cow<'static, [u8]>> {
    let path = request.uri().path().as_bytes();
    let mut path = percent_encoding::percent_decode(path.strip_prefix(b"/").unwrap_or(path))
        .decode_utf8_lossy()
        .into_owned();
    if cfg!(unix) && !path.starts_with('/') {
        path.insert(0, '/');
    }
    let safe = PathBuf::from(&path);
    if !app.asset_protocol_scope().is_allowed(&safe) {
        return Response::builder()
            .status(StatusCode::FORBIDDEN)
            .body(Cow::Borrowed(b"forbidden".as_slice()))
            .unwrap();
    }

    if safe.extension().and_then(|ext| ext.to_str()) == Some("m3u8") {
        return playlist_response(&safe, request.uri());
    }

    let range = request
        .headers()
        .get(RANGE)
        .and_then(|value| value.to_str().ok());
    match read_media_chunk(&safe, range) {
        Ok((status, headers, body)) => {
            let mut builder = Response::builder().status(status);
            for (key, value) in headers {
                builder = builder.header(key, value);
            }
            builder
                .header("Access-Control-Allow-Origin", "*")
                .body(Cow::Owned(body))
                .unwrap()
        }
        Err(_) => Response::builder()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .body(Cow::Borrowed(b"range not satisfiable".as_slice()))
            .unwrap(),
    }
}

#[tauri::command(async)]
pub fn prepare_media(app: AppHandle, path: String) -> Result<String, String> {
    let source = PathBuf::from(&path);
    if !source.is_file() {
        return Err("missing".into());
    }
    let playable = if needs_browser_transcode(&source) {
        let cache_root = app.path().app_cache_dir().map_err(|e| e.to_string())?;
        prepare_hls_in_dir(&cache_root, &source)?
    } else {
        source
    };
    if let Some(parent) = playable.parent() {
        let _ = app.asset_protocol_scope().allow_directory(parent, true);
    }
    let _ = app.asset_protocol_scope().allow_file(&playable);
    Ok(playable.to_string_lossy().into_owned())
}

fn inflight() -> &'static Mutex<HashSet<PathBuf>> {
    static JOBS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(HashSet::new()))
}

pub fn hls_dir_for(cache_root: &Path, source: &Path) -> Result<PathBuf, String> {
    Ok(cache_root.join("playback").join(cache_name(source)?))
}

pub fn prepare_hls_in_dir(cache_root: &Path, source: &Path) -> Result<PathBuf, String> {
    let cache = hls_dir_for(cache_root, source)?;
    std::fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    let playlist = cache.join("index.m3u8");
    if playlist_ready(&playlist) {
        return Ok(playlist);
    }

    {
        let mut jobs = inflight().lock().unwrap();
        if jobs.insert(cache.clone()) {
            if let Err(err) = start_hls(source, &cache) {
                jobs.remove(&cache);
                return Err(err);
            }
        }
    }

    for _ in 0..150 {
        if playlist_ready(&playlist) {
            return Ok(playlist);
        }
        if !inflight().lock().unwrap().contains(&cache) {
            break;
        }
        thread::sleep(Duration::from_millis(200));
    }
    Err("Could not convert this video for playback.".into())
}

fn playlist_ready(playlist: &Path) -> bool {
    std::fs::read_to_string(playlist)
        .map(|text| text.contains(".ts"))
        .unwrap_or(false)
}

fn start_hls(source: &Path, cache: &Path) -> Result<(), String> {
    let playlist = cache.join("index.m3u8");
    let segments = cache.join("seg%03d.ts");
    let use_videotoolbox = cfg!(target_os = "macos");
    let primary = spawn_hls(source, &playlist, &segments, use_videotoolbox)?;
    let cache = cache.to_path_buf();
    let source = source.to_path_buf();
    thread::spawn(move || {
        let mut child = primary;
        let ok = child.wait().map(|status| status.success()).unwrap_or(false);
        if !ok && use_videotoolbox {
            if let Ok(mut fallback) = spawn_hls(
                &source,
                &cache.join("index.m3u8"),
                &cache.join("seg%03d.ts"),
                false,
            ) {
                let _ = fallback.wait();
            }
        }
        inflight().lock().unwrap().remove(&cache);
    });
    Ok(())
}

fn spawn_hls(
    source: &Path,
    playlist: &Path,
    segments: &Path,
    videotoolbox: bool,
) -> Result<std::process::Child, String> {
    let mut cmd = Command::new(find_ffmpeg());
    cmd.args([
        "-y",
        "-i",
        &source.to_string_lossy(),
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
    ]);
    if videotoolbox {
        cmd.args(["-c:v", "h264_videotoolbox", "-pix_fmt", "yuv420p", "-b:v", "8M"]);
    } else {
        cmd.args([
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-preset",
            "veryfast",
            "-crf",
            "20",
        ]);
    }
    cmd.args([
        "-c:a",
        "aac",
        "-ac",
        "2",
        "-f",
        "hls",
        "-hls_time",
        "4",
        "-hls_playlist_type",
        "event",
        "-hls_flags",
        "temp_file",
        "-hls_segment_filename",
        &segments.to_string_lossy(),
        &playlist.to_string_lossy(),
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null())
    .spawn()
    .map_err(|_| "ffmpeg is required to play this video format.".to_string())
}

fn cache_name(source: &Path) -> Result<String, String> {
    let meta = source.metadata().map_err(|e| e.to_string())?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let stem = source
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("video");
    Ok(format!("{stem}-{}-{modified}", meta.len()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn mkv_and_avi_need_transcode_mp4_does_not() {
        assert!(needs_browser_transcode(Path::new("episode.mkv")));
        assert!(needs_browser_transcode(Path::new("clip.AVI")));
        assert!(!needs_browser_transcode(Path::new("lesson.mp4")));
        assert!(!needs_browser_transcode(Path::new("lesson.webm")));
    }

    #[test]
    fn range_request_returns_only_the_asked_bytes() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("big.bin");
        fs::write(&path, vec![7u8; 3 * 1024 * 1024]).unwrap();

        let (status, headers, body) = read_media_chunk(&path, Some("bytes=0-3")).unwrap();
        assert_eq!(status, 206);
        assert_eq!(body, vec![7, 7, 7, 7]);
        assert!(headers
            .iter()
            .any(|(k, v)| k == "content-range" && v.starts_with("bytes 0-3/")));
    }

    #[test]
    fn playlist_rewrites_relative_segments_against_an_encoded_path() {
        let uri = "stream://localhost/%2FUsers%2Fme%2Fplayback%2Findex.m3u8";
        let out = rewrite_playlist("#EXTM3U\nseg000.ts\n", uri);
        assert!(out.contains("stream://localhost/%2FUsers%2Fme%2Fplayback%2Fseg000.ts"));
        assert!(!out.lines().any(|line| line == "seg000.ts"));
    }

    #[test]
    fn request_without_range_does_not_load_a_multi_megabyte_file() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("big.bin");
        fs::write(&path, vec![9u8; 3 * 1024 * 1024]).unwrap();

        let (status, _headers, body) = read_media_chunk(&path, None).unwrap();
        assert_eq!(status, 206);
        assert!(body.len() <= 1024 * 1024);
        assert!(body.len() < 3 * 1024 * 1024);
    }
}
