import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("names missing TrainerRoad variables without printing values", () => {
    expect(() => loadConfig({})).toThrow(/TRAINERROAD_USERNAME/);
    expect(() => loadConfig({ TRAINERROAD_USERNAME: "u" })).toThrow(/TRAINERROAD_PASSWORD/);
  });

  it("parses a full env with defaults", () => {
    const cfg = loadConfig({ TRAINERROAD_USERNAME: "u", TRAINERROAD_PASSWORD: "p" });
    expect(cfg.port).toBe(3000);
    expect(cfg.host).toBe("0.0.0.0");
    expect(cfg.authToken).toBeUndefined();
  });

  it("parses explicit values", () => {
    const cfg = loadConfig({
      TRAINERROAD_USERNAME: "u",
      TRAINERROAD_PASSWORD: "p",
      PORT: "8080",
      HOST: "127.0.0.1",
      MCP_AUTH_TOKEN: "secret-token",
      TR_TIMEZONE: "Europe/Zurich",
      LOG_LEVEL: "debug",
    });
    expect(cfg).toMatchObject({ port: 8080, host: "127.0.0.1", authToken: "secret-token", timezone: "Europe/Zurich", logLevel: "debug" });
  });

  it("rejects an invalid port", () => {
    expect(() => loadConfig({ TRAINERROAD_USERNAME: "u", TRAINERROAD_PASSWORD: "p", PORT: "nope" })).toThrow(/PORT/);
  });
});
