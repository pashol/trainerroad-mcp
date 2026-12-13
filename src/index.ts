#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { createDeps, createHttpApp } from "./server.js";

function main(): void {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  const deps = createDeps(cfg);
  const app = createHttpApp(cfg, deps);
  app.listen(cfg.port, cfg.host, () => {
    console.log(`trainerroad-mcp listening on http://${cfg.host}:${cfg.port}/mcp (auth ${cfg.authToken ? "bearer" : "none/internal"})`);
  });
  const shutdown = (signal: string) => {
    console.log(`received ${signal}, shutting down`);
    app.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main();
