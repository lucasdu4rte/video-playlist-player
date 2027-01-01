export const EASE_OUT = [0.22, 1, 0.36, 1] as const;

export const CARD_SPRING = {
  type: "spring" as const,
  stiffness: 420,
  damping: 30,
};

export const ACTIVE_PILL_SPRING = {
  type: "spring" as const,
  stiffness: 460,
  damping: 36,
};

export const STEP_TRANSITION = {
  duration: 0.18,
  ease: EASE_OUT,
};

export const COLLAPSE_TRANSITION = {
  duration: 0.18,
  ease: EASE_OUT,
};

export function staggerDelay(index: number) {
  return Math.min(index * 45, 225);
}
