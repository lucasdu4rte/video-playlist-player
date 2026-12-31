import type { Account } from "@/lib/auth";

export type GateState =
  | { kind: "checking" }
  | { kind: "signedOut" }
  | { kind: "unreachable" }
  | { kind: "notInvited"; account: Account }
  | { kind: "ready"; account: Account };

export const GATE_RETRY_DELAYS_MS = [400, 1000, 2000] as const;

type ResolveDeps = {
  loadAccount: () => Promise<Account | null>;
  checkAllowed: () => Promise<boolean>;
  isCancelled?: () => boolean;
  retryDelaysMs?: readonly number[];
  wait?: (ms: number) => Promise<void>;
};

const defaultWait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function isRetryableAuthError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; status?: unknown };
  if (candidate.name === "AuthRetryableFetchError") return true;
  if (typeof candidate.status === "number") {
    return candidate.status === 0 || candidate.status >= 500;
  }
  return false;
}

export async function resolveWebGate({
  loadAccount,
  checkAllowed,
  isCancelled = () => false,
  retryDelaysMs = GATE_RETRY_DELAYS_MS,
  wait = defaultWait,
}: ResolveDeps): Promise<GateState> {
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    if (isCancelled()) return { kind: "checking" };
    try {
      const account = await loadAccount();
      if (isCancelled()) return { kind: "checking" };
      if (!account) return { kind: "signedOut" };

      const allowed = await checkAllowed();
      if (isCancelled()) return { kind: "checking" };
      if (!allowed) return { kind: "notInvited", account };
      return { kind: "ready", account };
    } catch (error) {
      if (isCancelled()) return { kind: "checking" };
      const delay = retryDelaysMs[attempt];
      if (delay === undefined) {
        console.error("web gate check failed", error);
        return { kind: "unreachable" };
      }
      await wait(delay);
    }
  }
  return { kind: "unreachable" };
}
