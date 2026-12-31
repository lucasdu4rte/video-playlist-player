import { describe, expect, it } from "vitest";
import vercel from "../../vercel.json";

function directives(): Map<string, string[]> {
  const rule = vercel.headers.find((entry) => entry.source === "/(.*)");
  const csp = rule?.headers.find((header) => header.key === "Content-Security-Policy")?.value ?? "";
  return new Map(
    csp
      .split(";")
      .map((part) => part.trim().split(/\s+/))
      .filter(([name]) => name)
      .map(([name, ...sources]): [string, string[]] => [name, sources])
  );
}

describe("web build content security policy", () => {
  it("runs scripts only from the app's own origin", () => {
    expect(directives().get("script-src")).toEqual(["'self'"]);
    expect(directives().get("default-src")).toEqual(["'self'"]);
  });

  it("reaches Supabase and the tunnel, and nothing else", () => {
    expect(directives().get("connect-src")).toEqual([
      "'self'",
      "https://*.supabase.co",
      "https://*.trycloudflare.com",
    ]);
    expect(directives().get("media-src")).toEqual(["'self'", "blob:", "https://*.trycloudflare.com"]);
  });

  it("lets hls.js start its blob worker", () => {
    expect(directives().get("worker-src")).toEqual(["'self'", "blob:"]);
  });

  it("forbids framing, plugins and base hijacking", () => {
    expect(directives().get("frame-ancestors")).toEqual(["'none'"]);
    expect(directives().get("object-src")).toEqual(["'none'"]);
    expect(directives().get("base-uri")).toEqual(["'self'"]);
    expect(directives().get("form-action")).toEqual(["'self'"]);
  });
});
