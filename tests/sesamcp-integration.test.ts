import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createHttpApp } from "../src/server.js";
import type { ToolDeps } from "../src/tools/shared.js";

const nodeMajor = Number(process.versions.node.split(".")[0]);
const describe26 = nodeMajor >= 26 ? describe : describe.skip;

function fakeDeps(): ToolDeps {
  return {
    client: { getMemberInfo: vi.fn(async () => ({ memberId: 1, username: "u", ftp: 1 })) },
    reads: { getCareer: vi.fn(async () => ({ ftp: 1 })) },
    library: {},
    writes: {},
    tokenStore: new Map(),
  } as unknown as ToolDeps;
}

async function freePort(): Promise<number> {
  const { createServer } = await import("node:http");
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const p = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

describe26("sesamcp integrated (single process)", () => {
  it("serves OAuth discovery and gates /mcp in front of the upstream", async () => {
    const upstreamPort = await freePort();
    const sesaPort = await freePort();
    const cfg: any = { trUsername: "u", trPassword: "p", host: "127.0.0.1", port: upstreamPort, logLevel: "info" };
    const upstream = createHttpApp(cfg, fakeDeps());
    await new Promise<void>((r) => upstream.listen(upstreamPort, "127.0.0.1", r));

    const dir = mkdtempSync(join(tmpdir(), "sesa-test-"));
    const yamlPath = join(dir, "sesamcp.yaml");
    writeFileSync(yamlPath, [
      "service_name: TrainerRoad",
      `upstream: http://127.0.0.1:${upstreamPort}/mcp`,
      `health: http://127.0.0.1:${upstreamPort}/healthz`,
      "login:",
      "  oidc:",
      "    issuer: https://login.infomaniak.com",
      "    client_id: dummy-id",
      "    client_secret: dummy-secret",
      "    name: Infomaniak",
      "    scopes: [openid, profile, email]",
      "    user_claim: sub",
      '    allowed_users: ["dummy-sub"]',
      "",
    ].join("\n"));

    const { loadConfig: loadSesamcp, openService, httpServer } = await import("sesamcp/service");
    const env: Record<string, string> = {
      MCP_BASE_URL: `http://localhost:${sesaPort}`,
      MCP_OAUTH_SECRET: "test-secret-for-integration-test",
      MCP_PORT: String(sesaPort),
      SESAMCP_CONFIG: yamlPath,
    };
    const sesaCfg = loadSesamcp(env);
    expect(sesaCfg.service.upstream).toContain(`127.0.0.1:${upstreamPort}`);
    const handler = await openService(sesaCfg, join(dir, "data"), env, () => {});
    const sesa = httpServer(handler, sesaCfg.baseUrl, () => {});
    await new Promise<void>((r) => sesa.listen(sesaPort, "127.0.0.1", r));
    const base = `http://127.0.0.1:${sesaPort}`;
    try {
      const disc = await fetch(`${base}/.well-known/oauth-authorization-server`);
      expect(disc.status).toBe(200);
      const dj = (await disc.json()) as any;
      expect(dj.issuer).toContain(`localhost:${sesaPort}`);
      const gated = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
      });
      expect(gated.status).toBe(401);
    } finally {
      await new Promise<void>((r) => sesa.close(() => r()));
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });
});
