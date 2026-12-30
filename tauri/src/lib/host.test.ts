import { describe, expect, it, vi } from "vitest";

vi.mock("./supabase", () => ({
  getSupabase: async () => {
    throw new Error("host tests do not talk to supabase");
  },
}));

import { HOST_OFFLINE_AFTER_MS, isHostOnline } from "./host";

const NOW = Date.parse("2026-09-16T12:00:00Z");
const secondsAgo = (s: number) => new Date(NOW - s * 1000).toISOString();

describe("isHostOnline", () => {
  it("uses the 180 s window from the index", () => {
    expect(HOST_OFFLINE_AFTER_MS).toBe(180_000);
  });

  it("is online for a recent heartbeat", () => {
    expect(isHostOnline(secondsAgo(59), NOW)).toBe(true);
    expect(isHostOnline(secondsAgo(179), NOW)).toBe(true);
  });

  it("is still online exactly at the limit", () => {
    expect(isHostOnline(secondsAgo(180), NOW)).toBe(true);
  });

  it("is offline past the limit", () => {
    expect(isHostOnline(secondsAgo(181), NOW)).toBe(false);
  });

  it("parses Postgres timestamptz with microseconds and an offset", () => {
    expect(isHostOnline("2026-09-16T11:59:30.123456+00:00", NOW)).toBe(true);
    expect(isHostOnline("2026-09-16T11:50:00.123456+00:00", NOW)).toBe(false);
  });

  it("tolerates a device clock that runs behind the database", () => {
    expect(isHostOnline(secondsAgo(-30), NOW)).toBe(true);
  });

  it("is offline for an unparseable timestamp", () => {
    expect(isHostOnline("not a date", NOW)).toBe(false);
    expect(isHostOnline("", NOW)).toBe(false);
  });
});
