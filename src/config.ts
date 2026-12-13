export interface Config {
  trUsername: string;
  trPassword: string;
  host: string;
  port: number;
  authToken?: string;
  timezone?: string;
  logLevel: string;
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

  return {
    trUsername: env.TRAINERROAD_USERNAME as string,
    trPassword: env.TRAINERROAD_PASSWORD as string,
    host: env.HOST ?? "0.0.0.0",
    port,
    authToken: env.MCP_AUTH_TOKEN || undefined,
    timezone: env.TR_TIMEZONE || undefined,
    logLevel: (env.LOG_LEVEL ?? "info").toLowerCase(),
  };
}
