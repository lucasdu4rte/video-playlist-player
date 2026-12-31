import { describe, expect, it, vi } from "vitest";
import { isRetryableAuthError, resolveWebGate } from "./webGate";

const ACCOUNT = { userId: "user-1", email: "user@example.com" };

describe("resolveWebGate", () => {
  it("recovers when initial iOS wake requests fail transiently", async () => {
    const loadAccount = vi.fn().mockResolvedValue(ACCOUNT);
    const checkAllowed = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Load failed"))
      .mockRejectedValueOnce(new TypeError("Load failed"))
      .mockResolvedValueOnce(true);
    const waits: number[] = [];

    const result = await resolveWebGate({
      loadAccount,
      checkAllowed,
      retryDelaysMs: [400, 1000, 2000],
      wait: async (ms) => {
        waits.push(ms);
      },
    });

    expect(result).toEqual({ kind: "ready", account: ACCOUNT });
    expect(checkAllowed).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([400, 1000]);
  });

  it("retries when session refresh throws a retryable network error", async () => {
    const loadAccount = vi
      .fn()
      .mockRejectedValueOnce({ name: "AuthRetryableFetchError", status: 0 })
      .mockResolvedValueOnce(ACCOUNT);
    const checkAllowed = vi.fn().mockResolvedValue(true);

    const result = await resolveWebGate({
      loadAccount,
      checkAllowed,
      retryDelaysMs: [10, 20],
      wait: async () => {},
    });

    expect(result).toEqual({ kind: "ready", account: ACCOUNT });
    expect(loadAccount).toHaveBeenCalledTimes(2);
  });

  it("returns signedOut immediately without retrying when there is no session", async () => {
    const loadAccount = vi.fn().mockResolvedValue(null);
    const checkAllowed = vi.fn();
    const wait = vi.fn();

    const result = await resolveWebGate({
      loadAccount,
      checkAllowed,
      wait,
    });

    expect(result).toEqual({ kind: "signedOut" });
    expect(checkAllowed).not.toHaveBeenCalled();
    expect(wait).not.toHaveBeenCalled();
  });

  it("returns notInvited when allowlist denies access", async () => {
    const result = await resolveWebGate({
      loadAccount: async () => ACCOUNT,
      checkAllowed: async () => false,
      wait: async () => {},
    });

    expect(result).toEqual({ kind: "notInvited", account: ACCOUNT });
  });

  it("returns unreachable only after exhausting retries", async () => {
    const checkAllowed = vi.fn().mockRejectedValue(new TypeError("Load failed"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await resolveWebGate({
      loadAccount: async () => ACCOUNT,
      checkAllowed,
      retryDelaysMs: [10, 20],
      wait: async () => {},
    });

    errorSpy.mockRestore();
    expect(result).toEqual({ kind: "unreachable" });
    expect(checkAllowed).toHaveBeenCalledTimes(3);
  });

  it("stops retrying when cancelled", async () => {
    let cancelled = false;
    const checkAllowed = vi.fn().mockImplementation(async () => {
      cancelled = true;
      throw new TypeError("Load failed");
    });
    const wait = vi.fn();

    const result = await resolveWebGate({
      loadAccount: async () => ACCOUNT,
      checkAllowed,
      isCancelled: () => cancelled,
      wait,
    });

    expect(result).toEqual({ kind: "checking" });
    expect(wait).not.toHaveBeenCalled();
  });
});

describe("isRetryableAuthError", () => {
  it("recognizes AuthRetryableFetchError and transient HTTP statuses", () => {
    expect(isRetryableAuthError({ name: "AuthRetryableFetchError", status: 0 })).toBe(true);
    expect(isRetryableAuthError({ name: "AuthApiError", status: 503 })).toBe(true);
    expect(isRetryableAuthError({ name: "AuthApiError", status: 400 })).toBe(false);
    expect(isRetryableAuthError(null)).toBe(false);
  });
});
