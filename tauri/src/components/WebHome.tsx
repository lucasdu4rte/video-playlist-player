import { useCallback, useEffect, useRef, useState } from "react";
import { motion } from "motion/react";
import { Effect } from "@animate-ui/react/primitives/effects/effect";
import { FolderOpen, LogOut, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MiddleTruncate } from "@/components/MiddleTruncate";
import { signOut } from "@/lib/auth";
import { webRoot } from "@/lib/libraryPath";
import { Watched } from "@/lib/store";
import { listWebLibraries, type WebLibrary } from "@/lib/webLibrary";
import { cn } from "@/lib/utils";

const REFRESH_INTERVAL_MS = 30_000;
const CARD_SPRING = { type: "spring" as const, stiffness: 420, damping: 30 };

type Listing =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; libraries: WebLibrary[] };

type Props = { onOpen: (library: WebLibrary) => void };

export function WebHome({ onOpen }: Props) {
  const [listing, setListing] = useState<Listing>({ status: "loading" });
  const [refreshing, setRefreshing] = useState(false);
  const reqIdRef = useRef(0);

  const load = useCallback((silent: boolean) => {
    const id = ++reqIdRef.current;
    if (silent) setRefreshing(true);
    else setListing({ status: "loading" });
    listWebLibraries().then(
      (libraries) => {
        if (reqIdRef.current !== id) return;
        setListing({ status: "ready", libraries });
        setRefreshing(false);
      },
      (error: unknown) => {
        if (reqIdRef.current !== id) return;
        console.error("libraries query failed", error);
        if (!silent) setListing({ status: "failed" });
        setRefreshing(false);
      }
    );
  }, []);

  useEffect(() => {
    load(false);
    const onActive = () => {
      if (!document.hidden) load(true);
    };
    window.addEventListener("focus", onActive);
    document.addEventListener("visibilitychange", onActive);
    const timer = window.setInterval(onActive, REFRESH_INTERVAL_MS);
    return () => {
      reqIdRef.current++;
      window.removeEventListener("focus", onActive);
      document.removeEventListener("visibilitychange", onActive);
      window.clearInterval(timer);
    };
  }, [load]);

  return (
    <div className="relative min-h-0 flex-1 overflow-auto">
      <div className="mx-auto max-w-[1180px] px-4 pb-20 pt-10 sm:px-11 sm:pt-14">
        <Effect fade slide={{ direction: "up", offset: 10 }}>
          <section className="flex flex-col gap-6 pb-10 sm:flex-row sm:items-end sm:justify-between sm:gap-8 sm:pb-14">
            <div className="min-w-0">
              <h1 className="text-3xl font-semibold tracking-[-0.04em] sm:text-5xl">
                Shared folders
              </h1>
            </div>
            <div className="flex shrink-0 items-center gap-2 self-start sm:self-auto">
              <Button
                variant="outline"
                size="lg"
                disabled={refreshing || listing.status === "loading"}
                onClick={() => load(listing.status === "ready")}
                aria-label="Refresh libraries"
              >
                <RefreshCw className={cn("size-[18px]", refreshing && "animate-spin")} />
                Refresh
              </Button>
              <Button
                variant="outline"
                size="lg"
                onClick={() => void signOut()}
              >
                <LogOut className="size-[18px]" />
                Sign out
              </Button>
            </div>
          </section>
        </Effect>

        <ListingBody
          listing={listing}
          onOpen={onOpen}
          onRetry={() => load(false)}
        />
      </div>
    </div>
  );
}

function ListingBody({
  listing,
  onOpen,
  onRetry,
}: {
  listing: Listing;
  onOpen: (library: WebLibrary) => void;
  onRetry: () => void;
}) {
  if (listing.status === "loading") {
    return <p className="text-sm text-muted-foreground">Loading folders…</p>;
  }
  if (listing.status === "failed") {
    return (
      <div className="flex flex-col items-start gap-3">
        <p className="text-sm text-muted-foreground">
          Couldn’t load folders.
        </p>
        <Button variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }
  if (listing.libraries.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No shared folders yet.
      </p>
    );
  }
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {listing.libraries.map((library, index) => (
        <Effect
          key={library.id}
          fade
          slide={{ direction: "up", offset: 12 }}
          delay={Math.min(index * 45, 225)}
        >
          <LibraryCard
            library={library}
            onOpen={() => onOpen(library)}
          />
        </Effect>
      ))}
    </div>
  );
}

function LibraryCard({
  library,
  onOpen,
}: {
  library: WebLibrary;
  onOpen: () => void;
}) {
  const watched = Watched.watchedCount(webRoot(library.id));
  return (
    <motion.button
      onClick={onOpen}
      whileHover={{ y: -2 }}
      whileTap={{ scale: 0.985 }}
      transition={CARD_SPRING}
      className="group relative w-full rounded-xl border bg-card p-[18px] text-left transition-colors hover:border-primary/50"
    >
      <div className="relative grid h-[150px] place-items-center rounded-lg bg-primary-soft text-primary">
        <FolderOpen className="size-14 transition-transform duration-200 group-hover:scale-105" strokeWidth={1.4} />
        {watched > 0 && (
          <span className="absolute right-3 top-3 rounded-md bg-background/80 px-2.5 py-1.5 text-[11px] text-muted-foreground">
            {watched} watched
          </span>
        )}
      </div>
      <div className="mt-4">
        <MiddleTruncate text={library.name} className="text-base font-semibold" />
      </div>
    </motion.button>
  );
}
