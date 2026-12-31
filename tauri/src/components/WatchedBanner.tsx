import { motion } from "motion/react";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MiddleTruncate } from "@/components/MiddleTruncate";
import type { FileNode } from "@/lib/platform";

type Props = {
  video: FileNode;
  hasNext: boolean;
  onSkip: () => void;
  onRestart: () => void;
};

export function WatchedBanner({ video, hasNext, onSkip, onRestart }: Props) {
  return (
    <motion.div
      initial={{ opacity: 0, y: -12, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: -10, scale: 0.98 }}
      transition={{ type: "spring", stiffness: 420, damping: 32 }}
      className="absolute inset-x-2 top-2 z-10 flex flex-col gap-3 rounded-xl border bg-popover/90 px-3 py-3 shadow-2xl backdrop-blur sm:inset-x-4 sm:top-3 sm:flex-row sm:items-center sm:gap-3.5 sm:px-4 sm:py-3.5"
    >
      <div className="flex min-w-0 items-center gap-3">
        <CheckCircle2 className="size-6 shrink-0 text-success" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold">Already watched</div>
          <MiddleTruncate
            text={video.name}
            className="text-sm text-muted-foreground"
          />
        </div>
      </div>
      <div className="flex shrink-0 flex-col gap-2 sm:flex-row sm:gap-2.5">
        <Button variant="secondary" onClick={onSkip} disabled={!hasNext}>
          Next video
        </Button>
        <Button autoFocus onClick={onRestart}>
          Watch from start
        </Button>
      </div>
    </motion.div>
  );
}
