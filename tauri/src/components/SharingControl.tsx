import { useEffect, useState, useSyncExternalStore } from "react";
import { Check, Cloud, CloudAlert, CloudOff, Loader2 } from "lucide-react";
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
import { installTunnel } from "@/lib/platform";
import {
  enableSharing,
  errorMessage,
  onNeedsTunnelInstall,
  requestEnableSharing,
  sharingAccount,
  sharingError,
  sharingNeedsInstall,
  sharingStatus,
  subscribeSharing,
  type SharingStatus,
} from "@/lib/sharing";

const WEB_ORIGIN = import.meta.env.VITE_WEB_ORIGIN ?? "";

type InstallPhase =
  | { kind: "idle" }
  | { kind: "confirm"; downloadBytes: number }
  | { kind: "installing"; downloadBytes: number }
  | { kind: "error"; message: string };

function megabytes(bytes: number) {
  return `${Math.round(bytes / 1_000_000)} MB`;
}

function resolveEffectiveStatus(phase: InstallPhase, status: SharingStatus): SharingStatus {
  if (phase.kind === "installing") return "starting";
  if (phase.kind === "error") return "degraded";
  return status;
}

type Props = {
  onOpenSettings?: () => void;
};

export function SharingControl({ onOpenSettings }: Props) {
  const account = useSyncExternalStore(subscribeSharing, sharingAccount);
  const status = useSyncExternalStore(subscribeSharing, sharingStatus);
  const externalError = useSyncExternalStore(subscribeSharing, sharingError);
  const needsInstall = useSyncExternalStore(subscribeSharing, sharingNeedsInstall);
  const [installPhase, setInstallPhase] = useState<InstallPhase>({ kind: "idle" });
  const [copied, setCopied] = useState(false);

  const install = async (downloadBytes: number) => {
    setInstallPhase({ kind: "installing", downloadBytes });
    try {
      await installTunnel();
    } catch (e) {
      setInstallPhase({ kind: "error", message: errorMessage(e) });
      return;
    }
    setInstallPhase({ kind: "idle" });
    if (account) {
      enableSharing(account).catch(() => {});
    }
  };

  useEffect(() => {
    return onNeedsTunnelInstall((downloadBytes) => {
      if (downloadBytes === 0) {
        void install(0);
        return;
      }
      setInstallPhase({ kind: "confirm", downloadBytes });
    });
  }, [account]);

  if (!account) return null;

  const pendingDownload = installPhase.kind === "confirm" ? installPhase.downloadBytes : 0;
  const effectiveStatus = resolveEffectiveStatus(installPhase, status);
  const detailMessage =
    installPhase.kind === "error" ? installPhase.message : externalError;

  const handleClick = async () => {
    if (effectiveStatus === "online") {
      if (WEB_ORIGIN) {
        await navigator.clipboard.writeText(WEB_ORIGIN);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
        return;
      }
      onOpenSettings?.();
      return;
    }
    if (effectiveStatus === "degraded") {
      setInstallPhase({ kind: "idle" });
      await requestEnableSharing();
      return;
    }
    if (effectiveStatus === "disabled") {
      onOpenSettings?.();
    }
  };

  const tooltip = tooltipFor(
    effectiveStatus,
    copied,
    needsInstall,
    detailMessage,
    installPhase.kind === "installing" ? installPhase.downloadBytes : null
  );

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            disabled={effectiveStatus === "starting"}
            onClick={() => void handleClick()}
            aria-label={tooltip.aria}
            className="relative"
          >
            <StatusIcon status={effectiveStatus} copied={copied} />
          </Button>
        </TooltipTrigger>
        <TooltipContent className="max-w-72">
          <div className="font-medium">{tooltip.title}</div>
          {tooltip.hint && <div className="mt-0.5 text-[11px] opacity-80">{tooltip.hint}</div>}
        </TooltipContent>
      </Tooltip>

      <Dialog
        open={installPhase.kind === "confirm"}
        onOpenChange={(open) => !open && setInstallPhase({ kind: "idle" })}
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
            <Button variant="secondary" onClick={() => setInstallPhase({ kind: "idle" })}>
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

function StatusIcon({ status, copied }: { status: SharingStatus; copied: boolean }) {
  if (copied) {
    return <Check className="size-[18px] text-emerald-500" />;
  }
  switch (status) {
    case "online":
      return (
        <span className="relative inline-flex items-center justify-center">
          <Cloud className="size-[18px] text-emerald-500" />
          <span className="absolute -bottom-0.5 -right-0.5 size-2 rounded-full bg-emerald-500 ring-2 ring-chrome" />
        </span>
      );
    case "starting":
      return (
        <span className="relative inline-flex items-center justify-center text-amber-500">
          <Loader2 className="size-[18px] animate-spin" />
        </span>
      );
    case "degraded":
      return <CloudAlert className="size-[18px] text-amber-500" />;
    default:
      return <CloudOff className="size-[18px] text-muted-foreground" />;
  }
}

function tooltipFor(
  status: SharingStatus,
  copied: boolean,
  needsInstall: boolean,
  error: string | null,
  installingBytes: number | null
): { aria: string; title: string; hint?: string } {
  if (copied) {
    return { aria: "Web link copied", title: "Web link copied", hint: WEB_ORIGIN || undefined };
  }
  if (installingBytes !== null) {
    return {
      aria: "Downloading cloudflared",
      title: `Downloading cloudflared (${megabytes(installingBytes)})…`,
    };
  }
  switch (status) {
    case "online":
      return {
        aria: "Web access online",
        title: "Web access online",
        hint: WEB_ORIGIN ? `Click to copy ${WEB_ORIGIN}` : "Streaming available on the web",
      };
    case "starting":
      return {
        aria: "Connecting web access",
        title: "Connecting web access…",
      };
    case "degraded":
      return {
        aria: "Web access connection issue",
        title: needsInstall ? "Web access needs setup" : "Web access connection issue",
        hint: error ? `${error} · Click to retry` : "Click to retry",
      };
    default:
      return {
        aria: "Web access disabled",
        title: "Web access disabled",
        hint: "Open Settings to turn it back on",
      };
  }
}
