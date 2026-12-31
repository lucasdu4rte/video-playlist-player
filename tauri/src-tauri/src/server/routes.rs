use std::collections::HashMap;
use std::path::{Path as FsPath, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{FromRequestParts, Path, Query, Request, State};
use axum::http::header::{
    ACCEPT_RANGES, AUTHORIZATION, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE,
    RANGE,
};
use axum::http::request::Parts;
use axum::http::{HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tower::ServiceExt;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::services::ServeFile;

use super::allowlist::Allowlist;
use super::jwt::{verify_token, Claims, JwksCache};
use super::paths::resolve_media_path;
use super::signing::{sign, verify};
use crate::media::{self, AudioTrackInfo};
use crate::{build_tree, Node};

const MEDIA_URL_TTL_SECS: u64 = 12 * 60 * 60;
const DEV_ORIGIN: &str = "http://localhost:1420";
// RFC 3986 unreserved characters stay readable; everything else is escaped.
const PATH_SEGMENT: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');

pub type Libraries = Arc<RwLock<HashMap<String, PathBuf>>>;

#[derive(Clone)]
pub struct AppState {
    pub secret: Arc<Vec<u8>>,
    pub libraries: Libraries,
    pub cache_dir: PathBuf,
    pub jwks: Arc<JwksCache>,
    pub allowlist: Arc<Allowlist>,
}

impl AppState {
    fn library_root(&self, id: &str) -> Option<PathBuf> {
        self.libraries.read().unwrap().get(id).cloned()
    }
}

pub fn router(state: AppState, allowed_origins: &[String]) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/api/tree/{library}", get(tree))
        .route("/api/sign", post(sign_media))
        .route("/media/{library}/{*rel}", get(media))
        .route("/hls/{library}/{*rest}", get(hls))
        .route("/sub/{library}/{*rest}", get(subtitle))
        .layer(cors(allowed_origins))
        .with_state(state)
}

fn cors(allowed_origins: &[String]) -> CorsLayer {
    let dev_origin = cfg!(debug_assertions).then_some(DEV_ORIGIN);
    let origins: Vec<HeaderValue> = allowed_origins
        .iter()
        .map(String::as_str)
        .chain(dev_origin)
        .filter_map(|origin| origin.parse().ok())
        .collect();
    CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([AUTHORIZATION, CONTENT_TYPE, RANGE])
        .expose_headers([CONTENT_RANGE, ACCEPT_RANGES, CONTENT_LENGTH])
}

/// A signed-in caller whose email is on the allowlist.
pub struct Viewer(Claims);

impl FromRequestParts<AppState> for Viewer {
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, StatusCode> {
        let token = parts
            .headers
            .get(AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .ok_or(StatusCode::UNAUTHORIZED)?;
        let claims = verify_token(&state.jwks, token)
            .await
            .map_err(|_| StatusCode::UNAUTHORIZED)?;
        if !state.allowlist.is_allowed(&claims.sub, token).await {
            return Err(StatusCode::UNAUTHORIZED);
        }
        Ok(Viewer(claims))
    }
}

async fn health() -> Json<Value> {
    Json(json!({ "ok": true }))
}

async fn tree(
    _viewer: Viewer,
    State(state): State<AppState>,
    Path(library): Path<String>,
) -> Result<Json<Vec<Node>>, StatusCode> {
    let root = state.library_root(&library).ok_or(StatusCode::NOT_FOUND)?;
    let nodes = tokio::task::spawn_blocking(move || {
        let mut nodes = build_tree(&root);
        relativize(&mut nodes, &root);
        nodes
    })
    .await
    .map_err(|_| StatusCode::NOT_FOUND)?;
    Ok(Json(nodes))
}

fn relativize(nodes: &mut [Node], root: &FsPath) {
    for node in nodes {
        node.path = rel_path(FsPath::new(&node.path), root);
        if let Some(children) = node.children.as_mut() {
            relativize(children, root);
        }
    }
}

fn rel_path(path: &FsPath, root: &FsPath) -> String {
    path.strip_prefix(root)
        .unwrap_or(FsPath::new(""))
        .components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignRequest {
    library: String,
    path: String,
    #[serde(default)]
    audio_track: Option<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SignedSubtitle {
    id: String,
    label: String,
    language: Option<String>,
    default: bool,
    url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SignResponse {
    url: String,
    audio_tracks: Vec<AudioTrackInfo>,
    active_audio: usize,
    subtitles: Vec<SignedSubtitle>,
}

async fn sign_media(
    Viewer(claims): Viewer,
    State(state): State<AppState>,
    Json(request): Json<SignRequest>,
) -> Result<Json<SignResponse>, StatusCode> {
    let root = state.library_root(&request.library).ok_or(StatusCode::NOT_FOUND)?;
    let file = resolve_media_path(&root, &request.path).map_err(|_| StatusCode::NOT_FOUND)?;
    let exp = unix_now() + MEDIA_URL_TTL_SECS;
    let sig = sign(&state.secret, &claims.sub, &request.library, &request.path, exp);
    let encoded_lib = encode_segment(&request.library);
    let encoded_rel = request
        .path
        .split('/')
        .map(encode_segment)
        .collect::<Vec<_>>()
        .join("/");
    let query = format!("u={}&exp={exp}&sig={sig}", encode_segment(&claims.sub));

    let cache_dir = state.cache_dir.clone();
    let track_file = file.clone();
    let (audio_tracks, sub_files) =
        tokio::task::spawn_blocking(move || media::prepare_tracks_in_dir(&cache_dir, &track_file))
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .unwrap_or_default();
    let active_audio = media::resolve_audio_index(&audio_tracks, request.audio_track);

    let needs_hls = media::needs_browser_transcode(&file) || active_audio > 0;
    let url = if needs_hls {
        let cache_dir = state.cache_dir.clone();
        tokio::task::spawn_blocking(move || {
            media::prepare_hls_in_dir(&cache_dir, &file, active_audio)
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .map_err(|_| StatusCode::UNPROCESSABLE_ENTITY)?;
        if active_audio == 0 {
            format!("/hls/{encoded_lib}/{encoded_rel}/index.m3u8?{query}")
        } else {
            format!("/hls/{encoded_lib}/{encoded_rel}/index.m3u8?{query}&a={active_audio}")
        }
    } else {
        format!("/media/{encoded_lib}/{encoded_rel}?{query}")
    };

    let subtitles = sub_files
        .into_iter()
        .map(|sub| {
            let sub_url = format!(
                "/sub/{encoded_lib}/{encoded_rel}/{}.vtt?{query}",
                encode_segment(&sub.id)
            );
            SignedSubtitle {
                id: sub.id,
                label: sub.label,
                language: sub.language,
                default: sub.default,
                url: sub_url,
            }
        })
        .collect();

    Ok(Json(SignResponse {
        url,
        audio_tracks,
        active_audio,
        subtitles,
    }))
}

fn encode_segment(segment: &str) -> String {
    utf8_percent_encode(segment, PATH_SEGMENT).to_string()
}

// Missing parameters deserialize to values that fail verification, so they
// surface as 401 rather than axum's 400.
#[derive(Deserialize)]
struct MediaQuery {
    #[serde(default)]
    u: String,
    #[serde(default)]
    exp: u64,
    #[serde(default)]
    sig: String,
    #[serde(default)]
    a: usize,
}

async fn media(
    State(state): State<AppState>,
    Path((library, rel)): Path<(String, String)>,
    Query(query): Query<MediaQuery>,
    request: Request,
) -> Response {
    let now = unix_now();
    if !verify(&state.secret, &query.u, &library, &rel, query.exp, &query.sig, now) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(root) = state.library_root(&library) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(file) = resolve_media_path(&root, &rel) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match ServeFile::new(file).oneshot(request).await {
        Ok(response) => response.into_response(),
        Err(never) => match never {},
    }
}

fn is_hls_segment(name: &str) -> bool {
    name.strip_prefix("seg")
        .and_then(|s| s.strip_suffix(".ts"))
        .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
}

fn is_subtitle_asset(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".vtt") else {
        return false;
    };
    let digits = stem
        .strip_prefix("emb_")
        .or_else(|| stem.strip_prefix("side_"));
    digits.is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit()))
}

fn rewrite_web_playlist(text: &str, query: &MediaQuery) -> String {
    let audio_param = if query.a > 0 {
        format!("&a={}", query.a)
    } else {
        String::new()
    };
    let suffix = format!(
        "?u={}&exp={}&sig={}{audio_param}",
        encode_segment(&query.u),
        query.exp,
        encode_segment(&query.sig),
    );
    text.lines()
        .map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                line.to_string()
            } else {
                format!("{trimmed}{suffix}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n"
}

fn serve_hls_playlist(playlist_path: &FsPath, query: &MediaQuery) -> Response {
    let Ok(text) = std::fs::read_to_string(playlist_path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let rewritten = rewrite_web_playlist(&text, query);
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "application/vnd.apple.mpegurl")
        .header(CACHE_CONTROL, "no-store")
        .body(Body::from(rewritten))
        .unwrap()
}

async fn hls(
    State(state): State<AppState>,
    Path((library, rest)): Path<(String, String)>,
    Query(query): Query<MediaQuery>,
    request: Request,
) -> Response {
    let Some((rel, asset)) = rest.rsplit_once('/') else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let now = unix_now();
    if !verify(&state.secret, &query.u, &library, rel, query.exp, &query.sig, now) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(root) = state.library_root(&library) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(file) = resolve_media_path(&root, rel) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(base_dir) = media::hls_dir_for(&state.cache_dir, &file) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let hls_dir = media::hls_audio_dir(&base_dir, query.a);

    if asset == "index.m3u8" {
        return serve_hls_playlist(&hls_dir.join("index.m3u8"), &query);
    }
    if !is_hls_segment(asset) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let seg_path = hls_dir.join(asset);
    if !seg_path.is_file() {
        return StatusCode::NOT_FOUND.into_response();
    }
    match ServeFile::new(seg_path).oneshot(request).await {
        Ok(mut response) => {
            response
                .headers_mut()
                .insert(CONTENT_TYPE, HeaderValue::from_static("video/mp2t"));
            response.into_response()
        }
        Err(never) => match never {},
    }
}

async fn subtitle(
    State(state): State<AppState>,
    Path((library, rest)): Path<(String, String)>,
    Query(query): Query<MediaQuery>,
) -> Response {
    let Some((rel, asset)) = rest.rsplit_once('/') else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let now = unix_now();
    if !verify(&state.secret, &query.u, &library, rel, query.exp, &query.sig, now) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !is_subtitle_asset(asset) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Some(root) = state.library_root(&library) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(file) = resolve_media_path(&root, rel) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(subs_dir) = media::subs_dir_for(&state.cache_dir, &file) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(vtt) = crate::vtt::read_sanitized(&subs_dir.join(asset)) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "text/vtt; charset=utf-8")
        .body(Body::from(vtt))
        .unwrap()
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;

    const SECRET: &[u8] = b"0123456789abcdef0123456789abcdef";
    const LIBRARY: &str = "lib-1";
    const REL: &str = "Module 1/01 Intro.mp4";
    const MKV_REL: &str = "Season 01/Episode 1.mkv";

    fn app_with_cache(root: &FsPath, cache_dir: &FsPath) -> Router {
        let supabase_url = "http://127.0.0.1:54321";
        let http = reqwest::Client::new();
        let libraries = HashMap::from([(LIBRARY.to_string(), root.canonicalize().unwrap())]);
        let state = AppState {
            secret: Arc::new(SECRET.to_vec()),
            libraries: Arc::new(RwLock::new(libraries)),
            cache_dir: cache_dir.to_path_buf(),
            jwks: Arc::new(JwksCache::new(supabase_url, http.clone())),
            allowlist: Arc::new(Allowlist::new(supabase_url, "test-key", http)),
        };
        router(state, &[])
    }

    fn app(root: &FsPath) -> Router {
        app_with_cache(root, root)
    }

    fn library() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("Module 1")).unwrap();
        std::fs::write(dir.path().join(REL), b"0123456789").unwrap();
        std::fs::create_dir_all(dir.path().join("Season 01")).unwrap();
        std::fs::write(dir.path().join(MKV_REL), b"fake-mkv-bytes").unwrap();
        dir
    }

    fn signed_uri(rel: &str) -> String {
        let exp = unix_now() + 60;
        let sig = sign(SECRET, "user-1", LIBRARY, rel, exp);
        let encoded = rel.split('/').map(encode_segment).collect::<Vec<_>>().join("/");
        format!("/media/{LIBRARY}/{encoded}?u=user-1&exp={exp}&sig={sig}")
    }

    fn signed_hls_uri(rel: &str, asset: &str, audio: usize) -> String {
        let exp = unix_now() + 60;
        let sig = sign(SECRET, "user-1", LIBRARY, rel, exp);
        let encoded = rel.split('/').map(encode_segment).collect::<Vec<_>>().join("/");
        let extra = if audio > 0 { format!("&a={audio}") } else { String::new() };
        format!("/hls/{LIBRARY}/{encoded}/{asset}?u=user-1&exp={exp}&sig={sig}{extra}")
    }

    fn signed_sub_uri(rel: &str, asset: &str) -> String {
        let exp = unix_now() + 60;
        let sig = sign(SECRET, "user-1", LIBRARY, rel, exp);
        let encoded = rel.split('/').map(encode_segment).collect::<Vec<_>>().join("/");
        format!("/sub/{LIBRARY}/{encoded}/{asset}?u=user-1&exp={exp}&sig={sig}")
    }

    async fn get(app: Router, uri: &str, range: Option<&str>) -> Response {
        let mut request = Request::builder().uri(uri);
        if let Some(range) = range {
            request = request.header(RANGE, range);
        }
        app.oneshot(request.body(Body::empty()).unwrap()).await.unwrap()
    }

    #[tokio::test]
    async fn serves_a_byte_range_of_a_signed_url() {
        let lib = library();
        let response = get(app(lib.path()), &signed_uri(REL), Some("bytes=0-3")).await;
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert_eq!(&body[..], b"0123");
    }

    #[tokio::test]
    async fn rejects_an_unsigned_media_request() {
        let lib = library();
        let uri = format!("/media/{LIBRARY}/Module%201/01%20Intro.mp4");
        let response = get(app(lib.path()), &uri, None).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn hides_files_that_are_gone() {
        let lib = library();
        let uri = signed_uri("Module 1/02 Missing.mp4");
        let response = get(app(lib.path()), &uri, None).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn requires_a_bearer_for_the_tree() {
        let lib = library();
        let response = get(app(lib.path()), &format!("/api/tree/{LIBRARY}"), None).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn serves_rewritten_hls_playlist_and_signed_segments() {
        let lib = library();
        let cache = tempfile::tempdir().unwrap();
        let mkv = lib.path().join(MKV_REL);
        let base_dir = media::hls_dir_for(cache.path(), &mkv).unwrap();
        let audio1_dir = media::hls_audio_dir(&base_dir, 1);
        std::fs::create_dir_all(&audio1_dir).unwrap();
        std::fs::write(audio1_dir.join("index.m3u8"), "#EXTM3U\n#EXTINF:4.0,\nseg000.ts\n").unwrap();
        std::fs::write(audio1_dir.join("seg000.ts"), b"ts-audio-1").unwrap();

        let playlist = get(
            app_with_cache(lib.path(), cache.path()),
            &signed_hls_uri(MKV_REL, "index.m3u8", 1),
            None,
        )
        .await;
        assert_eq!(playlist.status(), StatusCode::OK);
        let text = String::from_utf8(
            to_bytes(playlist.into_body(), usize::MAX).await.unwrap().to_vec(),
        )
        .unwrap();
        assert!(text.contains("seg000.ts?u=user-1&exp="));
        assert!(text.contains("&a=1"));

        let seg = get(
            app_with_cache(lib.path(), cache.path()),
            &signed_hls_uri(MKV_REL, "seg000.ts", 1),
            None,
        )
        .await;
        assert_eq!(seg.status(), StatusCode::OK);
        assert_eq!(seg.headers().get(CONTENT_TYPE).unwrap(), "video/mp2t");
        let bytes = to_bytes(seg.into_body(), usize::MAX).await.unwrap();
        assert_eq!(&bytes[..], b"ts-audio-1");
    }

    #[tokio::test]
    async fn serves_signed_vtt_subtitles_and_rejects_bad_names() {
        let lib = library();
        let cache = tempfile::tempdir().unwrap();
        let mkv = lib.path().join(MKV_REL);
        let subs_dir = media::subs_dir_for(cache.path(), &mkv).unwrap();
        std::fs::create_dir_all(&subs_dir).unwrap();
        std::fs::write(subs_dir.join("emb_0.vtt"), "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n")
            .unwrap();

        let ok = get(
            app_with_cache(lib.path(), cache.path()),
            &signed_sub_uri(MKV_REL, "emb_0.vtt"),
            None,
        )
        .await;
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(ok.headers().get(CONTENT_TYPE).unwrap(), "text/vtt; charset=utf-8");

        let bad = get(
            app_with_cache(lib.path(), cache.path()),
            &signed_sub_uri(MKV_REL, "tracks.json"),
            None,
        )
        .await;
        assert_eq!(bad.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn serves_cached_subtitles_with_markup_made_inert() {
        let lib = library();
        let cache = tempfile::tempdir().unwrap();
        let mkv = lib.path().join(MKV_REL);
        let subs_dir = media::subs_dir_for(cache.path(), &mkv).unwrap();
        std::fs::create_dir_all(&subs_dir).unwrap();
        std::fs::write(
            subs_dir.join("emb_0.vtt"),
            "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n&lt;img src=x onerror=alert(1)&gt;\n",
        )
        .unwrap();

        let response = get(
            app_with_cache(lib.path(), cache.path()),
            &signed_sub_uri(MKV_REL, "emb_0.vtt"),
            None,
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(text.contains("&amp;lt;img src=x onerror=alert(1)&amp;gt;"));
        assert!(!text.contains("\n&lt;img"));
    }

    #[tokio::test]
    async fn rejects_invalid_or_unsigned_hls_requests() {
        let lib = library();
        let cache = tempfile::tempdir().unwrap();
        let unsigned = format!("/hls/{LIBRARY}/Season%2001/Episode%201.mkv/index.m3u8");
        assert_eq!(
            get(app_with_cache(lib.path(), cache.path()), &unsigned, None)
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            get(
                app_with_cache(lib.path(), cache.path()),
                &signed_hls_uri(MKV_REL, "secret.txt", 0),
                None,
            )
            .await
            .status(),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn relativizes_tree_paths() {
        let lib = library();
        let root = lib.path().canonicalize().unwrap();
        let mut nodes = build_tree(&root);
        relativize(&mut nodes, &root);
        let folder = &nodes[0];
        assert_eq!(folder.path, "Module 1");
        assert_eq!(folder.children.as_ref().unwrap()[0].path, REL);
    }
}
