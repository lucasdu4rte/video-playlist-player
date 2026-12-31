import { AnimatePresence, motion } from "motion/react";

export function DropOverlay({ visible }: { visible: boolean }) {
  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          initial={{ opacity: 0, scale: 0.99 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.99 }}
          transition={{ duration: 0.15 }}
          className="pointer-events-none fixed inset-2 z-40 rounded-xl border-2 border-dashed border-primary"
        />
      )}
    </AnimatePresence>
  );
}
