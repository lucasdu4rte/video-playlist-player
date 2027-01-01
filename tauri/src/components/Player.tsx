import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { Play, Pause, ChevronsRight, ChevronsLeft, CloudOff, FileX, FileWarning } from "lucide-react";
import {
  MediaPlayer,
  MediaProvider,
  Track,
  isHLSProvider,
  type MediaPlayerInstance,
} from "@vidstack/react";
import {
  DefaultVideoLayout,
  defaultLayoutIcons,
} from "@vidstack/react/player/layouts/default";
import "@vidstack/react/player/styles/default/theme.css";
import "@vidstack/react/player/styles/default/layouts/video.css";
import {
  mode,
  resolveMedia,
  type AudioTrackInfo,
  type SubtitleTrack,
} from "@/lib/platform";
import { MediaUnavailableError, type MediaFailure } from "@/lib/host";
import { isValidEndedDuration, shouldPreferNativeHLS } from "@/lib/hlsSupport";
import { Button } from "@/components/ui/button";

function mimeFor(path: string) {
  const clean = path.split(/[?#]/, 1)[0];
  const ext = clean.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "mp4":
    case "m4v":
    case "mov":
      return "video/mp4";
    case "webm":
      return "video/webm";
    case "m3u8":
      return "application/vnd.apple.mpegurl";
    case "ogg":
    case "ogv":
      return "video/ogg";
    default:
      return undefined;
  }
}

type Source =
  | { status: "resolving" }
  | { status: "ready"; src: string; subtitles: SubtitleTrack[] }
  | { status: "failed"; reason: MediaFailure };

function failureOf(error: unknown): MediaFailure {
  if (error instanceof MediaUnavailableError) return error.reason;
  if (error instanceof Error && /missing/i.test(error.message)) return "missing";
  return "unplayable";
}

const FAILURE_COPY = {
  offline: {
    icon: CloudOff,
    title: "PC offline",
    body: "Videos unavailable. Notes and progress still work.",
  },
  missing: {
    icon: FileX,
    title: "Video not found",
    body: "Moved or deleted on the host PC.",
  },
  unplayable: {
    icon: FileWarning,
    title: "Can’t play video",
    body: "Unsupported format or file too large.",
  },
} as const;

type Props = {
  path: string;
  audioTrack?: number;
  autoPlay: boolean;
  resumeSeconds: number;
  speed: number;
  onEnded: () => void;
  onProgress: (seconds: number) => void;
  onPlayingChange: (playing: boolean) => void;
  onSpeedChange: (speed: number) => void;
  onDuration: (seconds: number) => void;
  onAudioTracksChange?: (tracks: AudioTrackInfo[], active: number) => void;
  ref?: Ref<PlayerHandle>;
};

type FlashKind = "play" | "pause" | "forward" | "back";

export type PlayerHandle = {
  /** Nudge playback by `delta` seconds, clamped to the media duration. */
  seekBy: (delta: number) => void;
  pause: () => void;
};

// Vidstack's default layout ships an aligned, accessible control bar, so the
// player carries no hand-written chrome CSS of its own.
export function Player({
  path,
  audioTrack,
  autoPlay,
  resumeSeconds,
  speed,
  onEnded,
  onProgress,
  onPlayingChange,
  onSpeedChange,
  onDuration,
  onAudioTracksChange,
  ref,
}: Props) {
  const playerRef = useRef<MediaPlayerInstance | null>(null);
  const [flash, setFlash] = useState<{ kind: FlashKind; id: number } | null>(null);
  const flashIdRef = useRef(0);
  const startedRef = useRef(false);
  const resumedRef = useRef(false);
  const pendingSeekRef = useRef<number | null>(null);
  const prevPathRef = useRef(path);
  const onAudioTracksChangeRef = useRef(onAudioTracksChange);
  onAudioTracksChangeRef.current = onAudioTracksChange;
  const [source, setSource] = useState<Source>({ status: "resolving" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    if (prevPathRef.current === path && playerRef.current) {
      const t = playerRef.current.currentTime;
      if (Number.isFinite(t) && t > 0) pendingSeekRef.current = t;
    } else {
      prevPathRef.current = path;
      pendingSeekRef.current = null;
      resumedRef.current = false;
    }

    setSource({ status: "resolving" });
    resolveMedia(path, audioTrack).then(
      (resolved) => {
        if (cancelled) return;
        onAudioTracksChangeRef.current?.(resolved.audioTracks, resolved.activeAudio);
        setSource({ status: "ready", src: resolved.src, subtitles: resolved.subtitles });
      },
      (error: unknown) => {
        if (!cancelled) setSource({ status: "failed", reason: failureOf(error) });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [path, audioTrack, attempt]);

  const showFlash = (kind: FlashKind) =>
    setFlash({ kind, id: ++flashIdRef.current });

  useImperativeHandle(
    ref,
    () => ({
      seekBy(delta: number) {
        const p = playerRef.current;
        if (!p) return;
        const now = p.currentTime;
        const total = p.state.duration;
        if (!Number.isFinite(now)) return;
        const max = Number.isFinite(total) && total > 0 ? total : now + delta;
        p.currentTime = Math.max(0, Math.min(now + delta, max));
        showFlash(delta >= 0 ? "forward" : "back");
      },
      pause() {
        playerRef.current?.pause();
      },
    }),
    []
  );

  const FlashIcon = flash && FLASH_ICONS[flash.kind];

  if (source.status === "failed") {
    return (
      <MediaFailureNotice
        reason={source.reason}
        onRetry={() => setAttempt((n) => n + 1)}
      />
    );
  }
  if (source.status === "resolving") {
    return (
      <div
        className="flex h-full w-full items-center justify-center bg-card text-sm text-muted-foreground"
        aria-busy="true"
      >
        Preparing video…
      </div>
    );
  }
  const { src, subtitles } = source;
  const type = mimeFor(src) ?? mimeFor(path);

  // Anchored to the box's edges rather than sized at 100% of it: WebKit
  // resolves a percentage height against the aspect-ratio height, ignoring the
  // max-height that clamps the box, which pushed the control bar out of view.
  return (
    <div className="absolute inset-0 flex">
      <MediaPlayer
        ref={playerRef}
        className="h-full w-full"
        src={type ? { src, type } : src}
        crossOrigin={mode === "web" ? "anonymous" : undefined}
        autoPlay={autoPlay}
        playsInline
        preferNativeHLS={shouldPreferNativeHLS(mode)}
        streamType="on-demand"
        playbackRate={speed}
        onProviderChange={(provider) => {
          if (isHLSProvider(provider)) provider.library = () => import("hls.js");
        }}
        onLoadedMetadata={() => {
          const p = playerRef.current;
          if (!p) return;
          const total = p.state.duration;
          if (Number.isFinite(total) && total > 0) onDuration(total);
          if (pendingSeekRef.current !== null) {
            const target = pendingSeekRef.current;
            pendingSeekRef.current = null;
            p.currentTime = target;
            return;
          }
          // Resume once per mount, and only when we meant to start playing.
          if (autoPlay && resumeSeconds > 0 && !resumedRef.current) {
            resumedRef.current = true;
            p.currentTime = resumeSeconds;
          }
        }}
        onTimeUpdate={({ currentTime }) => onProgress(currentTime)}
        onEnded={() => {
          const duration = playerRef.current?.state.duration ?? 0;
          if (!isValidEndedDuration(duration)) return;
          onEnded();
        }}
        onError={() => setSource({ status: "failed", reason: "unplayable" })}
        onPlay={() => {
          onPlayingChange(true);
          // Skip the autoplay that starts each video — only echo user toggles.
          if (startedRef.current) showFlash("play");
          else startedRef.current = true;
        }}
        onPause={() => {
          onPlayingChange(false);
          if (!playerRef.current?.state.ended) showFlash("pause");
        }}
        onRateChange={(rate) => {
          if (typeof rate === "number" && rate !== speed) onSpeedChange(rate);
        }}
      >
        {/* Vidstack sizes the <video> by width at 16:9, so a short player crops it; filling the height lets object-fit letterbox instead.
            Needs !important: Vidstack's CSS is unlayered and beats any Tailwind utility regardless of specificity. */}
        <MediaProvider className="[&_video]:h-full!">
          {subtitles.map((track) => (
            <Track
              key={track.id}
              src={track.src}
              kind="subtitles"
              label={track.label}
              language={track.language ?? undefined}
              type="vtt"
            />
          ))}
        </MediaProvider>
        {/* The Cast button loads Google's SDK from gstatic.com, which neither CSP allows; without it the button would do nothing. */}
        <DefaultVideoLayout
          icons={defaultLayoutIcons}
          slots={{ googleCastButton: null }}
          smallLayoutWhen={({ width }) => width < 576}
        />
      </MediaPlayer>

      {FlashIcon && (
        <div
          key={flash.id}
          className="player-flash"
          aria-hidden="true"
          onAnimationEnd={() => setFlash(null)}
        >
          <FlashIcon className="size-9" strokeWidth={2.5} />
        </div>
      )}
    </div>
  );
}

const FLASH_ICONS = {
  play: Play,
  pause: Pause,
  forward: ChevronsRight,
  back: ChevronsLeft,
} as const;

function MediaFailureNotice({
  reason,
  onRetry,
}: {
  reason: MediaFailure;
  onRetry: () => void;
}) {
  const copy = FAILURE_COPY[reason];
  const Icon = copy.icon;
  return (
    <div
      role="alert"
      className="flex h-full w-full flex-col items-center justify-center gap-2 bg-card px-6 text-center text-muted-foreground"
    >
      <Icon className="size-11 opacity-40" />
      <div className="text-base font-semibold text-foreground">{copy.title}</div>
      <div className="max-w-80 text-xs">{copy.body}</div>
      <Button variant="outline" size="sm" className="mt-2 text-xs" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}
