import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { motion } from "motion/react";
import { Effect } from "@animate-ui/react/primitives/effects/effect";
import {
  FolderOpen,
  Plus,
  ChevronRight,
  AlertTriangle,
  Play,
  Globe,
  Loader2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuCheckboxItem,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DropOverlay } from "@/components/DropOverlay";
import { MiddleTruncate } from "@/components/MiddleTruncate";
import { CARD_SPRING, EASE_OUT, staggerDelay } from "@/lib/motion";
import { pathExists, revealInFinder } from "@/lib/platform";
import {
  onWebLibraries,
  setOnWeb,
  sharingAccount,
  subscribeSharing,
} from "@/lib/sharing";
import {
  Watched,
  Notes,
  Recents,
  Playback,
  type RecentFolder,
} from "@/lib/store";
import { cn } from "@/lib/utils";

const rtf = new Intl.RelativeTimeFormat(undefined, {
  style: "long",
  numeric: "auto",
});

function relativeDate(ts: number) {
  const diff = (ts - Date.now()) / 1000;
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31536000],
    ["month", 2592000],
    ["week", 604800],
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
    ["second", 1],
  ];
  for (const [unit, secs] of units) {
    if (Math.abs(diff) >= secs || unit === "second")
      return rtf.format(Math.trunc(diff / secs), unit);
  }
  return "";
}

function formatTime(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return `${h ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`;
}

type RemoveCandidate = {
  folder: RecentFolder;
  watchedCount: number;
  notesCount: number;
};

type DialogState =
  | { kind: "unavailable"; folder: RecentFolder }
  | { kind: "confirm"; candidate: RemoveCandidate }
  | null;

type Props = {
  dropping: boolean;
  onOpenFolder: () => void;
  onOpenPath: (path: string) => void;
  onResume: (rootPath: string, videoPath: string) => void;
  onChanged: () => void;
  signedIn: boolean;
};

