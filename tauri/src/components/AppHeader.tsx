import { CircleHelp, Settings2, ChevronLeft, CloudOff, ListVideo } from "lucide-react";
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
  onShowSettings?: () => void;
  account: Account | null;
  onSignIn: () => void;
  hostOffline?: boolean;
  title?: string;
  onShowLibrary?: () => void;
};

export function AppHeader({
  canGoBack,
  onHome,
  onShowShortcuts,
  onShowSettings,
  account,
  onSignIn,
  hostOffline,
  title,
  onShowLibrary,
}: Props) {
  return (
    <header
      data-tauri-drag-region="deep"
      className={cn(
        "grid flex-none grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)] items-center gap-1 border-b bg-chrome px-3 sm:gap-2 sm:px-6",
        HAS_TRAFFIC_LIGHTS
          ? "h-20 pt-7"
          : "h-14 pt-[max(0.35rem,env(safe-area-inset-top))] sm:h-[68px] sm:pt-2"
      )}
    >
      <div className="flex min-w-0 items-center gap-1">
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

        {hostOffline && (
          <span
            title="PC offline"
            className="flex min-w-0 items-center gap-1.5 rounded-md border border-amber-500/40 px-1.5 py-1 text-[11px] font-medium text-amber-600 sm:px-2 dark:text-amber-400"
          >
            <CloudOff className="size-3.5 shrink-0" />
            <span className="hidden truncate sm:inline">PC offline</span>
            <span className="sr-only sm:hidden">PC offline</span>
          </span>
        )}
      </div>

      <div className="flex min-w-0 max-w-[min(100%,22rem)] items-center justify-center gap-2 px-1">
        <span className="grid size-6 shrink-0 place-items-center rounded-[7px] bg-primary text-sm font-bold text-primary-foreground">
          V
        </span>
        <span className="truncate font-bold">{title ?? "Video Playlist Player"}</span>
        <span className="hidden shrink-0 text-xs text-muted-foreground md:inline">
          v{__APP_VERSION__}
        </span>
      </div>

      <div className="flex items-center justify-end gap-0.5 sm:gap-1">
        <SharingControl onOpenSettings={onShowSettings} />
        {onShowLibrary && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                onClick={onShowLibrary}
                aria-label="Show library"
                className="text-muted-foreground"
              >
                <ListVideo className="size-[18px]" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Show library</TooltipContent>
          </Tooltip>
        )}
        <AccountMenu account={account} onSignIn={onSignIn} />
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              onClick={onShowShortcuts}
              aria-label="Keyboard shortcuts"
              className="hidden text-muted-foreground sm:inline-flex"
            >
              <CircleHelp className="size-[18px]" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Keyboard shortcuts</TooltipContent>
        </Tooltip>
        {onShowSettings && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                onClick={onShowSettings}
                aria-label="Settings"
                className="text-muted-foreground"
              >
                <Settings2 className="size-[18px]" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Settings</TooltipContent>
          </Tooltip>
        )}
      </div>
    </header>
  );
}
