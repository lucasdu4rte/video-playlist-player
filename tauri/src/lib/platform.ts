import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { SUPABASE_KEY, SUPABASE_URL } from "@/lib/supabase";
import { parseWebPath } from "./libraryPath";
import {
  MediaUnavailableError,
  signMedia,
  type AudioTrackInfo,
  type ResolvedMedia,
  type SubtitleTrack,
} from "./host";
import { loadWebTree } from "./webLibrary";

export type { AudioTrackInfo, ResolvedMedia, SubtitleTrack };

export type FileNode = {
  path: string;
  name: string;
  type: "folder" | "video";
  children?: FileNode[];
};

// Outside a Tauri window (e.g. `vite preview` in a plain browser) the native
// bridge is absent — degrade to a demo so the UI still renders and can be
// inspected. This whole branch is dead in the shipped app.
export const isTauri = "__TAURI_INTERNALS__" in window;

export type PlatformMode = "tauri" | "web" | "demo";

function detectMode(): PlatformMode {
  if (isTauri) return "tauri";
  // Checked on the env rather than supabase.ts to keep this module free of an
  // import cycle. MODE is required too: the desktop .env also carries the URL,
  // and `npm run preview` must keep showing the demo tree.
  if (import.meta.env.MODE === "web" && import.meta.env.VITE_SUPABASE_URL) return "web";
  return "demo";
}

export const mode: PlatformMode = detectMode();

// Rust returns backslash paths on Windows, forward slashes elsewhere; the web
// build only ever sees "/"-separated synthetic paths. Decide once from the
// platform: sniffing each path would pick "\" for a POSIX folder whose name
// merely contains a backslash.
export const SEP: "/" | "\\" =
  isTauri && navigator.userAgent.includes("Windows") ? "\\" : "/";

function demoVideos(folder: string, count: number): FileNode[] {
  return Array.from({ length: count }, (_, i) => {
    const name = `${i + 1} Lesson ${i + 1}.mp4`;
    return { path: `${folder}/${name}`, name, type: "video" };
  });
}

// Long enough (~200 rows) to exercise sidebar scrolling.
const DEMO_TREE: FileNode[] = [
  ...Array.from({ length: 10 }, (_, i): FileNode => {
    const path = `/Demo/${String(i + 1).padStart(2, "0")} Module ${i + 1}`;
    const exercises = `${path}/Exercises`;
    return {
      path,
      name: path.slice("/Demo/".length),
      type: "folder",
      children: [
        ...demoVideos(path, 15),
        { path: exercises, name: "Exercises", type: "folder", children: demoVideos(exercises, 3) },
      ],
    };
  }),
  { path: "/Demo/README.mp4", name: "README.mp4", type: "video" },
];

export function scanFolder(path: string): Promise<FileNode[]> {
  if (mode === "web") return loadWebTree(path);
  if (!isTauri) return Promise.resolve(DEMO_TREE);
  return invoke("scan_folder", { path });
}

export function pathExists(path: string): Promise<boolean> {
  if (mode === "web") return Promise.resolve(false);
  if (!isTauri) return Promise.resolve(true);
  return invoke("path_exists", { path });
}

type PreparedMediaNative = {
  path: string;
  audioTracks: AudioTrackInfo[];
  activeAudio: number;
  subtitles: {
    id: string;
    label: string;
    language: string | null;
    default: boolean;
    path: string;
  }[];
};

export async function resolveMedia(path: string, audioTrack?: number): Promise<ResolvedMedia> {
  if (mode === "tauri") {
    const prepared = await invoke<PreparedMediaNative>("prepare_media", {
      path,
      audioTrack: audioTrack ?? null,
    });
    return {
      src: convertFileSrc(prepared.path, "stream"),
      audioTracks: prepared.audioTracks ?? [],
      activeAudio: prepared.activeAudio ?? 0,
      subtitles: (prepared.subtitles ?? []).map((sub) => ({
        id: sub.id,
        label: sub.label,
        language: sub.language,
        default: sub.default,
        src: convertFileSrc(sub.path, "stream"),
      })),
    };
  }
  if (mode === "demo") {
    return { src: path, audioTracks: [], activeAudio: 0, subtitles: [] };
  }
  const target = parseWebPath(path);
  if (!target) throw new MediaUnavailableError("missing");
  return signMedia(target.libraryId, target.relPath, audioTrack);
}

export async function pickFolder(): Promise<string | null> {
  if (mode === "web") return null;
  if (!isTauri) return "/Demo/Course Folder";
  const selected = await open({ directory: true, multiple: false });
  return typeof selected === "string" ? selected : null;
}

