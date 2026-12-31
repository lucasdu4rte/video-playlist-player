import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  mode,
  scanFolder,
  pathExists,
  pickFolder,
  onFolderDrop,
  onWindowHidden,
  onAppQuitRequested,
  quitApp,
  setWindowTitle,
  type AudioTrackInfo,
  type FileNode,
} from "@/lib/platform";
import { hostStatus } from "@/lib/host";
import { webRoot } from "@/lib/libraryPath";
import type { WebLibrary } from "@/lib/webLibrary";
import { WebHome } from "@/components/WebHome";
import {
  Watched,
  Notes,
  Recents,
  Playback,
  getSpeed,
  setSpeed,
  getShowDetails,
  setShowDetails,
} from "@/lib/store";
import {
  ancestorsOf,
  countVideos,
  filteredRoots,
  nextUnwatched,
  searchTree,
  videoAfter,
  videoBefore,
  videosInOrder,
} from "@/lib/tree";
import { AppHeader } from "@/components/AppHeader";
import { Home } from "@/components/Home";
import { Sidebar } from "@/components/Sidebar";
import { PlayerArea } from "@/components/PlayerArea";
import { NotesPanel } from "@/components/NotesPanel";
import { WatchedBanner } from "@/components/WatchedBanner";
import { Player, type PlayerHandle } from "@/components/Player";
import { ShortcutsDialog } from "@/components/ShortcutsDialog";
import { SettingsDialog } from "@/components/SettingsDialog";
import { SignInDialog } from "@/components/SignInDialog";
import { LinkLibraryDialog } from "@/components/LinkLibraryDialog";
import { currentAccount, onAccountChange, type Account } from "@/lib/auth";
import {
  disableSharing,
  isSharing,
  publishTree,
  setOnWeb,
  trackAccount,
} from "@/lib/sharing";
import {
  RemoteChanges,
  flushNow,
  registerOpenedLibrary,
  startSync,
  type LinkRequest,
} from "@/lib/sync";
import {
  ResizablePanelGroup,
  ResizablePanel,
  ResizableHandle,
} from "@/components/ui/resizable";
import type { ImperativePanelHandle } from "react-resizable-panels";
import { useCompactLayout } from "@/lib/useCompactLayout";

const SEEK_STEP = 5; // seconds per arrow press
const HOST_POLL_MS = 60_000;

