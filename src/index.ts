#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { createDeps, createHttpApp } from "./server.js";

const isLoopbackHost = (h: string) => h === "localhost" || h === "::1" || h === "[::1]" || h.startsWith("127.");

async function main(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }

  const integrated = Boolean(process.env.SESAMCP_CONFIG?.trim());
  if (integrated && !isLoopbackHost(cfg.host)) {
    console.error(
      `Integrated SesaMCP mode requires a loopback HOST for the upstream MCP server (got "${cfg.host}"): SesaMCP proxies to it in-process; expose only the SesaMCP port (MCP_PORT).`,
    );
    process.exit(1);
  }

  const deps = createDeps(cfg);
  const app = createHttpApp(cfg, deps);
  await new Promise<void>((r) => app.listen(cfg.port, cfg.host, r));
  console.log(`trainerroad-mcp upstream listening on http://${cfg.host}:${cfg.port}/mcp (auth ${cfg.authToken ? "bearer" : "none/internal"})`);

  let sesaServer: ReturnType<typeof import("node:http").createServer> | undefined;
  if (integrated) {
    try {
      const { loadConfig: loadSesamcpConfig, openService, httpServer } = await import("sesamcp/service");
      const sesaCfg = loadSesamcpConfig(process.env);
      const dataDir = process.env.SESAMCP_DATA?.trim() || "/data/oauth";
      const handler = await openService(sesaCfg, dataDir, process.env, (m: string) => console.log(m));
      sesaServer = httpServer(handler, sesaCfg.baseUrl, (m: string) => console.log(m));
      await new Promise<void>((r, rej) => {
        sesaServer!.on("error", rej);
        sesaServer!.listen(sesaCfg.port, "0.0.0.0", r);
      });
      console.log(`sesamcp (integrated) listening on :${sesaCfg.port} issuer=${sesaCfg.baseUrl}`);
    } catch (e) {
      console.error(`sesamcp integration failed: ${e instanceof Error ? e.message : String(e)}`);
      app.close();
      process.exit(1);
    }
  }

  const shutdown = (signal: string) => {
    console.log(`received ${signal}, shutting down`);
    app.close(() => {
      deps.client.cache?.close();
      if (sesaServer) sesaServer.close(() => process.exit(0));
      else process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