export async function revealInFinder(path: string): Promise<void> {
  if (!isTauri) return;
  try {
    await revealItemInDir(path);
  } catch (e) {
    console.error("reveal failed", e);
  }
}

export async function setWindowTitle(title: string): Promise<void> {
  document.title = title;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setTitle(title);
  } catch {
    /* ignore */
  }
}

type DropHandlers = {
  onOver?: () => void;
  onLeave?: () => void;
  onDrop?: (paths: string[]) => void;
};

// Tauri intercepts native file drops, so HTML5 dnd never carries paths — they
// arrive on this webview event instead.
export function onFolderDrop(handlers: DropHandlers): Promise<UnlistenFn> {
  if (!isTauri) return Promise.resolve(() => {});
  return getCurrentWebview().onDragDropEvent((event) => {
    const p = event.payload;
    if (p.type === "over" || p.type === "enter") handlers.onOver?.();
    else if (p.type === "leave") handlers.onLeave?.();
    else if (p.type === "drop") {
      handlers.onLeave?.();
      handlers.onDrop?.(p.paths ?? []);
    }
  });
}

export function waitOAuthCode(): Promise<string> {
  if (!isTauri) return Promise.reject(new Error("Google sign-in needs the desktop app."));
  return invoke<string>("oauth_wait_code");
}

export async function openExternal(url: string): Promise<void> {
  if (!isTauri) {
    window.open(url, "_blank", "noopener");
    return;
  }
  await openUrl(url);
}

export type SharedLibrary = { id: string; root: string };

export async function startServer(libraries: SharedLibrary[]): Promise<void> {
  if (!isTauri) return;
  const webOrigin: string | undefined = import.meta.env.VITE_WEB_ORIGIN;
  const config = {
    supabaseUrl: SUPABASE_URL,
    supabaseKey: SUPABASE_KEY,
    allowedOrigins: webOrigin ? [webOrigin] : [],
  };
  await setServerLibraries(libraries);
  await invoke("server_start", { config });
}

export function stopServer(): Promise<void> {
  if (!isTauri) return Promise.resolve();
  return invoke("server_stop");
}

export function setServerLibraries(libraries: SharedLibrary[]): Promise<void> {
  if (!isTauri) return Promise.resolve();
  return invoke("server_set_libraries", { libraries });
}

export type TunnelStatus = {
  installed: boolean;
  source: "path" | "bundled" | null;
  downloadBytes: number;
};

const DESKTOP_ONLY = "Web access needs the desktop app";

export function tunnelStatus(): Promise<TunnelStatus> {
  if (!isTauri) return Promise.reject(new Error(DESKTOP_ONLY));
  return invoke("tunnel_status");
}

export function installTunnel(): Promise<void> {
  if (!isTauri) return Promise.reject(new Error(DESKTOP_ONLY));
  return invoke("tunnel_install");
}

export function startTunnel(): Promise<string> {
  if (!isTauri) return Promise.reject(new Error(DESKTOP_ONLY));
  return invoke("tunnel_start");
}

export function stopTunnel(): Promise<void> {
  if (!isTauri) return Promise.resolve();
  return invoke("tunnel_stop");
}

export type TrayStatePayload = {
  signedIn: boolean;
  sharing: boolean;
  busy: boolean;
  degraded: boolean;
  webOrigin: string | null;
};

export function setTrayState(state: TrayStatePayload): Promise<void> {
  if (!isTauri) return Promise.resolve();
  return invoke("tray_set_state", state);
}

export function showMainWindow(): Promise<void> {
  if (!isTauri) return Promise.resolve();
  return invoke("show_main_window_cmd");
}

export function quitApp(): Promise<void> {
  if (!isTauri) return Promise.resolve();
  return invoke("app_quit");
}

function listenEvent(name: string, cb: () => void): Promise<UnlistenFn> {
  if (!isTauri) return Promise.resolve(() => {});
  return listen(name, () => cb());
}

export function onTrayToggleWeb(cb: () => void): Promise<UnlistenFn> {
  return listenEvent("tray:toggle-web", cb);
}

export function onSharingHeartbeatTick(cb: () => void): Promise<UnlistenFn> {
  return listenEvent("sharing:heartbeat-tick", cb);
}

export function onTunnelExited(cb: () => void): Promise<UnlistenFn> {
  return listenEvent("tunnel:exited", cb);
}

export function onWindowHidden(cb: () => void): Promise<UnlistenFn> {
  return listenEvent("app:window-hidden", cb);
}

export function onAppQuitRequested(cb: () => void): Promise<UnlistenFn> {
  return listenEvent("app:quit-requested", cb);
}
