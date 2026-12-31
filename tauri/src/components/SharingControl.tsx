import { useEffect, useState, useSyncExternalStore } from "react";
import { Check, Copy, Globe, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { installTunnel, tunnelStatus } from "@/lib/platform";
import {
  disableSharing,
  enableSharing,
  isSharing,
  isSharingStarting,
  onNeedsTunnelInstall,
  sharingAccount,
  sharingError,
  subscribeSharing,
} from "@/lib/sharing";

const WEB_ORIGIN = import.meta.env.VITE_WEB_ORIGIN ?? "";

type LocalPhase =
  | { kind: "idle" }
  | { kind: "confirm"; downloadBytes: number }
  | { kind: "installing"; downloadBytes: number }
  | { kind: "error"; message: string };

type Phase =
  | { kind: "off" }
  | { kind: "confirm"; downloadBytes: number }
  | { kind: "installing"; downloadBytes: number }
  | { kind: "starting" }
  | { kind: "on" }
  | { kind: "error"; message: string };

function megabytes(bytes: number) {
  return `${Math.round(bytes / 1_000_000)} MB`;
}

function errorMessage(e: unknown) {
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && "message" in e) return String(e.message);
  return "Something went wrong";
}

function resolvePhase(
  local: LocalPhase,
  sharing: boolean,
  starting: boolean,
  externalError: string | null
): Phase {
  if (local.kind === "confirm" || local.kind === "installing") return local;
  if (starting) return { kind: "starting" };
  if (sharing) return { kind: "on" };
  if (local.kind === "error") return local;
  if (externalError) return { kind: "error", message: externalError };
  return { kind: "off" };
}

export function SharingControl() {
  const account = useSyncExternalStore(subscribeSharing, sharingAccount);
  const sharing = useSyncExternalStore(subscribeSharing, isSharing);
  const starting = useSyncExternalStore(subscribeSharing, isSharingStarting);
  const externalError = useSyncExternalStore(subscribeSharing, sharingError);
  const [localPhase, setLocalPhase] = useState<LocalPhase>({ kind: "idle" });
  const [copied, setCopied] = useState(false);

  const fail = (e: unknown) => setLocalPhase({ kind: "error", message: errorMessage(e) });

  const start = async (owner = account) => {
    if (!owner) return;
    setLocalPhase({ kind: "idle" });
    try {
      await enableSharing(owner);
    } catch (e) {
      fail(e);
    }
  };

  const install = async (downloadBytes: number) => {
    setLocalPhase({ kind: "installing", downloadBytes });
    try {
      await installTunnel();
    } catch (e) {
      fail(e);
      return;
    }
    await start();
  };

  useEffect(() => {
    return onNeedsTunnelInstall((downloadBytes) => {
      if (downloadBytes === 0) {
        void install(0);
        return;
      }
      setLocalPhase({ kind: "confirm", downloadBytes });
    });
  }, [account]);

  if (!account) return null;

  const current = resolvePhase(localPhase, sharing, starting, externalError);
  const pendingDownload = current.kind === "confirm" ? current.downloadBytes : 0;

  const turnOn = async () => {
    try {
      const status = await tunnelStatus();
      if (status.installed) return await start(account);
      // No pinned build for this platform: let the install call report why.
      if (status.downloadBytes === 0) return await install(0);
      setLocalPhase({ kind: "confirm", downloadBytes: status.downloadBytes });
    } catch (e) {
      fail(e);
    }
  };

  const turnOff = async () => {
    setLocalPhase({ kind: "idle" });
    await disableSharing();
  };

  const copyLink = async () => {
    await navigator.clipboard.writeText(WEB_ORIGIN);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <>
      <StatusButton
        phase={current}
        onTurnOn={() => void turnOn()}
        onTurnOff={() => void turnOff()}
      />

      {current.kind === "on" && WEB_ORIGIN && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void copyLink()}
              aria-label="Copy web link"
              className="text-muted-foreground"
            >
              {copied ? <Check className="size-[18px]" /> : <Copy className="size-[18px]" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{copied ? "Copied" : WEB_ORIGIN}</TooltipContent>
        </Tooltip>
      )}

      <Dialog
        open={current.kind === "confirm"}
        onOpenChange={(open) => !open && setLocalPhase({ kind: "idle" })}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Download cloudflared?</DialogTitle>
            <DialogDescription>
              Web access streams your videos through a Cloudflare tunnel, and
              the tunnel program isn’t installed yet. The app will download
              cloudflared ({megabytes(pendingDownload)}) from Cloudflare’s
              GitHub releases and check it against a pinned checksum before
              running it.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setLocalPhase({ kind: "idle" })}>
              Cancel
            </Button>
            <Button onClick={() => void install(pendingDownload)}>
              Download
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function StatusButton({
  phase,
  onTurnOn,
  onTurnOff,
}: {
  phase: Phase;
  onTurnOn: () => void;
  onTurnOff: () => void;
}) {
  switch (phase.kind) {
    case "installing":
      return (
        <Button variant="ghost" size="sm" disabled aria-label="Downloading cloudflared">
          <Loader2 className="animate-spin" />
          <span className="hidden sm:inline">
            Downloading cloudflared ({megabytes(phase.downloadBytes)})…
          </span>
        </Button>
      );
    case "starting":
      return (
        <Button variant="ghost" size="sm" disabled aria-label="Starting web access">
          <Loader2 className="animate-spin" />
          <span className="hidden sm:inline">Starting web access…</span>
        </Button>
      );
    case "on":
      return (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              onClick={onTurnOff}
              aria-label="Turn off web access"
              className="text-primary"
            >
              <Globe />
              <span className="hidden sm:inline">Web access on</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent>Turn off web access</TooltipContent>
        </Tooltip>
      );
    case "error":
      return (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              onClick={onTurnOn}
              aria-label="Web access failed, retry"
              className="text-destructive"
            >
              <Globe />
              <span className="hidden sm:inline">Web access failed · Retry</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent className="max-w-80">{phase.message}</TooltipContent>
        </Tooltip>
      );
    default:
      return (
        <Button
          variant="ghost"
          size="sm"
          onClick={onTurnOn}
          aria-label="Web access"
          className="text-muted-foreground"
        >
          <Globe />
          <span className="hidden sm:inline">Web access</span>
        </Button>
      );
  }
}
