pub mod allowlist;
pub mod jwt;
mod oauth;
pub mod paths;
pub mod routes;
pub mod signing;

pub use oauth::await_oauth_code;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use allowlist::Allowlist;
use jwt::JwksCache;
use routes::{AppState, Libraries};

pub const PORT: u16 = 8787;
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);
const HEARTBEAT_TICK: Duration = Duration::from_secs(45);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfig {
    pub supabase_url: String,
    pub supabase_key: String,
    pub allowed_origins: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedLibrary {
    pub id: String,
    pub root: String,
}

#[derive(Default)]
pub struct ServerState {
    libraries: Libraries,
    running: tokio::sync::Mutex<Option<RunningServer>>,
}

pub(super) struct RunningServer {
    stop: oneshot::Sender<()>,
    task: JoinHandle<()>,
    heartbeat: Option<JoinHandle<()>>,
}

impl RunningServer {
    pub(super) async fn shutdown(self) {
        if let Some(heartbeat) = self.heartbeat {
            heartbeat.abort();
        }
        let _ = self.stop.send(());
        // axum closes the listener as soon as the signal fires; the bounded
        // wait only lets in-flight responses finish without hanging the caller.
        let mut task = self.task;
        if tokio::time::timeout(SHUTDOWN_GRACE, &mut task).await.is_err() {
            task.abort();
            let _ = task.await;
        }
    }
}

pub(super) async fn bind() -> Result<TcpListener, String> {
    TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], PORT)))
        .await
        .map_err(|_| format!("Port {PORT} is already in use. Close the program using it and try again."))
}

pub(super) fn spawn_server(listener: TcpListener, router: Router) -> RunningServer {
    let (stop, stop_rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async {
                let _ = stop_rx.await;
            })
            .await;
    });
    RunningServer {
        stop,
        task,
        heartbeat: None,
    }
}

fn spawn_heartbeat_ticker(app: AppHandle) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(HEARTBEAT_TICK);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        interval.tick().await;
        loop {
            interval.tick().await;
            let _ = app.emit("sharing:heartbeat-tick", ());
        }
    })
}

#[tauri::command]
pub async fn server_start(
    app: AppHandle,
    server: State<'_, ServerState>,
    config: ServerConfig,
) -> Result<u16, String> {
    let mut running = server.running.lock().await;
    if running.is_some() {
        return Ok(PORT);
    }
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let cache_dir = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    let secret = signing::load_or_create_secret(&data_dir)
        .map_err(|e| format!("Could not read the share secret: {e}"))?;
    let http = reqwest::Client::new();
    let state = AppState {
        secret: Arc::new(secret),
        libraries: server.libraries.clone(),
        cache_dir,
        jwks: Arc::new(JwksCache::new(&config.supabase_url, http.clone())),
        allowlist: Arc::new(Allowlist::new(&config.supabase_url, &config.supabase_key, http)),
    };
    let router = routes::router(state, &config.allowed_origins).merge(oauth::callback_router());
    let mut handle = spawn_server(bind().await?, router);
    handle.heartbeat = Some(spawn_heartbeat_ticker(app));
    *running = Some(handle);
    oauth::SHARING_SERVER_UP.store(true, Ordering::SeqCst);
    Ok(PORT)
}

#[tauri::command]
pub async fn server_stop(server: State<'_, ServerState>) -> Result<(), String> {
    let Some(running) = server.running.lock().await.take() else {
        return Ok(());
    };
    oauth::SHARING_SERVER_UP.store(false, Ordering::SeqCst);
    running.shutdown().await;
    Ok(())
}

// A root that no longer exists is dropped rather than failing the whole call.
#[tauri::command(async)]
pub fn server_set_libraries(server: State<'_, ServerState>, libraries: Vec<SharedLibrary>) {
    let roots = libraries
        .into_iter()
        .filter_map(|library| {
            let root = PathBuf::from(library.root).canonicalize().ok()?;
            Some((library.id, root))
        })
        .collect();
    *server.libraries.write().unwrap() = roots;
}
