import fs from 'node:fs';
import path from 'node:path';

/**
 * Loads key=value pairs from a local .env file if present, without overriding
 * environment variables already set by the host process.
 */
function loadDotEnvIfPresent(): void {
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '..', '.env')
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
    break;
  }
}

loadDotEnvIfPresent();

export interface AppConfig {
  port: number;
  nodeEnv: string;
  jwtSecret: string;
  paymentWebhookSecret: string;
  enableEvalHooks: boolean;
  offerTimeoutMs: number;
  riderOfflineMs: number;
  dispatchRadiusMeters: number;
  webhookTimestampToleranceSec: number;
  dbPath: string;
  rateLimitEnabled: boolean;
  rateLimitWindowMs: number;
  rateLimitDefaultMax: number;
  geminiApiKey?: string;
  openaiApiKey?: string;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const evalEnv = process.env.ENABLE_EVAL_HOOKS;
  const enableEvalHooks =
    evalEnv === undefined
      ? true
      : evalEnv.toLowerCase() !== 'false' && evalEnv !== '0';

  const rateLimitEnv = process.env.RATE_LIMIT_ENABLED;
  const rateLimitEnabled =
    rateLimitEnv === undefined
      ? true
      : rateLimitEnv.toLowerCase() !== 'false' && rateLimitEnv !== '0';

  return {
    port: Number(process.env.PORT ?? 4000),
    nodeEnv: process.env.NODE_ENV ?? 'development',
    jwtSecret: process.env.JWT_SECRET ?? 'tomato_dev_jwt_secret_change_in_prod',
    paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
    enableEvalHooks,
    offerTimeoutMs: Number(process.env.OFFER_TIMEOUT_MS ?? 30_000),
    riderOfflineMs: Number(process.env.RIDER_OFFLINE_MS ?? 60_000),
    dispatchRadiusMeters: Number(process.env.DISPATCH_RADIUS_METERS ?? 10_000),
    webhookTimestampToleranceSec: Number(process.env.WEBHOOK_TOLERANCE_SEC ?? 300),
    dbPath: process.env.DB_PATH ?? (process.env.VERCEL ? '/tmp/tomato.sqlite' : './data/tomato.sqlite'),
    rateLimitEnabled,
    rateLimitWindowMs: Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000),
    rateLimitDefaultMax: Number(process.env.RATE_LIMIT_DEFAULT_MAX ?? 600),
    geminiApiKey: process.env.GEMINI_API_KEY,
    openaiApiKey: process.env.OPENAI_API_KEY,
    ...overrides
  };
}
