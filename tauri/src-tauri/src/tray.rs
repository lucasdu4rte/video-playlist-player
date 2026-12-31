use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

const TRAY_ID: &str = "main-tray";
const QUIT_FALLBACK: Duration = Duration::from_secs(3);

struct TrayMenuItems {
    status: MenuItem<tauri::Wry>,
    toggle: MenuItem<tauri::Wry>,
    open_web: MenuItem<tauri::Wry>,
}

#[derive(Debug, PartialEq, Eq)]
struct TrayLabels {
    status: &'static str,
    toggle: &'static str,
    toggle_enabled: bool,
    tooltip: &'static str,
}

#[derive(Default)]
pub struct TrayState {
    quitting: AtomicBool,
    sharing_active: AtomicBool,
    items: Mutex<Option<TrayMenuItems>>,
    web_origin: Mutex<Option<String>>,
}

impl TrayState {
    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    pub fn mark_quitting(&self) {
        self.quitting.store(true, Ordering::SeqCst);
    }

    pub fn should_hide_on_close(&self) -> bool {
        !self.is_quitting() && self.sharing_active.load(Ordering::SeqCst)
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
    *state.items.lock().unwrap() = Some(TrayMenuItems {
        status,
        toggle,
        open_web,
    });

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

fn labels_for(signed_in: bool, sharing: bool, busy: bool, degraded: bool) -> TrayLabels {
    if !signed_in {
        return TrayLabels {
            status: "Web access: Sign in required",
            toggle: "Sign in to share on web",
            toggle_enabled: false,
            tooltip: "Video Playlist Player",
        };
    }
    if busy {
        return TrayLabels {
            status: "Web access: Connecting…",
            toggle: "Connecting Web access…",
            toggle_enabled: false,
            tooltip: "Video Playlist Player — Connecting web access…",
        };
    }
    if degraded {
        return TrayLabels {
            status: "Web access: Connection issue",
            toggle: "Retry Web access",
            toggle_enabled: true,
            tooltip: "Video Playlist Player — Web access connection issue",
        };
    }
    if sharing {
        return TrayLabels {
            status: "Web access: Online",
            toggle: "Turn off Web access",
            toggle_enabled: true,
            tooltip: "Video Playlist Player — Web access online",
        };
    }
    TrayLabels {
        status: "Web access: Off",
        toggle: "Turn on Web access",
        toggle_enabled: true,
        tooltip: "Video Playlist Player",
    }
}

#[tauri::command]
pub fn tray_set_state(
    app: AppHandle,
    state: State<'_, TrayState>,
    signed_in: bool,
    sharing: bool,
    busy: bool,
    degraded: bool,
    web_origin: Option<String>,
) {
    let labels = labels_for(signed_in, sharing, busy, degraded);
    let has_origin = web_origin.as_deref().is_some_and(|u| !u.is_empty());
    state
        .sharing_active
        .store(signed_in && (sharing || busy || degraded), Ordering::SeqCst);
    *state.web_origin.lock().unwrap() = web_origin;

    if let Some(items) = state.items.lock().unwrap().as_ref() {
        let _ = items.status.set_text(labels.status);
        let _ = items.toggle.set_text(labels.toggle);
        let _ = items.toggle.set_enabled(labels.toggle_enabled);
        let _ = items.open_web.set_enabled(signed_in && sharing && has_origin);
    }
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(labels.tooltip));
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
    use super::{labels_for, TrayLabels, TrayState};
    use std::sync::atomic::Ordering;

    #[test]
    fn tray_labels_reflect_signed_out_idle_busy_degraded_and_active_states() {
        assert_eq!(
            labels_for(false, false, false, false),
            TrayLabels {
                status: "Web access: Sign in required",
                toggle: "Sign in to share on web",
                toggle_enabled: false,
                tooltip: "Video Playlist Player",
            }
        );
        assert_eq!(
            labels_for(true, false, false, false),
            TrayLabels {
                status: "Web access: Off",
                toggle: "Turn on Web access",
                toggle_enabled: true,
                tooltip: "Video Playlist Player",
            }
        );
        assert_eq!(
            labels_for(true, false, true, false),
            TrayLabels {
                status: "Web access: Connecting…",
                toggle: "Connecting Web access…",
                toggle_enabled: false,
                tooltip: "Video Playlist Player — Connecting web access…",
            }
        );
        assert_eq!(
            labels_for(true, false, false, true),
            TrayLabels {
                status: "Web access: Connection issue",
                toggle: "Retry Web access",
                toggle_enabled: true,
                tooltip: "Video Playlist Player — Web access connection issue",
            }
        );
        assert_eq!(
            labels_for(true, true, false, false),
            TrayLabels {
                status: "Web access: Online",
                toggle: "Turn off Web access",
                toggle_enabled: true,
                tooltip: "Video Playlist Player — Web access online",
            }
        );
    }

    #[test]
    fn close_hides_to_tray_only_while_sharing_and_not_quitting() {
        let state = TrayState::default();
        assert!(!state.should_hide_on_close());
        state.sharing_active.store(true, Ordering::SeqCst);
        assert!(state.should_hide_on_close());
        state.mark_quitting();
        assert!(!state.should_hide_on_close());
    }
}
