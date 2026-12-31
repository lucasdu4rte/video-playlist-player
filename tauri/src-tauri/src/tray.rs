use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

const TRAY_ID: &str = "main-tray";
const QUIT_FALLBACK: Duration = Duration::from_secs(3);

#[derive(Default)]
pub struct TrayState {
    quitting: AtomicBool,
    status_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    toggle_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    open_web_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    web_origin: Mutex<Option<String>>,
}

impl TrayState {
    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    pub fn mark_quitting(&self) {
        self.quitting.store(true, Ordering::SeqCst);
    }
}

pub fn show_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

pub fn request_quit(app: &AppHandle) {
    let state = app.state::<TrayState>();
    if state.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = app.emit("app:quit-requested", ());
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(QUIT_FALLBACK);
        handle.exit(0);
    });
}

pub fn setup(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Open Video Playlist Player", true, None::<&str>)?;
    let sep_top = PredefinedMenuItem::separator(app)?;
    let status = MenuItem::with_id(app, "web-status", "Web access: Off", false, None::<&str>)?;
    let toggle = MenuItem::with_id(app, "toggle-web", "Sign in to share on web", false, None::<&str>)?;
    let open_web = MenuItem::with_id(app, "open-web", "Open web app", false, None::<&str>)?;
    let sep_bottom = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &show,
            &sep_top,
            &status,
            &toggle,
            &open_web,
            &sep_bottom,
            &quit,
        ],
    )?;

    let state = app.state::<TrayState>();
    *state.status_item.lock().unwrap() = Some(status);
    *state.toggle_item.lock().unwrap() = Some(toggle);
    *state.open_web_item.lock().unwrap() = Some(open_web);

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Video Playlist Player")
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_main_window(app),
            "toggle-web" => {
                let _ = app.emit("tray:toggle-web", ());
            }
            "open-web" => {
                let url = app.state::<TrayState>().web_origin.lock().unwrap().clone();
                if let Some(url) = url.filter(|u| !u.is_empty()) {
                    let _ = app.opener().open_url(url, None::<&str>);
                }
            }
            "quit" => request_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if cfg!(target_os = "macos") {
                return;
            }
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

fn labels_for(
    signed_in: bool,
    sharing: bool,
    busy: bool,
) -> (&'static str, &'static str, bool, &'static str) {
    if !signed_in {
        return (
            "Web access: Sign in required",
            "Sign in to share on web",
            false,
            "Video Playlist Player",
        );
    }
    if busy {
        return (
            "Web access: Starting…",
            "Starting Web access…",
            false,
            "Video Playlist Player — Starting web access…",
        );
    }
    if sharing {
        return (
            "Web access: On",
            "Turn off Web access",
            true,
            "Video Playlist Player — Web access on",
        );
    }
    (
        "Web access: Off",
        "Turn on Web access",
        true,
        "Video Playlist Player",
    )
}

#[tauri::command]
pub fn tray_set_state(
    app: AppHandle,
    state: State<'_, TrayState>,
    signed_in: bool,
    sharing: bool,
    busy: bool,
    web_origin: Option<String>,
) {
    let (status_text, toggle_text, toggle_enabled, tooltip) = labels_for(signed_in, sharing, busy);
    let has_origin = web_origin.as_deref().is_some_and(|u| !u.is_empty());
    *state.web_origin.lock().unwrap() = web_origin;

    if let Some(item) = state.status_item.lock().unwrap().as_ref() {
        let _ = item.set_text(status_text);
    }
    if let Some(item) = state.toggle_item.lock().unwrap().as_ref() {
        let _ = item.set_text(toggle_text);
        let _ = item.set_enabled(toggle_enabled);
    }
    if let Some(item) = state.open_web_item.lock().unwrap().as_ref() {
        let _ = item.set_enabled(signed_in && sharing && has_origin);
    }
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(tooltip));
    }
}

#[tauri::command]
pub fn show_main_window_cmd(app: AppHandle) {
    show_main_window(&app);
}

#[tauri::command]
pub fn app_quit(app: AppHandle, state: State<'_, TrayState>) {
    state.mark_quitting();
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::labels_for;

    #[test]
    fn tray_labels_reflect_signed_out_idle_busy_and_active_states() {
        assert_eq!(
            labels_for(false, false, false),
            (
                "Web access: Sign in required",
                "Sign in to share on web",
                false,
                "Video Playlist Player",
            )
        );
        assert_eq!(
            labels_for(true, false, false),
            (
                "Web access: Off",
                "Turn on Web access",
                true,
                "Video Playlist Player",
            )
        );
        assert_eq!(
            labels_for(true, false, true),
            (
                "Web access: Starting…",
                "Starting Web access…",
                false,
                "Video Playlist Player — Starting web access…",
            )
        );
        assert_eq!(
            labels_for(true, true, false),
            (
                "Web access: On",
                "Turn off Web access",
                true,
                "Video Playlist Player — Web access on",
            )
        );
    }
}
