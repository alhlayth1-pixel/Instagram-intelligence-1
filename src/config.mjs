// Central configuration (environment only; no secrets in code).
const env = process.env;
const int = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const port = int(env.PORT, 10000);

export const cfg = {
  version: '1.0.0',
  port,
  databaseUrl: env.DATABASE_URL || '',
  appSecret: env.APP_SECRET || '',
  ownerPassphrase: env.OWNER_PASSPHRASE || '',
  staticToken: env.MCP_STATIC_TOKEN || '',
  publicUrl: (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
  allowedOrigins: ['https://claude.ai', 'https://claude.com', ...(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean)],
  ig: {
    username: env.IG_USERNAME || '',
    password: env.IG_PASSWORD || '',
    timezone: env.IG_TIMEZONE || 'Asia/Dubai',
    locale: env.IG_LOCALE || 'en-US',
  },
  limits: {
    defaultProfiles: int(env.DEFAULT_PROFILES_PER_RUN, 12),
    maxProfilesPerRun: int(env.MAX_PROFILES_PER_RUN, 40),
    postsToScan: int(env.POSTS_TO_SCAN, 12),
    dailyProfileBudget: int(env.DAILY_PROFILE_BUDGET, 150),
    minDelayMs: int(env.MIN_DELAY_MS, 3500),
    maxDelayMs: int(env.MAX_DELAY_MS, 9000),
    batchEvery: 8,
    batchPauseMs: [25000, 50000],
    maxQueryCombos: 12,
  },
  // "local": the browser runs inside this process (Render). "remote": the browser lives in the laptop worker.
  browserMode: env.BROWSER_MODE === 'remote' ? 'remote' : 'local',
  headed: env.HEADED === '1', // visible Chrome window (laptop)
  browserChannel: env.BROWSER_CHANNEL || '', // e.g. "chrome" to use the installed Google Chrome
  workerName: env.WORKER_NAME || 'laptop',
  exportTtlHours: 24,
  browserIdleMs: int(env.BROWSER_IDLE_MS, 8 * 60 * 1000),
};

export function configProblems() {
  const p = [];
  if (!cfg.databaseUrl) p.push('DATABASE_URL is not set');
  if (cfg.appSecret.length < 32) p.push('APP_SECRET must be at least 32 characters');
  if (cfg.ownerPassphrase.length < 12) p.push('OWNER_PASSPHRASE must be at least 12 characters');
  return p;
}

/** The laptop worker only needs the database and the shared secret (it never serves HTTP). */
export function workerProblems() {
  const p = [];
  if (!cfg.databaseUrl) p.push('DATABASE_URL is not set');
  if (cfg.appSecret.length < 32) p.push('APP_SECRET must be at least 32 characters (same value as on the server)');
  return p;
}
