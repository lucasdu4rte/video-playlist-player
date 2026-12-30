use std::collections::HashMap;
use std::path::{Path as FsPath, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{FromRequestParts, Path, Query, Request, State};
use axum::http::header::{
    ACCEPT_RANGES, AUTHORIZATION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, RANGE,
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
struct SignRequest {
    library: String,
    path: String,
}

#[derive(Serialize)]
struct SignResponse {
    url: String,
}

async fn sign_media(
    Viewer(claims): Viewer,
    State(state): State<AppState>,
    Json(request): Json<SignRequest>,
) -> Result<Json<SignResponse>, StatusCode> {
    let root = state.library_root(&request.library).ok_or(StatusCode::NOT_FOUND)?;
    resolve_media_path(&root, &request.path).map_err(|_| StatusCode::NOT_FOUND)?;
    let exp = unix_now() + MEDIA_URL_TTL_SECS;
    let sig = sign(&state.secret, &claims.sub, &request.library, &request.path, exp);
    let url = format!(
        "/media/{}/{}?u={}&exp={exp}&sig={sig}",
        encode_segment(&request.library),
        request.path.split('/').map(encode_segment).collect::<Vec<_>>().join("/"),
        encode_segment(&claims.sub),
    );
    Ok(Json(SignResponse { url }))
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

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{to_bytes, Body};

    const SECRET: &[u8] = b"0123456789abcdef0123456789abcdef";
    const LIBRARY: &str = "lib-1";
    const REL: &str = "Module 1/01 Intro.mp4";

    fn app(root: &FsPath) -> Router {
        let supabase_url = "http://127.0.0.1:54321";
        let http = reqwest::Client::new();
        let libraries = HashMap::from([(LIBRARY.to_string(), root.canonicalize().unwrap())]);
        let state = AppState {
            secret: Arc::new(SECRET.to_vec()),
            libraries: Arc::new(RwLock::new(libraries)),
            jwks: Arc::new(JwksCache::new(supabase_url, http.clone())),
            allowlist: Arc::new(Allowlist::new(supabase_url, "test-key", http)),
        };
        router(state, &[])
    }

    fn library() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("Module 1")).unwrap();
        std::fs::write(dir.path().join(REL), b"0123456789").unwrap();
        dir
    }

    fn signed_uri(rel: &str) -> String {
        let exp = unix_now() + 60;
        let sig = sign(SECRET, "user-1", LIBRARY, rel, exp);
        let encoded = rel.split('/').map(encode_segment).collect::<Vec<_>>().join("/");
        format!("/media/{LIBRARY}/{encoded}?u=user-1&exp={exp}&sig={sig}")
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
