mod install;

use std::io::{BufRead, BufReader};
use std::process::{Child, ChildStderr, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

const ORIGIN: &str = "http://127.0.0.1:8787";
const URL_TIMEOUT: Duration = Duration::from_secs(30);
const QUICK_TUNNEL_SUFFIX: &str = ".trycloudflare.com";
// cloudflared's own API host appears in its error lines and is never a tunnel.
const QUICK_TUNNEL_API: &str = "api.trycloudflare.com";

#[derive(Default)]
pub struct TunnelState {
    child: Mutex<Option<Child>>,
    generation: AtomicU64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatus {
    pub installed: bool,
    pub source: Option<String>,
    pub download_bytes: u64,
}

pub fn parse_tunnel_url(line: &str) -> Option<String> {
    line.split(|c: char| c.is_whitespace() || c == '"' || c == '|')
        .filter_map(|token| token.strip_prefix("https://"))
        .find(|host| host.ends_with(QUICK_TUNNEL_SUFFIX) && *host != QUICK_TUNNEL_API)
        .map(|host| format!("https://{host}"))
}

#[tauri::command(async)]
pub fn tunnel_status(app: AppHandle) -> TunnelStatus {
    install::status(&app)
}

#[tauri::command]
pub async fn tunnel_install(app: AppHandle) -> Result<(), String> {
    install::install(&app).await
}

// Holds the state lock for the whole start so a second start (or a stop)
// waits instead of racing a half-started process.
#[tauri::command(async)]
pub fn tunnel_start(app: AppHandle) -> Result<String, String> {
    let (binary, _) = install::locate(&app).ok_or("cloudflared is not installed")?;
    let state = app.state::<TunnelState>();
    let mut running = state.child.lock().map_err(|_| "tunnel state is unavailable")?;
    let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
    if let Some(previous) = running.take() {
        stop_child(previous);
    }

    let mut child = install::quiet_command(&binary)
        .args(["tunnel", "--no-autoupdate", "--url", ORIGIN])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("could not start cloudflared: {e}"))?;
    let stderr = child.stderr.take().ok_or("cloudflared has no stderr pipe")?;
    let (url_tx, url_rx) = mpsc::channel();
    let watch_app = app.clone();
    thread::spawn(move || forward_tunnel_url(stderr, url_tx, watch_app, generation));

    match url_rx.recv_timeout(URL_TIMEOUT) {
        Ok(url) => {
            *running = Some(child);
            Ok(url)
        }
        Err(RecvTimeoutError::Timeout) => {
            state.generation.fetch_add(1, Ordering::SeqCst);
            stop_child(child);
            Err("cloudflared did not report a tunnel URL within 30 seconds".into())
        }
        Err(RecvTimeoutError::Disconnected) => {
            state.generation.fetch_add(1, Ordering::SeqCst);
            stop_child(child);
            Err("cloudflared exited before reporting a tunnel URL".into())
        }
    }
}

#[tauri::command(async)]
pub fn tunnel_stop(app: AppHandle) {
    shutdown(&app);
}

pub fn shutdown(app: &AppHandle) {
    let state = app.state::<TunnelState>();
    state.generation.fetch_add(1, Ordering::SeqCst);
    let Ok(mut running) = state.child.lock() else {
        return;
    };
    if let Some(child) = running.take() {
        stop_child(child);
    }
}

// Keeps reading after the URL arrives: cloudflared logs to stderr for its
// whole life, and a full, undrained pipe would block it. If EOF arrives while
// this generation is still active, cloudflared died unexpectedly.
fn forward_tunnel_url(
    stderr: ChildStderr,
    url_tx: Sender<String>,
    app: AppHandle,
    generation: u64,
) {
    let mut announced = false;
    for line in BufReader::new(stderr).lines().map_while(Result::ok) {
        if let Some(url) = parse_tunnel_url(&line) {
            announced = true;
            let _ = url_tx.send(url);
        }
    }
    if !announced {
        return;
    }
    let state = app.state::<TunnelState>();
    if state.generation.load(Ordering::SeqCst) == generation {
        let _ = app.emit("tunnel:exited", ());
    }
}

fn stop_child(mut child: Child) {
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::parse_tunnel_url;

    #[test]
    fn reads_the_url_from_the_quick_tunnel_banner() {
        let line = "2026-09-16T12:00:03Z INF |  https://cadillac-tribute-hampshire-fewer.trycloudflare.com                                 |";
        assert_eq!(
            parse_tunnel_url(line).as_deref(),
            Some("https://cadillac-tribute-hampshire-fewer.trycloudflare.com")
        );
    }

    #[test]
    fn ignores_the_banner_frame_and_title() {
        assert_eq!(parse_tunnel_url("2026-09-16T12:00:03Z INF +--------------------------------------------------------------------------------------------+"), None);
        assert_eq!(parse_tunnel_url("2026-09-16T12:00:03Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |"), None);
    }

    #[test]
    fn ignores_the_request_line_without_a_scheme() {
        let line = "2026-09-16T12:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...";
        assert_eq!(parse_tunnel_url(line), None);
    }

    #[test]
    fn ignores_other_cloudflare_links() {
        let line = "2026-09-16T12:00:00Z INF Thank you for trying Cloudflare Tunnel. Doing so, without a Cloudflare account, is a quick way to experiment and try it out. However, be aware that these account-less Tunnels have no uptime guarantee, are subject to the Cloudflare Online Services Terms of Use (https://www.cloudflare.com/website-terms/), and Cloudflare reserves the right to investigate your use of Tunnels for violations of such terms.";
        assert_eq!(parse_tunnel_url(line), None);
    }

    #[test]
    fn ignores_the_quick_tunnel_api_host_in_errors() {
        let line = r#"2026-09-16T12:00:02Z ERR Error requesting quick Tunnel error="failed to request quick Tunnel: Post \"https://api.trycloudflare.com/tunnel\": dial tcp: lookup api.trycloudflare.com: no such host""#;
        assert_eq!(parse_tunnel_url(line), None);
        assert_eq!(parse_tunnel_url("see https://api.trycloudflare.com for status"), None);
    }

    #[test]
    fn ignores_lookalike_hosts() {
        assert_eq!(parse_tunnel_url("INF https://evil.trycloudflare.com.example.net"), None);
        assert_eq!(parse_tunnel_url("INF https://abc.trycloudflare.com/path"), None);
    }
}