export function Home({
  dropping,
  onOpenFolder,
  onOpenPath,
  onResume,
  onChanged,
  signedIn,
}: Props) {
  const [dialog, setDialog] = useState<DialogState>(null);
  const lastDialogRef = useRef<DialogState>(null);
  if (dialog) lastDialogRef.current = dialog;
  const displayedDialog = dialog ?? lastDialogRef.current;
  const [togglingWeb, setTogglingWeb] = useState<Set<string>>(() => new Set());
  const [shareError, setShareError] = useState<string | null>(null);
  const account = useSyncExternalStore(subscribeSharing, sharingAccount);
  const shared = useSyncExternalStore(subscribeSharing, onWebLibraries);

  const toggleWeb = (folder: RecentFolder, value: boolean) => {
    const id = Recents.libraryIdFor(folder.path);
    setShareError(null);
    setTogglingWeb((prev) => new Set(prev).add(id));
    setOnWeb(id, value)
      .catch((e) => {
        console.error("toggle web access failed", e);
        setShareError(`Could not update web access for “${folder.name}”.`);
      })
      .finally(() => {
        setTogglingWeb((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      });
  };

  const folders = Recents.folders;
  const last = Playback.last;

  const openFolder = async (folder: RecentFolder) => {
    if (await pathExists(folder.path)) onOpenPath(folder.path);
    else setDialog({ kind: "unavailable", folder });
  };

  const requestRemove = (folder: RecentFolder) => {
    const w = Watched.watchedCount(folder.path);
    const n = Notes.notesCount(folder.path);
    if (w === 0 && n === 0) performRemove(folder);
    else
      setDialog({
        kind: "confirm",
        candidate: { folder, watchedCount: w, notesCount: n },
      });
  };

  const performRemove = (folder: RecentFolder) => {
    const id = Recents.libraryIdFor(folder.path);
    Watched.removeAll(folder.path);
    Notes.removeAll(folder.path);
    Playback.clearLastPlayedUnder(folder.path);
    Recents.remove(folder.id);
    if (account && shared.has(id)) {
      setOnWeb(id, false).catch((e) => console.error("unshare removed folder failed", e));
    }
    setDialog(null);
    onChanged();
  };

  return (
    <div className="relative min-h-0 flex-1 overflow-auto">
      <div className="mx-auto max-w-[1180px] px-4 pb-16 pt-8 sm:px-11 sm:pb-20 sm:pt-14">
        <Effect fade slide={{ direction: "up", offset: 10 }}>
          <section className="flex flex-col gap-6 pb-10 sm:flex-row sm:items-end sm:justify-between sm:gap-8 sm:pb-14">
            <div className="min-w-0">
              <h1 className="text-3xl font-semibold tracking-[-0.04em] sm:text-5xl">
                Folders
              </h1>
            </div>
            <Button size="lg" className="shrink-0 self-start sm:self-auto" onClick={onOpenFolder}>
              <Plus className="size-[18px]" />
              Add folder
            </Button>
          </section>
        </Effect>

        <SectionHeading
          title="Recent"
          action={
            folders.length > 1 ? (
              <button
                className="flex items-center gap-1 text-[13px] text-primary"
                onClick={() => void openFolder(folders[0])}
              >
                Open latest <ChevronRight className="size-[15px]" />
              </button>
            ) : null
          }
        />

        {shareError && (
          <p role="alert" className="mb-4 text-sm text-destructive">
            {shareError}
          </p>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          {folders.map((folder, index) => {
            const id = Recents.libraryIdFor(folder.path);
            return (
              <Effect
                key={folder.id}
                fade
                slide={{ direction: "up", offset: 12 }}
                delay={staggerDelay(index)}
              >
                <RecentCard
                  folder={folder}
                  canShare={account !== null}
                  onWeb={shared.has(id)}
                  togglingWeb={togglingWeb.has(id)}
                  onOpen={() => void openFolder(folder)}
                  onReveal={() => void revealInFinder(folder.path)}
                  onRemove={() => requestRemove(folder)}
                  onToggleWeb={(value) => toggleWeb(folder, value)}
                />
              </Effect>
            );
          })}

          <Effect
            fade
            slide={{ direction: "up", offset: 12 }}
            delay={staggerDelay(folders.length)}
          >
            <motion.button
              onClick={onOpenFolder}
              whileHover={{ y: -2 }}
              whileTap={{ scale: 0.985 }}
              transition={CARD_SPRING}
              className="flex min-h-[220px] w-full flex-col items-center justify-center gap-3 rounded-xl border border-dashed bg-card p-[18px] transition-colors hover:border-primary/50"
            >
              <span className="grid size-12 place-items-center rounded-full border border-dashed text-primary">
                <Plus className="size-5" />
              </span>
              <strong className="text-base">Add folder</strong>
            </motion.button>
          </Effect>
        </div>

        {last && (
          <Effect fade slide={{ direction: "up", offset: 10 }} delay={80}>
            <SectionHeading
              className="mt-14"
              title="Continue watching"
            />
            <ContinueCard
              last={last}
              onResume={() => onResume(last.rootPath, last.path)}
            />
          </Effect>
        )}
      </div>

      <DropOverlay visible={dropping} />

      <Dialog open={!!dialog} onOpenChange={(o) => !o && setDialog(null)}>
        <DialogContent>
          {displayedDialog?.kind === "unavailable" && (
            <>
              <DialogHeader>
                <DialogTitle>Folder unavailable</DialogTitle>
                <DialogDescription>
                  “{displayedDialog.folder.name}” was moved, deleted, or disconnected.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="secondary" onClick={() => setDialog(null)}>
                  Keep
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => requestRemove(displayedDialog.folder)}
                >
                  Remove
                </Button>
              </DialogFooter>
            </>
          )}
          {displayedDialog?.kind === "confirm" && (
            <>
              <DialogHeader>
                <DialogTitle>Remove “{displayedDialog.candidate.folder.name}”?</DialogTitle>
                <DialogDescription>
                  {removalMessage(displayedDialog.candidate, signedIn)}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="secondary" onClick={() => setDialog(null)}>
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => performRemove(displayedDialog.candidate.folder)}
                >
                  Remove
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function SectionHeading({
  title,
  action,
  className,
}: {
  title: string;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "mb-5 flex flex-col gap-3 border-t pt-7 sm:flex-row sm:items-end sm:justify-between",
        className
      )}
    >
      <h2 className="text-xl font-semibold">{title}</h2>
      {action}
    </div>
  );
}

function removalMessage(c: RemoveCandidate, signedIn: boolean) {
  const parts: string[] = [];
  if (c.watchedCount > 0)
    parts.push(
      `${c.watchedCount} watched ${c.watchedCount === 1 ? "mark" : "marks"}`
    );
  if (c.notesCount > 0)
    parts.push(`${c.notesCount} ${c.notesCount === 1 ? "note" : "notes"}`);
  const where = signedIn ? " on all devices" : "";
  return `Deletes ${parts.join(" and ")}${where}. Cannot be undone.`;
}

function RecentCard({
  folder,
  canShare,
  onWeb,
  togglingWeb,
  onOpen,
  onReveal,
  onRemove,
  onToggleWeb,
}: {
  folder: RecentFolder;
  canShare: boolean;
  onWeb: boolean;
  togglingWeb: boolean;
  onOpen: () => void;
  onReveal: () => void;
  onRemove: () => void;
  onToggleWeb: (value: boolean) => void;
}) {
  const [available, setAvailable] = useState(true);

  useEffect(() => {
    let alive = true;
    void pathExists(folder.path).then((ok) => alive && setAvailable(ok));
    return () => {
      alive = false;
    };
  }, [folder.path]);

  const watched = Watched.watchedCount(folder.path);

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <motion.div
          whileHover={{ y: -2 }}
          transition={CARD_SPRING}
          className="group relative"
        >
          <motion.button
            onClick={onOpen}
            title={folder.path}
            whileTap={{ scale: 0.985 }}
            transition={CARD_SPRING}
            className={cn(
              "relative w-full rounded-xl border bg-card p-[18px] text-left transition-colors hover:border-primary/50",
              !available && "opacity-55"
            )}
          >
            <div
              className={cn(
                "relative grid h-[150px] place-items-center rounded-lg",
                available ? "bg-primary-soft text-primary" : "bg-accent text-muted-foreground"
              )}
            >
              <FolderOpen className="size-14 transition-transform duration-200 group-hover:scale-105" strokeWidth={1.4} />
              {watched > 0 && (
                <span className="absolute right-3 top-3 rounded-md bg-background/80 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                  {watched} watched
                </span>
              )}
              {!available && (
                <AlertTriangle className="absolute bottom-3 left-3 size-4 text-amber-500" />
              )}
            </div>
            <div className="mt-4 flex flex-col gap-1.5">
              <MiddleTruncate text={folder.name} className="text-base font-semibold" />
              <span className="truncate text-[13px] text-muted-foreground">
                {relativeDate(folder.lastOpenedAt)}
              </span>
            </div>
            <ChevronRight className="absolute bottom-5 right-5 size-[18px] text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
          </motion.button>

          {canShare && (
            <motion.button
              type="button"
              whileTap={{ scale: 0.95 }}
              transition={CARD_SPRING}
              disabled={togglingWeb || (!available && !onWeb)}
              onClick={() => onToggleWeb(!onWeb)}
              title={onWeb ? "Available on web — click to stop sharing" : "Click to make available on web"}
              aria-pressed={onWeb}
              className={cn(
                "absolute left-7 top-7 z-10 flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium backdrop-blur-sm transition-colors disabled:opacity-50",
                onWeb
                  ? "border-primary/40 bg-background/90 text-primary hover:bg-background"
                  : "border-transparent bg-background/70 text-muted-foreground hover:border-border hover:bg-background/90 hover:text-foreground"
              )}
            >
              {togglingWeb ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <Globe className="size-3" />
              )}
              <span>{onWeb ? "On web" : "Share on web"}</span>
            </motion.button>
          )}
        </motion.div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem disabled={!available} onClick={onOpen}>
          Open
        </ContextMenuItem>
        <ContextMenuItem disabled={!available} onClick={onReveal}>
          Reveal in file manager
        </ContextMenuItem>
        {canShare && (
          <ContextMenuCheckboxItem
            checked={onWeb}
            disabled={togglingWeb || (!available && !onWeb)}
            onCheckedChange={onToggleWeb}
          >
            Available on web
          </ContextMenuCheckboxItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onClick={onRemove}>
          Remove
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function ContinueCard({
  last,
  onResume,
}: {
  last: NonNullable<typeof Playback.last>;
  onResume: () => void;
}) {
  const at = Watched.getProgress(last.path) ?? 0;
  const total = Playback.duration(last.path);
  const pct = total ? Math.min(100, (at / total) * 100) : 0;
  const done = Watched.contains(last.path);

  return (
    <motion.button
      onClick={onResume}
      whileHover={{ y: -2 }}
      whileTap={{ scale: 0.99 }}
      transition={CARD_SPRING}
      className="flex w-full flex-col items-stretch gap-4 rounded-xl border bg-card p-3 text-left transition-colors hover:border-primary/50 sm:flex-row sm:items-center"
    >
      <span className="grid h-[120px] w-full shrink-0 place-items-center rounded-md bg-primary-soft text-primary sm:h-[82px] sm:w-[150px]">
        <Play className="size-6" fill="currentColor" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="text-xs text-muted-foreground">{last.folderName}</span>
        <MiddleTruncate text={last.name} className="text-base font-semibold" />
        <span className="text-xs text-muted-foreground">
          {done
            ? "Watched"
            : total
              ? `${formatTime(at)} of ${formatTime(total)}`
              : "Not finished"}
        </span>
        <span className="mt-1 h-1 overflow-hidden rounded-full bg-accent">
          <motion.span
            className="block h-full rounded-full bg-primary"
            initial={{ width: 0 }}
            animate={{ width: `${done ? 100 : pct}%` }}
            transition={{ duration: 0.45, ease: EASE_OUT }}
          />
        </span>
      </span>
      <Play className="mx-3 hidden size-5 shrink-0 text-primary sm:block" />
    </motion.button>
  );
}
