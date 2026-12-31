import { useState, useSyncExternalStore } from "react";
import { Check, Cloud, CloudAlert, CloudOff, Copy, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import {
  disableSharing,
  isSharingEnabled,
  requestEnableSharing,
  sharingAccount,
  sharingError,
  sharingStatus,
  subscribeSharing,
  type SharingStatus,
} from "@/lib/sharing";

const WEB_ORIGIN = import.meta.env.VITE_WEB_ORIGIN ?? "";

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSignIn: () => void;
};

export function SettingsDialog({ open, onOpenChange, onSignIn }: Props) {
  const account = useSyncExternalStore(subscribeSharing, sharingAccount);
  const enabled = useSyncExternalStore(subscribeSharing, isSharingEnabled);
  const status = useSyncExternalStore(subscribeSharing, sharingStatus);
  const error = useSyncExternalStore(subscribeSharing, sharingError);
  const [copied, setCopied] = useState(false);

  const toggle = (next: boolean) => {
    if (next) {
      void requestEnableSharing();
      return;
    }
    void disableSharing();
  };

  const copyLink = async () => {
    if (!WEB_ORIGIN) return;
    await navigator.clipboard.writeText(WEB_ORIGIN);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription>
            Manage how this computer shares libraries to the web app.
          </DialogDescription>
        </DialogHeader>

        {!account ? (
          <div className="flex flex-col items-start gap-3 rounded-lg border bg-card p-4">
            <p className="text-sm text-muted-foreground">
              Sign in to keep your shared libraries available on the web while this computer is online.
            </p>
            <Button size="sm" onClick={onSignIn}>
              Sign in
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="flex items-start justify-between gap-4 rounded-lg border bg-card p-4">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold">Web access</span>
                  <StatusPill status={status} />
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  Automatically stays online while you’re signed in. Closing the window keeps the server running in the system tray.
                </p>
                {status === "degraded" && error && (
                  <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">
                    {error}
                  </p>
                )}
              </div>
              <Switch
                checked={enabled}
                disabled={status === "starting"}
                onCheckedChange={toggle}
                aria-label="Enable web access"
              />
            </div>

            {WEB_ORIGIN && (
              <div className="flex items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3">
                <div className="min-w-0">
                  <div className="text-xs font-medium">Web app URL</div>
                  <div className="truncate text-xs text-muted-foreground">{WEB_ORIGIN}</div>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0 text-xs"
                  onClick={() => void copyLink()}
                >
                  {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  {copied ? "Copied" : "Copy"}
                </Button>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function StatusPill({ status }: { status: SharingStatus }) {
  switch (status) {
    case "online":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
          <Cloud className="size-3" />
          Online
        </span>
      );
    case "starting":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
          <Loader2 className="size-3 animate-spin" />
          Connecting
        </span>
      );
    case "degraded":
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
          <CloudAlert className="size-3" />
          Connection issue
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
          <CloudOff className="size-3" />
          Off
        </span>
      );
  }
}
