import { CircleHelp, Settings2, ChevronLeft, CloudOff } from "lucide-react";
import { isTauri } from "@/lib/platform";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { AccountMenu } from "@/components/AccountMenu";
import { SharingControl } from "@/components/SharingControl";
import type { Account } from "@/lib/auth";
import { cn } from "@/lib/utils";

const HAS_TRAFFIC_LIGHTS = isTauri && navigator.platform.toLowerCase().includes("mac");

type Props = {
  canGoBack: boolean;
  onHome: () => void;
  onShowShortcuts: () => void;
  account: Account | null;
  onSignIn: () => void;
  hostOffline?: boolean;
};

// The macOS window uses an overlay title bar, so the real traffic lights float
// over the top of this strip — hence the taller header and the top padding that
// drops our own controls below them. Elsewhere the OS draws its own bar above us.
export function AppHeader({
  canGoBack,
  onHome,
  onShowShortcuts,
  account,
  onSignIn,
  hostOffline,
}: Props) {
  return (
    <header
      data-tauri-drag-region="deep"
      className={cn(
        "relative flex flex-none items-center gap-3 border-b bg-chrome px-6",
        HAS_TRAFFIC_LIGHTS ? "h-20 pt-7" : "h-[68px] pt-2"
      )}
    >
      {canGoBack && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              onClick={onHome}
              aria-label="Back to home"
              className="-ml-1 shrink-0 text-muted-foreground"
            >
              <ChevronLeft className="size-[18px]" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Back to home</TooltipContent>
        </Tooltip>
      )}

      <div
        className={cn(
          "pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-center gap-2.5",
          HAS_TRAFFIC_LIGHTS ? "top-7" : "top-2"
        )}
      >
        <span className="grid size-6 place-items-center rounded-[7px] bg-primary text-sm font-bold text-primary-foreground">
          V
        </span>
        <span className="font-bold">Video Playlist Player</span>
        <span className="text-xs text-muted-foreground">v{__APP_VERSION__}</span>
      </div>

      {hostOffline && (
        <span className="ml-2 flex items-center gap-1.5 rounded-md border border-amber-500/40 px-2 py-1 text-[11px] font-medium text-amber-600 dark:text-amber-400">
          <CloudOff className="size-3.5" />
          PC offline
        </span>
      )}

      <div className="ml-auto flex items-center gap-1">
        <SharingControl />
        <AccountMenu account={account} onSignIn={onSignIn} />
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              onClick={onShowShortcuts}
              aria-label="Keyboard shortcuts"
              className="text-muted-foreground"
            >
              <CircleHelp className="size-[18px]" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Keyboard shortcuts</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Settings"
              className="text-muted-foreground"
              disabled
            >
              <Settings2 className="size-[18px]" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Settings (not implemented)</TooltipContent>
        </Tooltip>
      </div>
    </header>
  );
}