export default function App() {
  const [roots, setRoots] = useState<FileNode[]>([]);
  const [rootPath, setRootPath] = useState<string | null>(null);
  const [rootName, setRootName] = useState("Library");
  const [hostOffline, setHostOffline] = useState(false);
  const [hasOpenedFolder, setHasOpenedFolder] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [hideWatched, setHideWatched] = useState(false);
  const [autoplayNext, setAutoplayNext] = useState(true);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [watched, setWatchedState] = useState<Set<string>>(
    new Set(Watched.watched)
  );
  const [currentVideo, setCurrentVideo] = useState<FileNode | null>(null);
  const [audioTracks, setAudioTracks] = useState<AudioTrackInfo[]>([]);
  const [selectedAudio, setSelectedAudio] = useState<number | undefined>(undefined);
  const [activeAudio, setActiveAudio] = useState(0);
  const [autoPlayIntent, setAutoPlayIntent] = useState(true);
  const [playNonce, setPlayNonce] = useState(0);
  const [pendingWatched, setPendingWatched] = useState<FileNode | null>(null);
  const [showingNotes, setShowingNotes] = useState(false);
  const [speed, setSpeedState] = useState<number>(getSpeed());
  const [query, setQuery] = useState("");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showDetails, setShowDetailsState] = useState(getShowDetails());
  const [noted, setNoted] = useState<Set<string>>(new Set(Notes.paths()));
  const [, bumpRecents] = useState(0);
  const [account, setAccount] = useState<Account | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [linkRequest, setLinkRequest] = useState<LinkRequest | null>(null);
  const [remoteRevision, setRemoteRevision] = useState(0);

  const compact = useCompactLayout();
  const compactRef = useRef(compact);
  compactRef.current = compact;

  const currentTimeRef = useRef(0);
  const lastSavedRef = useRef(0);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const wakeWantedRef = useRef(false);
  const wakePendingRef = useRef(false);
  const scanTokenRef = useRef(0);
  const refreshTokenRef = useRef(0);
  const playerRef = useRef<PlayerHandle | null>(null);
  const sidebarPanelRef = useRef<ImperativePanelHandle | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const resumeTargetRef = useRef<string | null>(null);

  // ---- playback
  const persistProgress = useCallback(() => {
    if (!currentVideo || Watched.contains(currentVideo.path)) return;
    const t = currentTimeRef.current;
    if (Number.isFinite(t) && t > 3) Watched.setProgress(currentVideo.path, t);
  }, [currentVideo]);

  const basename = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? "";

  // Root-to-leaf folder names, so the breadcrumb shows the whole path rather
  // than just the folder the video sits in.
  const folderTrailFor = useCallback(
    (node: FileNode | null): string[] => {
      if (!node) return [];
      const ancestors = ancestorsOf(roots, node);
      if (ancestors.length === 0) return rootPath ? [rootName] : [];
      return [...ancestors].reverse().map(basename);
    },
    [roots, rootPath, rootName]
  );

  const parentFolderName = useCallback(
    (node: FileNode | null) => folderTrailFor(node).at(-1) ?? "",
    [folderTrailFor]
  );

  const playVideo = useCallback(
    (node: FileNode, autoPlay = true) => {
      if (node.type !== "video") return;
      setExpanded((prev) => new Set([...prev, ...ancestorsOf(roots, node)]));
      persistProgress();
      void flushNow();
      currentTimeRef.current = 0;
      lastSavedRef.current = 0;
      setAutoPlayIntent(autoPlay);
      if (node.path === currentVideo?.path) setPlayNonce((n) => n + 1);
      else {
        setAudioTracks([]);
        setSelectedAudio(undefined);
        setActiveAudio(0);
        setCurrentVideo(node);
      }
      if (compactRef.current) setSidebarCollapsed(true);
      void setWindowTitle(node.name);
      if (rootPath)
        Playback.setLastPlayed({
          path: node.path,
          name: node.name,
          folderName: parentFolderName(node),
          rootPath,
          at: Date.now(),
        });
    },
    [roots, currentVideo, persistProgress, rootPath, parentFolderName]
  );

  const markWatched = useCallback((node: FileNode) => {
    if (Watched.contains(node.path)) return;
    Watched.setWatched(node.path, true);
    setWatchedState(new Set(Watched.watched));
  }, []);

  const markUnwatched = useCallback((node: FileNode) => {
    if (!Watched.contains(node.path)) return;
    Watched.setWatched(node.path, false);
    setWatchedState(new Set(Watched.watched));
  }, []);

  const handleVideoTap = useCallback(
    (node: FileNode) => {
      if (node.type !== "video") return;
      if (Watched.contains(node.path)) {
        setPendingWatched(node);
        playVideo(node, false);
      } else {
        setPendingWatched(null);
        playVideo(node);
      }
    },
    [playVideo]
  );

  const handleEnded = () => {
    if (!currentVideo) return;
    markWatched(currentVideo);
    if (autoplayNext) {
      const next = nextUnwatched(roots, new Set(Watched.watched), currentVideo);
      if (next) playVideo(next);
    }
  };

  const playNext = useCallback(() => {
    if (!currentVideo) return;
    const next = videoAfter(roots, currentVideo);
    if (next) handleVideoTap(next);
  }, [currentVideo, roots, handleVideoTap]);

  const playPrevious = useCallback(() => {
    if (!currentVideo) return;
    const prev = videoBefore(roots, currentVideo);
    if (prev) handleVideoTap(prev);
  }, [currentVideo, roots, handleVideoTap]);

  const restartFromBeginning = (node: FileNode) => {
    markUnwatched(node);
    Watched.clearProgress(node.path);
    setPendingWatched(null);
    currentTimeRef.current = 0;
    setAutoPlayIntent(true);
    if (currentVideo?.path === node.path) setPlayNonce((n) => n + 1);
    else playVideo(node);
  };

  const skipPendingToNext = (node: FileNode) => {
    setPendingWatched(null);
    const next = videoAfter(roots, node);
    if (!next) return;
    if (Watched.contains(next.path)) {
      setPendingWatched(next);
      playVideo(next, false);
    } else {
      playVideo(next);
    }
  };

  const onProgress = (seconds: number) => {
    currentTimeRef.current = seconds;
    if (!currentVideo || seconds <= 3) return;
    const now = performance.now();
    if (now - lastSavedRef.current < 5000) return;
    lastSavedRef.current = now;
    if (!Watched.contains(currentVideo.path))
      Watched.setProgress(currentVideo.path, seconds);
  };

  const acquireWake = async () => {
    wakeWantedRef.current = true;
    if (wakeLockRef.current || wakePendingRef.current) return;
    if (!("wakeLock" in navigator)) return;
    wakePendingRef.current = true;
    try {
      const sentinel = await navigator.wakeLock.request("screen");
      sentinel.addEventListener("release", () => {
        if (wakeLockRef.current === sentinel) wakeLockRef.current = null;
      });
      wakeLockRef.current = sentinel;
      if (!wakeWantedRef.current) void releaseWake();
    } catch {
      /* best effort */
    } finally {
      wakePendingRef.current = false;
    }
  };
  const releaseWake = async () => {
    wakeWantedRef.current = false;
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    try {
      await sentinel?.release();
    } catch {
      /* ignore */
    }
  };
  const onPlayingChange = (playing: boolean) => {
    if (playing) {
      void acquireWake();
      return;
    }
    void releaseWake();
    void flushNow();
  };

  const changeSpeed = (value: number) => {
    setSpeed(value);
    setSpeedState(value);
  };

  const onDuration = (seconds: number) => {
    if (currentVideo) Playback.setDuration(currentVideo.path, seconds);
  };

  const handleAudioTracksChange = useCallback(
    (tracks: AudioTrackInfo[], active: number) => {
      setAudioTracks(tracks);
      setActiveAudio(active);
    },
    []
  );

  const cbRef = useRef({
    handleEnded,
    onProgress,
    onPlayingChange,
    changeSpeed,
    onDuration,
  });
  cbRef.current = {
    handleEnded,
    onProgress,
    onPlayingChange,
    changeSpeed,
    onDuration,
  };
  const stableEnded = useCallback(() => cbRef.current.handleEnded(), []);
  const stableProgress = useCallback((n: number) => cbRef.current.onProgress(n), []);
  const stablePlaying = useCallback((b: boolean) => cbRef.current.onPlayingChange(b), []);
  const stableSpeed = useCallback((s: number) => cbRef.current.changeSpeed(s), []);
  const stableDuration = useCallback((s: number) => cbRef.current.onDuration(s), []);

  // ---- folder loading / routing
  const openFolder = useCallback(
    async (path: string, displayName?: string) => {
      persistProgress();
      void releaseWake();
      const name = displayName ?? path.split(/[\\/]/).filter(Boolean).pop() ?? path;
      const isNewFolder = mode === "tauri" && !Recents.hasPath(path);
      const token = ++scanTokenRef.current;
      setIsLoading(true);
      setIsRefreshing(false);
      setHasOpenedFolder(true);
      setRootPath(path);
      setRootName(name);
      setCurrentVideo(null);
      setPendingWatched(null);
      setExpanded(new Set());
      setQuery("");
      setSidebarCollapsed(false);
      setShowingNotes(false);
      let tree: FileNode[] = [];
      let scanSucceeded = false;
      try {
        tree = await scanFolder(path);
        scanSucceeded = true;
      } catch (e) {
        console.error("scan_folder failed", e);
      }
      if (scanTokenRef.current !== token) return;
      setRoots(tree);
      setIsLoading(false);
      Recents.record(path, name);
      const libraryId = Recents.libraryIdFor(path);
      if (mode === "tauri" && scanSucceeded) {
        publishTree(libraryId, tree, path).catch((e) =>
          console.error("publish tree failed", e)
        );
      }
      void registerOpenedLibrary(path, name).then((request) => {
        if (request) {
          if (scanTokenRef.current === token) setLinkRequest(request);
          return;
        }
        if (isNewFolder && isSharing()) {
          setOnWeb(libraryId, true).catch((e) =>
            console.error("auto-share folder failed", e)
          );
        }
      });
      bumpRecents((v) => v + 1);

      // Resuming from the home screen: select the video once the tree is in.
      const target = resumeTargetRef.current;
      resumeTargetRef.current = null;
      if (target) {
        const stack = [...tree];
        while (stack.length) {
          const n = stack.pop()!;
          if (n.type === "video" && n.path === target) {
            handleVideoTap(n);
            break;
          }
          if (n.children) stack.push(...n.children);
        }
      }
    },
    [persistProgress, handleVideoTap]
  );

  const refreshCurrentFolder = useCallback(async () => {
    if (!rootPath) return;
    const folderToken = scanTokenRef.current;
    const refreshToken = ++refreshTokenRef.current;
    setIsRefreshing(true);
    try {
      const tree = await scanFolder(rootPath);
      if (scanTokenRef.current !== folderToken || refreshTokenRef.current !== refreshToken) return;
      setRoots(tree);
      if (mode === "tauri") {
        publishTree(Recents.libraryIdFor(rootPath), tree, rootPath).catch((e) =>
          console.error("publish tree failed", e)
        );
      }
    } catch (e) {
      console.error("refresh folder failed", e);
    } finally {
      if (scanTokenRef.current === folderToken && refreshTokenRef.current === refreshToken) {
        setIsRefreshing(false);
      }
    }
  }, [rootPath]);

  const selectFolder = useCallback(async () => {
    const path = await pickFolder();
    if (path) void openFolder(path);
  }, [openFolder]);

  const openLibrary = useCallback(
    (library: WebLibrary) => {
      const root = webRoot(library.id);
      Recents.link(root, library.id);
      void openFolder(root, library.name);
    },
    [openFolder]
  );

  const resumeLast = useCallback(
    (root: string, videoPath: string) => {
      resumeTargetRef.current = videoPath;
      void openFolder(root);
    },
    [openFolder]
  );

  const handleDrop = useCallback(
    (paths: string[]) => {
      void (async () => {
        for (const p of paths) {
          if (await pathExists(p)) {
            void openFolder(p);
            return;
          }
        }
      })();
    },
    [openFolder]
  );

  const goHome = useCallback(() => {
    persistProgress();
    void releaseWake();
    void setWindowTitle("Video Playlist Player");
    setCurrentVideo(null);
    setPendingWatched(null);
    setRoots([]);
    setRootPath(null);
    setHasOpenedFolder(false);
    setIsLoading(false);
    setShowingNotes(false);
    bumpRecents((v) => v + 1);
  }, [persistProgress]);

  const toggleNotes = useCallback(() => setShowingNotes((s) => !s), []);

  const focusSearch = useCallback(() => {
    sidebarPanelRef.current?.expand();
    setSidebarCollapsed(false);
    requestAnimationFrame(() => searchRef.current?.focus());
  }, []);

  useEffect(() => {
    if (compact) {
      if (currentVideo) setSidebarCollapsed(true);
      return;
    }
    setSidebarCollapsed(false);
    sidebarPanelRef.current?.expand();
  }, [compact]);

  // ---- global shortcuts
  const apiRef = useRef({
    goHome,
    selectFolder,
    toggleNotes,
    playNext,
    playPrevious,
    focusSearch,
    seekBy: (d: number) => playerRef.current?.seekBy(d),
    hasOpenedFolder,
  });
  apiRef.current = {
    goHome,
    selectFolder,
    toggleNotes,
    playNext,
    playPrevious,
    focusSearch,
    seekBy: (d: number) => playerRef.current?.seekBy(d),
    hasOpenedFolder,
  };

  useEffect(() => {
    const isMac = navigator.platform.toLowerCase().includes("mac");
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const editing =
        target?.isContentEditable ||
        /^(input|textarea|select)$/i.test(target?.tagName ?? "");
      const mod = isMac ? e.metaKey : e.ctrlKey;
      const api = apiRef.current;

      if (editing && e.key === "Escape") {
        (target as HTMLElement).blur();
        return;
      }
      if (editing) {
        if (mod && e.key.toLowerCase() === "k") {
          e.preventDefault();
          api.focusSearch();
        }
        return;
      }
      if (!mod && !e.altKey && !e.shiftKey && api.hasOpenedFolder) {
        if (e.key === "ArrowRight") return e.preventDefault(), api.seekBy(SEEK_STEP);
        if (e.key === "ArrowLeft") return e.preventDefault(), api.seekBy(-SEEK_STEP);
      }
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (key === "o") return e.preventDefault(), void api.selectFolder();
      if (!api.hasOpenedFolder) return;
      if (e.shiftKey && key === "h") return e.preventDefault(), api.goHome();
      if (key === "k") return e.preventDefault(), api.focusSearch();
      if (key === "n") return e.preventDefault(), api.toggleNotes();
      if (e.key === "ArrowLeft") return e.preventDefault(), api.playPrevious();
      if (e.key === "ArrowRight") return e.preventDefault(), api.playNext();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => trackAccount(), []);

  useEffect(() => {
    const unlisten = onFolderDrop({
      onOver: () => setDropping(true),
      onLeave: () => setDropping(false),
      onDrop: (paths) => handleDropRef.current(paths),
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);
  const handleDropRef = useRef(handleDrop);
  handleDropRef.current = handleDrop;

  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden && wakeWantedRef.current) void acquireWake();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("beforeunload", persistProgress);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("beforeunload", persistProgress);
      void releaseWake();
    };
  }, [persistProgress]);

  const persistProgressRef = useRef(persistProgress);
  persistProgressRef.current = persistProgress;

  useEffect(() => {
    if (mode !== "tauri") return;
    const unlistenHide = onWindowHidden(() => {
      playerRef.current?.pause();
      persistProgressRef.current();
      void flushNow();
    });
    const unlistenQuit = onAppQuitRequested(() => {
      playerRef.current?.pause();
      persistProgressRef.current();
      void Promise.allSettled([
        flushNow(),
        disableSharing({ preservePreference: true }),
      ]).finally(() => {
        void quitApp();
      });
    });
    return () => {
      void unlistenHide.then((fn) => fn());
      void unlistenQuit.then((fn) => fn());
    };
  }, []);

  const prevHostOfflineRef = useRef(hostOffline);
  useEffect(() => {
    const wasOffline = prevHostOfflineRef.current;
    prevHostOfflineRef.current = hostOffline;
    if (mode === "web" && wasOffline && !hostOffline && hasOpenedFolder && rootPath) {
      void refreshCurrentFolder();
    }
  }, [hostOffline, hasOpenedFolder, rootPath, refreshCurrentFolder]);

  useEffect(() => {
    if (mode !== "web") return;
    let alive = true;
    const check = () => {
      if (document.hidden) return;
      void hostStatus().then((status) => {
        if (alive) setHostOffline(!status.online);
      });
    };
    check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    const timer = window.setInterval(check, HOST_POLL_MS);
    return () => {
      alive = false;
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (mode !== "web" || !hasOpenedFolder || !rootPath) return;
    const onActive = () => {
      if (!document.hidden) void refreshCurrentFolder();
    };
    window.addEventListener("focus", onActive);
    document.addEventListener("visibilitychange", onActive);
    return () => {
      window.removeEventListener("focus", onActive);
      document.removeEventListener("visibilitychange", onActive);
    };
  }, [hasOpenedFolder, rootPath, refreshCurrentFolder]);

  useEffect(() => {
    // Token refreshes hand back a new object for the same user; keep the old
    // one so the sync effect below does not restart.
    const adopt = (next: Account | null) =>
      setAccount((prev) => (prev?.userId === next?.userId ? prev : next));
    currentAccount()
      .then(adopt)
      .catch((e) => console.error("session restore failed", e));
    return onAccountChange(adopt);
  }, []);

  useEffect(() => {
    if (!account || mode !== "tauri") return;
    return startSync(account);
  }, [account]);

  useEffect(() => {
    const refresh = () => {
      setWatchedState(new Set(Watched.watched));
      setNoted(new Set(Notes.paths()));
      setRemoteRevision((n) => n + 1);
    };
    RemoteChanges.addEventListener("change", refresh);
    return () => RemoteChanges.removeEventListener("change", refresh);
  }, []);

  // ---- derived
  const searched = useMemo(() => searchTree(roots, query), [roots, query]);
  const visibleRoots = useMemo(
    () => filteredRoots(searched, hideWatched, watched),
    [searched, hideWatched, watched]
  );
  const totalVideos = useMemo(
    () => roots.reduce((n, r) => n + countVideos(r), 0),
    [roots]
  );
  const nextVideo = currentVideo ? videoAfter(roots, currentVideo) : null;
  const playlist = useMemo(() => videosInOrder(visibleRoots), [visibleRoots]);
  const compactPlayer = compact && hasOpenedFolder && sidebarCollapsed && currentVideo !== null;
  const hasNext = pendingWatched ? Boolean(videoAfter(roots, pendingWatched)) : false;
  const resumeSeconds =
    currentVideo && autoPlayIntent ? Watched.getProgress(currentVideo.path) ?? 0 : 0;
  const homeScreen =
    mode === "web" ? (
      <WebHome onOpen={openLibrary} />
    ) : (
      <Home
        dropping={dropping}
        onOpenFolder={selectFolder}
        onOpenPath={openFolder}
        onResume={resumeLast}
        onChanged={() => {
          setWatchedState(new Set(Watched.watched));
          bumpRecents((v) => v + 1);
        }}
        signedIn={account !== null}
      />
    );

  return (
    <div className="flex h-full flex-col">
      <AppHeader
        canGoBack={hasOpenedFolder}
        onHome={goHome}
        onShowShortcuts={() => setShowShortcuts(true)}
        onShowSettings={mode === "tauri" ? () => setShowSettings(true) : undefined}
        account={account}
        onSignIn={() => setSigningIn(true)}
        hostOffline={mode === "web" && hostOffline}
        title={compactPlayer ? folderTrailFor(currentVideo).at(-1) ?? rootName : undefined}
        onShowLibrary={compactPlayer ? () => setSidebarCollapsed(false) : undefined}
      />

      {!hasOpenedFolder ? (
        homeScreen
      ) : compact ? (
        <div className="relative flex min-h-0 min-w-0 flex-1">
          {sidebarCollapsed && currentVideo ? (
            <PlayerArea
              video={currentVideo}
              folderTrail={folderTrailFor(currentVideo)}
              watched={currentVideo ? watched.has(currentVideo.path) : false}
              nextVideo={nextVideo}
              autoplayNext={autoplayNext}
              showingNotes={showingNotes}
              hasNotes={currentVideo ? noted.has(currentVideo.path) : false}
              showDetails={showDetails}
              sidebarCollapsed={sidebarCollapsed}
              compact
              playlist={playlist}
              watchedPaths={watched}
              audioTracks={audioTracks}
              activeAudio={activeAudio}
              onSelectAudio={(idx) => setSelectedAudio(idx)}
              onHome={goHome}
              onExpandSidebar={() => setSidebarCollapsed(false)}
              onNext={playNext}
              onPlay={handleVideoTap}
              onToggleAutoplay={() => setAutoplayNext((v) => !v)}
              onToggleNotes={toggleNotes}
              onToggleDetails={() => {
                const next = !showDetails;
                setShowDetails(next);
                setShowDetailsState(next);
              }}
            >
              {currentVideo && (
                <>
                  <Player
                    ref={playerRef}
                    key={`${currentVideo.path}#${playNonce}`}
                    path={currentVideo.path}
                    audioTrack={selectedAudio}
                    autoPlay={autoPlayIntent}
                    resumeSeconds={resumeSeconds}
                    speed={speed}
                    onEnded={stableEnded}
                    onProgress={stableProgress}
                    onPlayingChange={stablePlaying}
                    onSpeedChange={stableSpeed}
                    onDuration={stableDuration}
                    onAudioTracksChange={handleAudioTracksChange}
                  />
                  <AnimatePresence>
                    {pendingWatched && (
                      <WatchedBanner
                        video={pendingWatched}
                        hasNext={hasNext}
                        onSkip={() => skipPendingToNext(pendingWatched)}
                        onRestart={() => restartFromBeginning(pendingWatched)}
                      />
                    )}
                  </AnimatePresence>
                </>
              )}
            </PlayerArea>
          ) : (
            <Sidebar
              rootName={rootName}
              roots={visibleRoots}
              totalVideos={totalVideos}
              isLoading={isLoading}
              hideWatched={hideWatched}
              watched={watched}
              noted={noted}
              expanded={expanded}
              currentPath={currentVideo?.path ?? null}
              query={query}
              searchRef={searchRef}
              onQueryChange={setQuery}
              onToggleHideWatched={() => setHideWatched((v) => !v)}
              onCollapse={() => setSidebarCollapsed(true)}
              canCollapse={currentVideo !== null}
              onRefresh={() => void refreshCurrentFolder()}
              isRefreshing={isRefreshing}
              onToggleExpand={(path) =>
                setExpanded((prev) => {
                  const next = new Set(prev);
                  next.has(path) ? next.delete(path) : next.add(path);
                  return next;
                })
              }
              onPlay={handleVideoTap}
              onMarkWatched={markWatched}
              onMarkUnwatched={markUnwatched}
            />
          )}

          <AnimatePresence>
            {showingNotes && currentVideo && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.18 }}
                className="absolute inset-0 z-30 flex justify-end bg-black/40"
              >
                <button
                  type="button"
                  aria-label="Close notes"
                  className="min-w-0 flex-1"
                  onClick={() => setShowingNotes(false)}
                />
                <motion.div
                  initial={{ x: "100%" }}
                  animate={{ x: 0 }}
                  exit={{ x: "100%" }}
                  transition={{ type: "spring", stiffness: 380, damping: 36 }}
                  className="h-full w-[min(100%,22rem)] shadow-2xl"
                >
                  <NotesPanel
                    key={remoteRevision}
                    video={currentVideo}
                    onNotesChange={() => setNoted(new Set(Notes.paths()))}
                    onClose={() => setShowingNotes(false)}
                  />
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <ResizablePanelGroup
            direction="horizontal"
            autoSaveId="vpp-split"
            className="min-h-0 flex-1"
          >
            <ResizablePanel
              id="sidebar"
              order={1}
              ref={sidebarPanelRef}
              defaultSize={22}
              minSize={14}
              maxSize={40}
              collapsible
              collapsedSize={0}
              onCollapse={() => setSidebarCollapsed(true)}
              onExpand={() => setSidebarCollapsed(false)}
            >
              <Sidebar
                rootName={rootName}
                roots={visibleRoots}
                totalVideos={totalVideos}
                isLoading={isLoading}
                hideWatched={hideWatched}
                watched={watched}
                noted={noted}
                expanded={expanded}
                currentPath={currentVideo?.path ?? null}
                query={query}
                searchRef={searchRef}
                onQueryChange={setQuery}
                onToggleHideWatched={() => setHideWatched((v) => !v)}
                onCollapse={() => sidebarPanelRef.current?.collapse()}
                onRefresh={() => void refreshCurrentFolder()}
                isRefreshing={isRefreshing}
                onToggleExpand={(path) =>
                  setExpanded((prev) => {
                    const next = new Set(prev);
                    next.has(path) ? next.delete(path) : next.add(path);
                    return next;
                  })
                }
                onPlay={handleVideoTap}
                onMarkWatched={markWatched}
                onMarkUnwatched={markUnwatched}
              />
            </ResizablePanel>

            <ResizableHandle />

            <ResizablePanel id="main" order={2} minSize={30}>
              <PlayerArea
                video={currentVideo}
                folderTrail={folderTrailFor(currentVideo)}
                watched={currentVideo ? watched.has(currentVideo.path) : false}
                nextVideo={nextVideo}
                autoplayNext={autoplayNext}
                showingNotes={showingNotes}
                hasNotes={currentVideo ? noted.has(currentVideo.path) : false}
                showDetails={showDetails}
                sidebarCollapsed={sidebarCollapsed}
                audioTracks={audioTracks}
                activeAudio={activeAudio}
                onSelectAudio={(idx) => setSelectedAudio(idx)}
                onHome={goHome}
                onExpandSidebar={() => sidebarPanelRef.current?.expand()}
                onNext={playNext}
                onToggleAutoplay={() => setAutoplayNext((v) => !v)}
                onToggleNotes={toggleNotes}
                onToggleDetails={() => {
                  const next = !showDetails;
                  setShowDetails(next);
                  setShowDetailsState(next);
                }}
              >
                {currentVideo && (
                  <>
                    <Player
                      ref={playerRef}
                      key={`${currentVideo.path}#${playNonce}`}
                      path={currentVideo.path}
                      audioTrack={selectedAudio}
                      autoPlay={autoPlayIntent}
                      resumeSeconds={resumeSeconds}
                      speed={speed}
                      onEnded={stableEnded}
                      onProgress={stableProgress}
                      onPlayingChange={stablePlaying}
                      onSpeedChange={stableSpeed}
                      onDuration={stableDuration}
                      onAudioTracksChange={handleAudioTracksChange}
                    />
                    <AnimatePresence>
                      {pendingWatched && (
                        <WatchedBanner
                          video={pendingWatched}
                          hasNext={hasNext}
                          onSkip={() => skipPendingToNext(pendingWatched)}
                          onRestart={() => restartFromBeginning(pendingWatched)}
                        />
                      )}
                    </AnimatePresence>
                  </>
                )}
              </PlayerArea>
            </ResizablePanel>

            {showingNotes && <ResizableHandle key="notes-handle" />}
            {showingNotes && (
              <ResizablePanel id="notes" order={3} defaultSize={24} minSize={16} maxSize={40}>
                <NotesPanel
                  key={remoteRevision}
                  video={currentVideo}
                  onNotesChange={() => setNoted(new Set(Notes.paths()))}
                />
              </ResizablePanel>
            )}
          </ResizablePanelGroup>
        </div>
      )}

      <AnimatePresence>
        {dropping && hasOpenedFolder && (
          <motion.div
            initial={{ opacity: 0, scale: 0.99 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.99 }}
            transition={{ duration: 0.15 }}
            className="pointer-events-none fixed inset-2 z-40 rounded-xl border-2 border-dashed border-primary"
          />
        )}
      </AnimatePresence>

      <ShortcutsDialog open={showShortcuts} onOpenChange={setShowShortcuts} />
      <SettingsDialog
        open={showSettings}
        onOpenChange={setShowSettings}
        onSignIn={() => {
          setShowSettings(false);
          setSigningIn(true);
        }}
      />
      <SignInDialog open={signingIn} onOpenChange={setSigningIn} />
      <LinkLibraryDialog
        key={linkRequest?.path ?? "none"}
        request={linkRequest}
        onClose={(done) => setLinkRequest((current) => (current === done ? null : current))}
      />
    </div>
  );
}
