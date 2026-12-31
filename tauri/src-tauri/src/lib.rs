mod media;
mod server;
mod tray;
mod vtt;

use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use tauri::{Emitter, Manager};

mod tunnel;

const VIDEO_EXTS: &[&str] = &[
    "mp4", "mov", "m4v", "avi", "mkv", "wmv", "ts", "mpg", "mpeg",
];

// macOS opaque package bundles (especially Apple media libraries like
// `TV Library.tvlibrary` inside `~/Movies`) trigger kernel-blocking TCC
// prompts on `opendir` and never hold loose user playlists.
const SKIP_DIR_EXTS: &[&str] = &[
    "tvlibrary",
    "photoslibrary",
    "photolibrary",
    "musiclibrary",
    "imovielibrary",
    "fcpbundle",
    "app",
    "bundle",
    "framework",
];

fn should_skip_dir(p: &Path) -> bool {
    if is_macos_protected_dir(p) {
        return true;
    }
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| SKIP_DIR_EXTS.contains(&e.to_lowercase().as_str()))
        .unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn is_macos_protected_dir(p: &Path) -> bool {
    let Some(home) = std::env::var_os("HOME") else {
        return false;
    };
    let home = PathBuf::from(home);
    p == home.join("Movies").join("TV") || p == home.join("Music").join("Music")
}

#[cfg(not(target_os = "macos"))]
fn is_macos_protected_dir(_p: &Path) -> bool {
    false
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Node {
    pub(crate) path: String,
    name: String,
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) children: Option<Vec<Node>>,
}

pub(crate) fn is_video(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| VIDEO_EXTS.contains(&e.to_lowercase().as_str()))
        .unwrap_or(false)
}

fn file_name(p: &Path) -> String {
    p.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_string()
}

fn take_number<I: Iterator<Item = char>>(it: &mut std::iter::Peekable<I>) -> u128 {
    let mut n: u128 = 0;
    while let Some(&c) = it.peek() {
        match c.to_digit(10) {
            Some(d) => {
                n = n.saturating_mul(10).saturating_add(d as u128);
                it.next();
            }
            None => break,
        }
    }
    n
}

// ponytail: Finder-style natural order (numeric runs compared as numbers).
// Ceiling: numbers wider than u128 saturate; fine for filenames.
fn natural_cmp(a: &str, b: &str) -> Ordering {
    let a = a.to_lowercase();
    let b = b.to_lowercase();
    let mut ai = a.chars().peekable();
    let mut bi = b.chars().peekable();
    loop {
        match (ai.peek().copied(), bi.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, _) => return Ordering::Less,
            (_, None) => return Ordering::Greater,
            (Some(ca), Some(cb)) => {
                if ca.is_ascii_digit() && cb.is_ascii_digit() {
                    match take_number(&mut ai).cmp(&take_number(&mut bi)) {
                        Ordering::Equal => continue,
                        o => return o,
                    }
                }
                match ca.cmp(&cb) {
                    Ordering::Equal => {
                        ai.next();
                        bi.next();
                    }
                    o => return o,
                }
            }
        }
    }
}

pub(crate) fn build_tree(dir: &Path) -> Vec<Node> {
    // file_type() comes from the directory entry and does NOT follow symlinks,
    // unlike is_dir(). A symlink loop would otherwise recurse until the stack
    // overflows, which aborts the process rather than raising a catchable panic.
    let mut entries: Vec<(PathBuf, bool)> = match std::fs::read_dir(dir) {
        Ok(rd) => rd
            .filter_map(|e| e.ok())
            .filter_map(|e| Some((e.path(), e.file_type().ok()?.is_dir())))
            .filter(|(p, _)| !file_name(p).starts_with('.'))
            .collect(),
        Err(_) => return vec![],
    };
    entries.sort_by(|a, b| natural_cmp(&file_name(&a.0), &file_name(&b.0)));

    let mut out = Vec::new();
    for (p, is_dir) in entries {
        if is_dir {
            if should_skip_dir(&p) {
                continue;
            }
            let children = build_tree(&p);
            if !children.is_empty() {
                out.push(Node {
                    path: p.to_string_lossy().into_owned(),
                    name: file_name(&p),
                    kind: "folder",
                    children: Some(children),
                });
            }
        } else if is_video(&p) {
            out.push(Node {
                path: p.to_string_lossy().into_owned(),
                name: file_name(&p),
                kind: "video",
                children: None,
            });
        }
    }
    out
}

// `async` so Tauri runs these off the main thread — the recursive walk would
// otherwise freeze the window for the whole scan.
#[tauri::command(async)]
fn scan_folder(app: tauri::AppHandle, path: String) -> Vec<Node> {
    let root = PathBuf::from(&path);
    // Grant playback access to everything under the opened folder — the
    // web <video> loads files through the asset protocol, which is scoped.
    let _ = app.asset_protocol_scope().allow_directory(&root, true);
    build_tree(&root)
}

#[tauri::command(async)]
fn path_exists(path: String) -> bool {
    Path::new(&path).is_dir()
}

const OAUTH_TIMEOUT: Duration = Duration::from_secs(120);

#[tauri::command]
async fn oauth_wait_code() -> Result<String, String> {
    server::await_oauth_code(OAUTH_TIMEOUT).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(server::ServerState::default())
        .manage(tunnel::TunnelState::default())
        .manage(tray::TrayState::default())
        .setup(|app| {
            tray::setup(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = window.app_handle().state::<tray::TrayState>();
                if state.should_hide_on_close() {
                    api.prevent_close();
                    let _ = window.hide();
                    let _ = window.app_handle().emit("app:window-hidden", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            scan_folder,
            path_exists,
            media::prepare_media,
            oauth_wait_code,
            server::server_start,
            server::server_stop,
            server::server_set_libraries,
            tunnel::tunnel_status,
            tunnel::tunnel_install,
            tunnel::tunnel_start,
            tunnel::tunnel_stop,
            tray::tray_set_state,
            tray::show_main_window_cmd,
            tray::app_quit,
        ])
        .register_asynchronous_uri_scheme_protocol("stream", media::protocol)
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| match event {
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => {
                tray::show_main_window(app);
            }
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                let state = app.state::<tray::TrayState>();
                if code.is_none() && !state.is_quitting() {
                    api.prevent_exit();
                    tray::request_quit(app);
                }
            }
            tauri::RunEvent::Exit => {
                tunnel::shutdown(app);
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn skips_macos_media_library_bundles_during_tree_scan() {
        let dir = tempdir().unwrap();
        let tv_bundle = dir.path().join("TV").join("TV Library.tvlibrary");
        fs::create_dir_all(&tv_bundle).unwrap();
        fs::write(tv_bundle.join("hidden.mp4"), b"x").unwrap();
        let real = dir.path().join("Format Samples");
        fs::create_dir_all(&real).unwrap();
        fs::write(real.join("01.mp4"), b"x").unwrap();

        let nodes = build_tree(dir.path());
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].name, "Format Samples");
    }
}
