export function shouldPreferNativeHLS(
  appMode: "tauri" | "web",
  userAgent = typeof navigator !== "undefined" ? navigator.userAgent : ""
): boolean {
  if (appMode === "tauri") return true;
  if (/Android/i.test(userAgent)) return false;
  if (/iPhone|iPad|iPod/i.test(userAgent)) return true;
  return /Safari/i.test(userAgent) && !/Chrome|Chromium|Edg|OPR/i.test(userAgent);
}

export function isValidEndedDuration(duration: number): boolean {
  return Number.isFinite(duration) && duration > 0;
}
