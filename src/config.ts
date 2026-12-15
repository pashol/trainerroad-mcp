export interface Config {
  trUsername: string;
  trPassword: string;
  host: string;
  port: number;
  authToken?: string;
  timezone?: string;
  logLevel: string;
  cacheDir?: string;
  cacheMaxBytes?: number;
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const missing: string[] = [];
  if (!env.TRAINERROAD_USERNAME) missing.push("TRAINERROAD_USERNAME");
  if (!env.TRAINERROAD_PASSWORD) missing.push("TRAINERROAD_PASSWORD");
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }

  const portRaw = env.PORT ?? "3000";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT "${portRaw}": expected an integer 1-65535`);
  }

  const host = env.HOST ?? "127.0.0.1";
  const authToken = env.MCP_AUTH_TOKEN || undefined;
  const isLoopback = host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.");
  if (!isLoopback && !authToken) {
    throw new Error(
      `Refusing to bind non-loopback HOST "${host}" without MCP_AUTH_TOKEN: set MCP_AUTH_TOKEN or bind 127.0.0.1`,
    );
  }

  const mb = Number(env.TR_CACHE_MAX_MB ?? 1024);
  if (!Number.isSafeInteger(mb) || mb < 1 || !Number.isSafeInteger(mb * 1024 ** 2)) {
    throw new Error("TR_CACHE_MAX_MB must be a positive integer");
  }
  return {
    cacheDir: env.TR_CACHE_DIR?.trim() || (env.SESAMCP_CONFIG?.trim() ? "/data/cache" : undefined),
    cacheMaxBytes: mb * 1024 ** 2,
    trUsername: env.TRAINERROAD_USERNAME as string,
    trPassword: env.TRAINERROAD_PASSWORD as string,
    host,
    port,
    authToken,
    timezone: env.TR_TIMEZONE || undefined,
    logLevel: (env.LOG_LEVEL ?? "info").toLowerCase(),
  };
}
