import { useState, useSyncExternalStore } from "react";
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
  sharingAccount,
  subscribeSharing,
} from "@/lib/sharing";

const WEB_ORIGIN = import.meta.env.VITE_WEB_ORIGIN ?? "";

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

export function SharingControl() {
  const account = useSyncExternalStore(subscribeSharing, sharingAccount);
  const sharing = useSyncExternalStore(subscribeSharing, isSharing);
  const [phase, setPhase] = useState<Phase>(() =>
    isSharing() ? { kind: "on" } : { kind: "off" }
  );
  const [copied, setCopied] = useState(false);

  if (!account) return null;

  // Sign-out and page reloads stop sharing outside this component.
  const current: Phase = phase.kind === "on" && !sharing ? { kind: "off" } : phase;
  const pendingDownload = current.kind === "confirm" ? current.downloadBytes : 0;

  const fail = (e: unknown) => setPhase({ kind: "error", message: errorMessage(e) });

  const start = async () => {
    setPhase({ kind: "starting" });
    try {
      await enableSharing(account);
      setPhase({ kind: "on" });
    } catch (e) {
      fail(e);
    }
  };

  const install = async (downloadBytes: number) => {
    setPhase({ kind: "installing", downloadBytes });
    try {
      await installTunnel();
    } catch (e) {
      fail(e);
      return;
    }
    await start();
  };

  const turnOn = async () => {
    try {
      const status = await tunnelStatus();
      if (status.installed) return await start();
      // No pinned build for this platform: let the install call report why.
      if (status.downloadBytes === 0) return await install(0);
      setPhase({ kind: "confirm", downloadBytes: status.downloadBytes });
    } catch (e) {
      fail(e);
    }
  };

  const turnOff = async () => {
    await disableSharing();
    setPhase({ kind: "off" });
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
        onOpenChange={(open) => !open && setPhase({ kind: "off" })}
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
            <Button variant="secondary" onClick={() => setPhase({ kind: "off" })}>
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
