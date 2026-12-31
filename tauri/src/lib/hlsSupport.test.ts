import { describe, expect, it } from "vitest";
import { isValidEndedDuration, shouldPreferNativeHLS } from "./hlsSupport";

describe("shouldPreferNativeHLS", () => {
  it("prefers native HLS in Tauri desktop", () => {
    expect(
      shouldPreferNativeHLS(
        "tauri",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15"
      )
    ).toBe(true);
  });

  it("uses hls.js on Android Chrome instead of broken native HLS", () => {
    expect(
      shouldPreferNativeHLS(
        "web",
        "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36"
      )
    ).toBe(false);
  });

  it("prefers native HLS on iOS Safari and iOS WebKit browsers", () => {
    expect(
      shouldPreferNativeHLS(
        "web",
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1"
      )
    ).toBe(true);
    expect(
      shouldPreferNativeHLS(
        "web",
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/133.0.0.0 Mobile/15E148 Safari/604.1"
      )
    ).toBe(true);
  });

  it("prefers native HLS on macOS Safari but uses hls.js on desktop Chrome and Firefox", () => {
    expect(
      shouldPreferNativeHLS(
        "web",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15"
      )
    ).toBe(true);
    expect(
      shouldPreferNativeHLS(
        "web",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36"
      )
    ).toBe(false);
    expect(
      shouldPreferNativeHLS(
        "web",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:135.0) Gecko/20100101 Firefox/135.0"
      )
    ).toBe(false);
  });
});

describe("isValidEndedDuration", () => {
  it("rejects zero, negative, and non-finite durations", () => {
    expect(isValidEndedDuration(0)).toBe(false);
    expect(isValidEndedDuration(-1)).toBe(false);
    expect(isValidEndedDuration(Number.NaN)).toBe(false);
    expect(isValidEndedDuration(Number.POSITIVE_INFINITY)).toBe(false);
  });

  it("accepts positive finite durations", () => {
    expect(isValidEndedDuration(10)).toBe(true);
    expect(isValidEndedDuration(3689.5)).toBe(true);
  });
});
