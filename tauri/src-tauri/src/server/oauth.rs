use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use axum::extract::Query;
use axum::response::Html;
use axum::routing::get;
use axum::Router;
use tokio::sync::oneshot;

use super::{bind, spawn_server};

const DONE_PAGE: &str = r#"<!doctype html>
<meta charset="utf-8">
<title>Signed in</title>
<body style="font-family: system-ui; text-align: center; padding-top: 20vh">
  <h1>You can close this tab</h1>
  <p>Return to Video Playlist Player.</p>
</body>"#;

type Outcome = Result<String, String>;

// Supabase redirects to one exact URL, so whichever listener owns the port —
// the sharing server or the short-lived one below — delivers the code here.
static PENDING: Mutex<Option<oneshot::Sender<Outcome>>> = Mutex::new(None);
pub(super) static SHARING_SERVER_UP: AtomicBool = AtomicBool::new(false);

pub(super) fn callback_router() -> Router {
    Router::new().route("/auth/callback", get(callback))
}

pub async fn await_oauth_code(timeout: Duration) -> Result<String, String> {
    let own_listener = if SHARING_SERVER_UP.load(Ordering::SeqCst) {
        None
    } else {
        Some(bind().await?)
    };
    let (code_tx, code_rx) = oneshot::channel();
    *PENDING.lock().unwrap() = Some(code_tx);
    let own_server = own_listener.map(|listener| spawn_server(listener, callback_router()));

    let outcome = tokio::time::timeout(timeout, code_rx).await;

    PENDING.lock().unwrap().take();
    if let Some(server) = own_server {
        server.shutdown().await;
    }
    match outcome {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("Sign-in was interrupted. Try again.".into()),
        Err(_) => Err("Sign-in timed out. Try again.".into()),
    }
}

async fn callback(Query(params): Query<HashMap<String, String>>) -> Html<&'static str> {
    let error = params.get("error_description").or(params.get("error"));
    let outcome = match (params.get("code"), error) {
        (Some(code), _) => Ok(code.clone()),
        (None, Some(error)) => Err(format!("Sign-in failed: {error}")),
        (None, None) => Err("Sign-in failed: the callback carried no code.".into()),
    };
    if let Some(sender) = PENDING.lock().unwrap().take() {
        let _ = sender.send(outcome);
    }
    Html(DONE_PAGE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    const CALLBACK_ADDR: &str = "127.0.0.1:8787";

    async fn get_page(path: &str) -> String {
        let mut stream = TcpStream::connect(CALLBACK_ADDR).await.unwrap();
        let request = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();
        response
    }

    // A single test so the phases never race each other for the fixed port
    // or the process-wide PENDING slot.
    #[tokio::test]
    async fn callback_listener_lifecycle() {
        let waiting = tokio::spawn(await_oauth_code(Duration::from_secs(5)));
        tokio::time::sleep(Duration::from_millis(100)).await;
        let page = get_page("/auth/callback?code=abc123").await;
        assert!(page.contains("You can close this tab"));
        assert_eq!(waiting.await.unwrap(), Ok("abc123".to_string()));

        let waiting = tokio::spawn(await_oauth_code(Duration::from_secs(5)));
        tokio::time::sleep(Duration::from_millis(100)).await;
        get_page("/auth/callback?error=access_denied&error_description=User%20cancelled").await;
        assert_eq!(
            waiting.await.unwrap(),
            Err("Sign-in failed: User cancelled".to_string())
        );

        assert_eq!(
            await_oauth_code(Duration::from_millis(50)).await,
            Err("Sign-in timed out. Try again.".to_string())
        );

        // A connection stuck mid-request must not keep the port bound past
        // the graceful-shutdown bound: it gets aborted instead.
        let waiting = tokio::spawn(await_oauth_code(Duration::from_secs(5)));
        tokio::time::sleep(Duration::from_millis(100)).await;
        let mut stuck = TcpStream::connect(CALLBACK_ADDR).await.unwrap();
        stuck
            .write_all(b"GET /auth/callback?code=stuck HTTP/1.1\r\nHost: 127.0.0.1\r\n")
            .await
            .unwrap();
        get_page("/auth/callback?code=released").await;
        assert_eq!(waiting.await.unwrap(), Ok("released".to_string()));
        TcpListener::bind(CALLBACK_ADDR).await.unwrap();
        drop(stuck);

        // With the sharing server holding the port, the code must arrive
        // through its router instead of a second bind (which would fail).
        let sharing = spawn_server(bind().await.unwrap(), callback_router());
        SHARING_SERVER_UP.store(true, Ordering::SeqCst);
        let waiting = tokio::spawn(await_oauth_code(Duration::from_secs(5)));
        tokio::time::sleep(Duration::from_millis(100)).await;
        get_page("/auth/callback?code=shared").await;
        assert_eq!(waiting.await.unwrap(), Ok("shared".to_string()));
        SHARING_SERVER_UP.store(false, Ordering::SeqCst);
        sharing.shutdown().await;

        let _busy = TcpListener::bind(CALLBACK_ADDR).await.unwrap();
        let error = await_oauth_code(Duration::from_secs(1)).await.unwrap_err();
        assert!(error.contains("8787"));
    }
}
