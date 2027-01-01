use std::borrow::Cow;
use std::collections::HashSet;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::http::{header::*, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, UriSchemeContext, UriSchemeResponder};

const MAX_CHUNK: u64 = 1024 * 1024;
const TRANSCODE_EXTS: &[&str] = &["mkv", "avi", "wmv", "ts", "mpg", "mpeg"];
const TEXT_SUB_CODECS: &[&str] = &[
    "subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text", "utf8",
];
const TOOL_SEARCH_DIRS: &[&str] = &["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTrackInfo {
    pub index: usize,
    pub label: String,
    pub language: Option<String>,
    pub default: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleFile {
    pub id: String,
    pub label: String,
    pub language: Option<String>,
    pub default: bool,
    pub path: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedMedia {
    pub path: String,
    pub audio_tracks: Vec<AudioTrackInfo>,
    pub active_audio: usize,
    pub subtitles: Vec<SubtitleFile>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct ProbedTracks {
    audio: Vec<AudioTrackInfo>,
    embedded_subs: Vec<EmbeddedSubInfo>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct EmbeddedSubInfo {
    sub_index: usize,
    id: String,
    label: String,
    language: Option<String>,
    default: bool,
}

pub fn needs_browser_transcode(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| TRANSCODE_EXTS.contains(&ext.to_lowercase().as_str()))
        .unwrap_or(false)
}

pub fn find_tool(name: &str) -> PathBuf {
    let binary = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    };
    if let Some(found) = find_on_path(&binary) {
        return found;
    }
    for dir in TOOL_SEARCH_DIRS {
        let candidate = Path::new(dir).join(&binary);
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from(binary)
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

fn vtt_response(path: &Path) -> Response<Cow<'static, [u8]>> {
    let Ok(vtt) = crate::vtt::read_sanitized(path) else {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Cow::Borrowed(b"missing".as_slice()))
            .unwrap();
    };
    let bytes = vtt.into_bytes();
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "text/vtt; charset=utf-8")
        .header("Access-Control-Allow-Origin", "*")
        .header(CONTENT_LENGTH, bytes.len())
        .body(Cow::Owned(bytes))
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
        "vtt" => "text/vtt; charset=utf-8".into(),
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

    match safe.extension().and_then(|ext| ext.to_str()) {
        Some("m3u8") => return playlist_response(&safe, request.uri()),
        Some("vtt") => return vtt_response(&safe),
        _ => {}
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
pub fn prepare_media(
    app: AppHandle,
    path: String,
    audio_track: Option<usize>,
) -> Result<PreparedMedia, String> {
    let source = PathBuf::from(&path);
    if !source.is_file() {
        return Err("missing".into());
    }
    let cache_root = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    let (audio_tracks, subtitles) = prepare_tracks_in_dir(&cache_root, &source)?;
    let active_audio = resolve_audio_index(&audio_tracks, audio_track);

    let needs_hls = needs_browser_transcode(&source) || active_audio > 0;
    let playable = if needs_hls {
        prepare_hls_in_dir(&cache_root, &source, active_audio)?
    } else {
        source.clone()
    };

    if let Some(parent) = playable.parent() {
        let _ = app.asset_protocol_scope().allow_directory(parent, true);
    }
    let _ = app.asset_protocol_scope().allow_file(&playable);
    if let Ok(subs_dir) = subs_dir_for(&cache_root, &source) {
        let _ = app.asset_protocol_scope().allow_directory(&subs_dir, true);
    }

    Ok(PreparedMedia {
        path: playable.to_string_lossy().into_owned(),
        audio_tracks,
        active_audio,
        subtitles,
    })
}

pub fn resolve_audio_index(tracks: &[AudioTrackInfo], requested: Option<usize>) -> usize {
    if let Some(idx) = requested {
        if idx < tracks.len() {
            return idx;
        }
    }
    tracks
        .iter()
        .find(|t| t.default)
        .map(|t| t.index)
        .unwrap_or(0)
}

fn inflight() -> &'static Mutex<HashSet<PathBuf>> {
    static JOBS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(HashSet::new()))
}

pub fn hls_dir_for(cache_root: &Path, source: &Path) -> Result<PathBuf, String> {
    Ok(cache_root.join("playback").join(cache_name(source)?))
}

pub fn hls_audio_dir(base_dir: &Path, audio_track: usize) -> PathBuf {
    if audio_track == 0 {
        base_dir.to_path_buf()
    } else {
        base_dir.join(format!("audio_{audio_track}"))
    }
}

pub fn subs_dir_for(cache_root: &Path, source: &Path) -> Result<PathBuf, String> {
    Ok(hls_dir_for(cache_root, source)?.join("subs"))
}

pub fn prepare_tracks_in_dir(
    cache_root: &Path,
    source: &Path,
) -> Result<(Vec<AudioTrackInfo>, Vec<SubtitleFile>), String> {
    let subs_dir = subs_dir_for(cache_root, source)?;
    std::fs::create_dir_all(&subs_dir).map_err(|e| e.to_string())?;
    let probed = load_or_probe_tracks(source, &subs_dir);
    extract_embedded_subtitles(source, &subs_dir, &probed.embedded_subs);

    let mut subtitles: Vec<SubtitleFile> = Vec::new();
    for sub in &probed.embedded_subs {
        let vtt_path = subs_dir.join(format!("{}.vtt", sub.id));
        if vtt_path.is_file() {
            subtitles.push(SubtitleFile {
                id: sub.id.clone(),
                label: sub.label.clone(),
                language: sub.language.clone(),
                default: sub.default,
                path: vtt_path.to_string_lossy().into_owned(),
            });
        }
    }

    for side in collect_sidecar_subtitles(source, &subs_dir) {
        subtitles.push(side);
    }

    Ok((probed.audio, subtitles))
}

fn load_or_probe_tracks(source: &Path, subs_dir: &Path) -> ProbedTracks {
    let meta_path = subs_dir.join("tracks.json");
    if let Ok(raw) = std::fs::read_to_string(&meta_path) {
        if let Ok(parsed) = serde_json::from_str::<ProbedTracks>(&raw) {
            return parsed;
        }
    }
    let probed = probe_tracks(source).unwrap_or_default();
    if let Ok(json) = serde_json::to_string(&probed) {
        let _ = std::fs::write(&meta_path, json);
    }
    probed
}

#[derive(Deserialize)]
struct FfprobeOutput {
    #[serde(default)]
    streams: Vec<FfprobeStream>,
}

#[derive(Deserialize)]
struct FfprobeStream {
    #[serde(default)]
    codec_type: String,
    #[serde(default)]
    codec_name: String,
    #[serde(default)]
    tags: std::collections::HashMap<String, String>,
    #[serde(default)]
    disposition: FfprobeDisposition,
}

#[derive(Default, Deserialize)]
struct FfprobeDisposition {
    #[serde(default)]
    default: u8,
}

fn probe_tracks(source: &Path) -> Option<ProbedTracks> {
    let output = Command::new(find_tool("ffprobe"))
        .args([
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_streams",
            &source.to_string_lossy(),
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let parsed: FfprobeOutput = serde_json::from_slice(&output.stdout).ok()?;
    let mut audio = Vec::new();
    let mut embedded_subs = Vec::new();
    let mut audio_idx = 0usize;
    let mut sub_idx = 0usize;

    for stream in parsed.streams {
        let raw_lang = tag_ci(&stream.tags, "language");
        let title = tag_ci(&stream.tags, "title")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let (lang_code, lang_name) = normalize_language(raw_lang.as_deref());

        match stream.codec_type.as_str() {
            "audio" => {
                let label = title
                    .or(lang_name)
                    .unwrap_or_else(|| format!("Audio {}", audio_idx + 1));
                audio.push(AudioTrackInfo {
                    index: audio_idx,
                    label,
                    language: lang_code,
                    default: stream.disposition.default == 1,
                });
                audio_idx += 1;
            }
            "subtitle" => {
                let codec = stream.codec_name.to_lowercase();
                if TEXT_SUB_CODECS.contains(&codec.as_str()) {
                    let label = title
                        .or(lang_name)
                        .unwrap_or_else(|| format!("Subtitle {}", embedded_subs.len() + 1));
                    embedded_subs.push(EmbeddedSubInfo {
                        sub_index: sub_idx,
                        id: format!("emb_{sub_idx}"),
                        label,
                        language: lang_code,
                        default: stream.disposition.default == 1,
                    });
                }
                sub_idx += 1;
            }
            _ => {}
        }
    }

    Some(ProbedTracks {
        audio,
        embedded_subs,
    })
}

fn tag_ci(tags: &std::collections::HashMap<String, String>, key: &str) -> Option<String> {
    tags.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.clone())
}

fn normalize_language(raw: Option<&str>) -> (Option<String>, Option<String>) {
    let Some(code) = raw.map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty() && s != "und") else {
        return (None, None);
    };
    let mapped = match code.as_str() {
        "por" | "pt" | "pt-br" | "pt-pt" => ("pt", "Portuguese"),
        "eng" | "en" | "en-us" | "en-gb" => ("en", "English"),
        "spa" | "es" => ("es", "Spanish"),
        "fre" | "fra" | "fr" => ("fr", "French"),
        "ger" | "deu" | "de" => ("de", "German"),
        "ita" | "it" => ("it", "Italian"),
        "jpn" | "ja" => ("ja", "Japanese"),
        "kor" | "ko" => ("ko", "Korean"),
        "zho" | "chi" | "zh" => ("zh", "Chinese"),
        "rus" | "ru" => ("ru", "Russian"),
        other => return (Some(other.to_string()), Some(other.to_uppercase())),
    };
    (Some(mapped.0.to_string()), Some(mapped.1.to_string()))
}

fn extract_embedded_subtitles(source: &Path, subs_dir: &Path, subs: &[EmbeddedSubInfo]) {
    if subs.is_empty() {
        return;
    }
    let missing: Vec<&EmbeddedSubInfo> = subs
        .iter()
        .filter(|s| !subs_dir.join(format!("{}.vtt", s.id)).is_file())
        .collect();
    if missing.is_empty() {
        return;
    }

    let mut cmd = Command::new(find_tool("ffmpeg"));
    cmd.args(["-v", "error", "-y", "-i", &source.to_string_lossy()]);
    for sub in &missing {
        let out = subs_dir.join(format!("{}.vtt", sub.id));
        cmd.args([
            "-map",
            &format!("0:s:{}", sub.sub_index),
            "-c:s",
            "webvtt",
            &out.to_string_lossy(),
        ]);
    }
    let _ = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn collect_sidecar_subtitles(source: &Path, subs_dir: &Path) -> Vec<SubtitleFile> {
    let (Some(parent), Some(stem)) = (
        source.parent(),
        source.file_stem().and_then(|s| s.to_str()),
    ) else {
        return Vec::new();
    };
    let stem_lower = stem.to_lowercase();
    let Ok(entries) = std::fs::read_dir(parent) else {
        return Vec::new();
    };

    let mut candidates: Vec<(String, PathBuf, String)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_lowercase())
            .unwrap_or_default();
        if ext != "srt" && ext != "vtt" {
            continue;
        }
        let Some(sub_stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let sub_lower = sub_stem.to_lowercase();
        let suffix = if sub_lower == stem_lower {
            String::new()
        } else if let Some(rest) = sub_lower.strip_prefix(&format!("{stem_lower}.")) {
            rest.to_string()
        } else {
            continue;
        };
        candidates.push((suffix, path, ext));
    }
    candidates.sort_by(|a, b| a.0.cmp(&b.0));

    let mut out = Vec::new();
    for (idx, (suffix, path, ext)) in candidates.into_iter().enumerate() {
        let id = format!("side_{idx}");
        let dest = subs_dir.join(format!("{id}.vtt"));
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let vtt = if ext == "srt" { srt_to_vtt(&raw) } else { raw };
        if std::fs::write(&dest, vtt).is_err() {
            continue;
        }
        let (language, lang_name) = normalize_language(if suffix.is_empty() {
            None
        } else {
            Some(suffix.as_str())
        });
        let label = lang_name.unwrap_or_else(|| {
            if suffix.is_empty() {
                "Subtitles".to_string()
            } else {
                suffix
            }
        });
        out.push(SubtitleFile {
            id,
            label,
            language,
            default: false,
            path: dest.to_string_lossy().into_owned(),
        });
    }
    out
}

pub fn srt_to_vtt(srt: &str) -> String {
    let clean = srt.strip_prefix('\u{feff}').unwrap_or(srt).replace("\r\n", "\n");
    let mut out = String::from("WEBVTT\n\n");
    for line in clean.lines() {
        if line.contains("-->") {
            out.push_str(&line.replace(',', "."));
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    out
}

pub fn prepare_hls_in_dir(
    cache_root: &Path,
    source: &Path,
    audio_track: usize,
) -> Result<PathBuf, String> {
    let base = hls_dir_for(cache_root, source)?;
    let cache = hls_audio_dir(&base, audio_track);
    std::fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    let playlist = cache.join("index.m3u8");
    if playlist_ready(&playlist) {
        return Ok(playlist);
    }

    {
        let mut jobs = inflight().lock().unwrap();
        if jobs.insert(cache.clone()) {
            if let Err(err) = start_hls(source, &cache, audio_track) {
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

fn start_hls(source: &Path, cache: &Path, audio_track: usize) -> Result<(), String> {
    let playlist = cache.join("index.m3u8");
    let segments = cache.join("seg%03d.ts");
    let copy_video = !needs_browser_transcode(source);
    let use_videotoolbox = cfg!(target_os = "macos") && !copy_video;
    let primary = spawn_hls(source, &playlist, &segments, audio_track, copy_video, use_videotoolbox)?;
    let cache = cache.to_path_buf();
    let source = source.to_path_buf();
    thread::spawn(move || {
        let mut child = primary;
        let ok = child.wait().map(|status| status.success()).unwrap_or(false);
        if !ok && (use_videotoolbox || copy_video) {
            if let Ok(mut fallback) = spawn_hls(
                &source,
                &cache.join("index.m3u8"),
                &cache.join("seg%03d.ts"),
                audio_track,
                false,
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
    audio_track: usize,
    copy_video: bool,
    videotoolbox: bool,
) -> Result<std::process::Child, String> {
    let audio_map = format!("0:a:{audio_track}?");
    let mut cmd = Command::new(find_tool("ffmpeg"));
    cmd.args([
        "-y",
        "-i",
        &source.to_string_lossy(),
        "-map",
        "0:v:0",
        "-map",
        &audio_map,
    ]);
    if copy_video {
        cmd.args(["-c:v", "copy"]);
    } else if videotoolbox {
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

    #[test]
    fn desktop_subtitle_response_has_markup_made_inert() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("side_0.vtt");
        fs::write(
            &path,
            "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n&lt;img src=x onerror=alert(1)&gt;\n",
        )
        .unwrap();

        let response = vtt_response(&path);
        let body = String::from_utf8(response.body().to_vec()).unwrap();
        assert!(body.contains("&amp;lt;img src=x onerror=alert(1)>"));
        assert!(!body.contains("\n&lt;img"));
        assert_eq!(
            response.headers().get(CONTENT_LENGTH).unwrap().to_str().unwrap(),
            body.len().to_string()
        );
    }

    #[test]
    fn converts_srt_timestamps_and_bom_to_webvtt() {
        let srt = "\u{feff}1\r\n00:00:01,500 --> 00:00:04,250\r\nOlá, mundo!\r\n";
        let vtt = srt_to_vtt(srt);
        assert!(vtt.starts_with("WEBVTT\n\n"));
        assert!(vtt.contains("00:00:01.500 --> 00:00:04.250"));
        assert!(vtt.contains("Olá, mundo!"));
    }

    #[test]
    fn collects_sidecar_srt_and_vtt_subtitles_for_a_video() {
        let dir = tempdir().unwrap();
        let video = dir.path().join("lesson.mp4");
        fs::write(&video, b"mp4").unwrap();
        fs::write(
            dir.path().join("lesson.pt.srt"),
            "1\n00:00:01,000 --> 00:00:02,000\nOi\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("lesson.en.vtt"),
            "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n",
        )
        .unwrap();
        fs::write(dir.path().join("other.srt"), "ignored").unwrap();

        let subs_dir = dir.path().join("subs");
        fs::create_dir_all(&subs_dir).unwrap();
        let found = collect_sidecar_subtitles(&video, &subs_dir);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].language.as_deref(), Some("en"));
        assert_eq!(found[1].language.as_deref(), Some("pt"));
        assert!(fs::read_to_string(&found[1].path).unwrap().starts_with("WEBVTT"));
    }
}
