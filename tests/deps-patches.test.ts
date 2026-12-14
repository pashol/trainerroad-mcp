import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Regression guard for the ChatGPT connector auth failures (2026-12-14):
// ChatGPT refreshes via private_key_jwt; a ~0.5s clock skew against the
// NAS made assertions fail the nbf check (jose default tolerance 0), and
// its parallel refresh workers raced the single-use refresh token.
// The fixes live in patches/ applied by patch-package at install time —
// if a dependency update drops or defeats a patch, these fail loudly.
const nm = (pkg: string, file: string) => join(process.cwd(), "node_modules", pkg, file);

describe("dependency patches (ChatGPT OAuth refresh)", () => {
  it("sesamcp issues 1-hour access tokens instead of 10-minute ones", () => {
    const src = readFileSync(nm("sesamcp", "dist/mcp/oauth.js"), "utf8");
    const m = src.match(/ACCESS_TOKEN_SECONDS\s*=\s*(\d+)/);
    expect(m?.[1]).toBe("3600");
  });

  it("sesamcp allows a 30s reuse grace window for rotated refresh tokens", () => {
    const src = readFileSync(nm("sesamcp", "dist/service/oauth.js"), "utf8");
    const m = src.match(/refreshTokenReuseInterval:\s*(\d+)/);
    expect(m?.[1]).toBe("30");
  });

  it("better-auth tolerates clock skew when verifying client assertions", () => {
    const dir = nm("@better-auth/oauth-provider", "dist");
    const joined = readdirSync(dir)
      .filter((f) => f.endsWith(".mjs"))
      .map((f) => readFileSync(join(dir, f), "utf8"))
      .join("\n");
    expect(joined).toMatch(/verifyOpts\s*=\s*\{[^}]*clockTolerance:\s*30/s);
  });
});
