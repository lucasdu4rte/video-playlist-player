import { useEffect, useRef, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  Home as HomeIcon,
  ChevronRight,
  ChevronDown,
  PanelLeftOpen,
  SkipForward,
  StickyNote,
  PlaySquare,
  FileVideo2,
  Play,
  Check,
  AudioLines,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import { MiddleTruncate } from "@/components/MiddleTruncate";
import { Playback } from "@/lib/store";
import type { AudioTrackInfo, FileNode } from "@/lib/platform";
import { cn } from "@/lib/utils";

const ACTIVE_ROW_SPRING = { type: "spring" as const, stiffness: 460, damping: 36 };
const DETAILS_TRANSITION = { duration: 0.2, ease: [0.22, 1, 0.36, 1] as const };

function formatTime(seconds?: number) {
  if (!seconds || !Number.isFinite(seconds)) return null;
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return `${h ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`;
}

type Props = {
  video: FileNode | null;
  /** Folder names from the opened root down to the video's own folder. */
  folderTrail: string[];
  watched: boolean;
  hasNotes: boolean;
  nextVideo: FileNode | null;
  autoplayNext: boolean;
  showingNotes: boolean;
  showDetails: boolean;
  sidebarCollapsed: boolean;
  compact?: boolean;
  playlist?: FileNode[];
  watchedPaths?: Set<string>;
  audioTracks?: AudioTrackInfo[];
  activeAudio?: number;
  onSelectAudio?: (index: number) => void;
  onHome: () => void;
  onExpandSidebar: () => void;
  onNext: () => void;
  onToggleAutoplay: () => void;
  onToggleNotes: () => void;
  onToggleDetails: () => void;
  onPlay?: (node: FileNode) => void;
  children: ReactNode;
};

export function PlayerArea(props: Props) {
  if (props.compact) return <CompactPlayerArea {...props} />;
  return <DesktopPlayerArea {...props} />;
}

function CompactPlayerArea(props: Props) {
  const { video } = props;
  const playlist = props.playlist ?? [];
  const currentRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    currentRef.current?.scrollIntoView({ block: "nearest" });
  }, [video?.path]);

  return (
    <div className="flex h-full w-full min-h-0 min-w-0 flex-col">
      <div className="relative aspect-video w-full shrink-0 bg-black">
        {video ? (
          props.children
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 bg-card px-4 text-center text-muted-foreground">
            <PlaySquare className="size-11 opacity-40" />
            <div className="text-base font-semibold text-foreground">
              Select a video
            </div>
          </div>
        )}
      </div>

      {video && (
        <div className="flex shrink-0 flex-col gap-3 px-4 pt-4">
          <motion.div
            key={video.path}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.16, ease: "easeOut" }}
            className="min-w-0"
          >
            <h1 className="truncate text-xl font-semibold tracking-[-0.03em]">
              {video.name}
            </h1>
            <p className="mt-1 text-xs text-muted-foreground">
              {formatTime(Playback.duration(video.path)) ?? "—"}
              <span className="mx-2 opacity-50">·</span>
              {props.watched ? "Watched" : "Not finished"}
            </p>
          </motion.div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex h-8 items-center gap-2 rounded-md border bg-background px-2.5 text-xs shadow-xs dark:border-input dark:bg-input/30">
              <SkipForward className="size-[15px]" />
              Autoplay
              <Switch
                size="sm"
                checked={props.autoplayNext}
                onCheckedChange={() => props.onToggleAutoplay()}
                aria-label="Autoplay"
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={props.onToggleNotes}
              className={cn(
                "text-xs",
                props.showingNotes && "border-primary/50 text-primary"
              )}
            >
              <StickyNote className="size-[15px]" /> Notes
              {props.hasNotes && (
                <span className="ml-1 size-1.5 rounded-full bg-primary" />
              )}
            </Button>
            <AudioTrackPicker
              tracks={props.audioTracks}
              active={props.activeAudio}
              onSelect={props.onSelectAudio}
            />
            {props.nextVideo && (
              <Button
                variant="outline"
                size="sm"
                className="text-xs"
                onClick={props.onNext}
              >
                Next <SkipForward className="size-[15px]" />
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="mt-3 min-h-0 flex-1 overflow-y-auto px-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {playlist.map((item) => {
          const current = item.path === video?.path;
          const done = props.watchedPaths?.has(item.path) ?? false;
          return (
            <button
              key={item.path}
              ref={current ? currentRef : undefined}
              type="button"
              onClick={() => props.onPlay?.(item)}
              className={cn(
                "relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2.5 text-left text-sm transition-colors",
                current
                  ? "text-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground"
              )}
            >
              {current && (
                <motion.span
                  layoutId="compact-active-video"
                  transition={ACTIVE_ROW_SPRING}
                  className="pointer-events-none absolute inset-0 rounded-lg bg-primary-soft"
                />
              )}
              {current ? (
                <Play className="relative z-10 size-4 shrink-0 text-primary" />
              ) : done ? (
                <Check className="relative z-10 size-4 shrink-0 text-success" />
              ) : (
                <FileVideo2 className="relative z-10 size-4 shrink-0" />
              )}
              <MiddleTruncate text={item.name} className="relative z-10 min-w-0 flex-1" />
              <span className="relative z-10 shrink-0 text-xs text-muted-foreground">
                {formatTime(Playback.duration(item.path)) ?? ""}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function DesktopPlayerArea(props: Props) {
  const { video } = props;
  const showDetails = Boolean(video) && props.showDetails;
  const lastFolder = props.folderTrail.at(-1);

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-y-auto px-3 pb-4 sm:px-8 sm:pb-5">
      <div className="flex min-h-12 flex-none items-center justify-between gap-3 py-2 sm:h-[68px] sm:py-0">
        <nav className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          {props.sidebarCollapsed && (
            <button
              onClick={props.onExpandSidebar}
              aria-label="Show library"
              className="mr-1 shrink-0 text-muted-foreground hover:text-foreground"
            >
              <PanelLeftOpen className="size-[18px]" />
            </button>
          )}
          <button
            onClick={props.onHome}
            className="flex shrink-0 items-center gap-1.5 hover:text-foreground"
          >
            <HomeIcon className="size-3.5" /> Home
          </button>
          {video && (
            <>
              {props.folderTrail.map((name, index) => (
                <span
                  key={`${name}-${index}`}
                  className={cn(
                    "flex min-w-0 items-center gap-2",
                    index < props.folderTrail.length - 1 && "hidden sm:flex"
                  )}
                >
                  <ChevronRight className="size-3.5 shrink-0" />
                  <span className="max-w-28 truncate sm:max-w-52">{name}</span>
                </span>
              ))}
              <ChevronRight className="size-3.5 shrink-0" />
              <MiddleTruncate
                text={video.name}
                className="min-w-0 font-semibold text-foreground"
              />
            </>
          )}
        </nav>

        {video && (
          <button
            onClick={props.onToggleDetails}
            className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
          >
            <span className="hidden sm:inline">
              {props.showDetails ? "Hide details" : "Show details"}
            </span>
            <span className="sm:hidden">Details</span>
            <ChevronDown
              className={cn(
                "size-3.5 transition-transform",
                !props.showDetails && "rotate-180"
              )}
            />
          </button>
        )}
      </div>

      <div className="flex min-h-0 flex-1 items-center justify-center">
        <div
          className="relative aspect-video max-h-full w-full max-w-[1100px] overflow-hidden rounded-xl border bg-black"
          style={{ containIntrinsicSize: "auto" }}
        >
          {video ? (
            props.children
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-2 bg-card px-4 text-center text-muted-foreground">
              <PlaySquare className="size-11 opacity-40" />
              <div className="text-base font-semibold text-foreground">
                Select a video
              </div>
            </div>
          )}
        </div>
      </div>

      <AnimatePresence initial={false}>
        {showDetails && video && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={DETAILS_TRANSITION}
            className="flex-none overflow-hidden"
          >
            <div className="flex flex-none flex-col gap-4 px-0.5 pb-4 pt-5 sm:flex-row sm:items-end sm:justify-between sm:gap-5 sm:pb-5 sm:pt-6">
              <div className="min-w-0">
                <p className="eyebrow mb-2">{lastFolder ?? ""}</p>
                <h1 className="truncate text-xl font-semibold tracking-[-0.03em] sm:text-[26px]">
                  {video.name}
                </h1>
                <p className="mt-2 text-xs text-muted-foreground">
                  {formatTime(Playback.duration(video.path)) ?? "—"}
                  <span className="mx-2 opacity-50">·</span>
                  {props.watched ? "Watched" : "Not finished"}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={props.onToggleAutoplay}
                  className={cn(
                    "text-xs",
                    props.autoplayNext && "border-primary/50 text-primary"
                  )}
                >
                  <SkipForward className="size-[15px]" /> Autoplay
                  {props.autoplayNext && (
                    <span className="ml-1 size-1.5 rounded-full bg-primary" />
                  )}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={props.onToggleNotes}
                  className={cn(
                    "text-xs",
                    props.showingNotes && "border-primary/50 text-primary"
                  )}
                >
                  <StickyNote className="size-[15px]" /> Notes
                  {props.hasNotes && (
                    <span className="ml-1 size-1.5 rounded-full bg-primary" />
                  )}
                </Button>
                <AudioTrackPicker
                  tracks={props.audioTracks}
                  active={props.activeAudio}
                  onSelect={props.onSelectAudio}
                />
              </div>
            </div>

            {props.nextVideo && (
              <div className="flex flex-none flex-col gap-3 border-t pt-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <div className="flex min-w-0 items-center gap-3">
                  <span className="eyebrow shrink-0">Up next</span>
                  <MiddleTruncate
                    text={props.nextVideo.name}
                    className="min-w-0 text-[13px] font-semibold"
                  />
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {formatTime(Playback.duration(props.nextVideo.path)) ?? ""}
                  </span>
                </div>
                <Button size="sm" className="shrink-0 self-start text-xs sm:self-auto" onClick={props.onNext}>
                  Next video <SkipForward className="size-[15px]" />
                </Button>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function AudioTrackPicker({
  tracks,
  active,
  onSelect,
}: {
  tracks?: AudioTrackInfo[];
  active?: number;
  onSelect?: (index: number) => void;
}) {
  if (!tracks || tracks.length <= 1 || !onSelect) return null;
  const current = tracks.find((t) => t.index === active) ?? tracks[0];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="max-w-44 text-xs" aria-label="Audio track">
          <AudioLines className="size-[15px] shrink-0" />
          <span className="truncate">{current.label}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {tracks.map((track) => (
          <DropdownMenuItem
            key={track.index}
            onClick={() => {
              if (track.index !== current.index) onSelect(track.index);
            }}
          >
            <Check
              className={cn(
                "size-3.5 shrink-0",
                track.index === current.index ? "opacity-100" : "opacity-0"
              )}
            />
            <span className="truncate">{track.label}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
