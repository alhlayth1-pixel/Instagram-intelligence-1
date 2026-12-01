// Shared "get me into a logged-in Instagram session" step used by search runs and live tools.
// With a visible laptop browser it WAITS for the owner to log in by hand (including any verification step).
import { cfg } from '../config.mjs';
import * as bm from './manager.mjs';
import * as ig from './instagram.mjs';
import { info } from '../log.mjs';

const WAIT_MS = Number(process.env.LOGIN_WAIT_MS || 5 * 60 * 1000);
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function loginHint() {
  if (cfg.headed) return 'Log in to Instagram in the Chrome window the laptop worker opened (finish any verification), then try again.';
  if (cfg.browserMode === 'remote') return 'The browser runs on your laptop: log in in the Chrome window the laptop worker opened, then try again.';
  return `Open ${cfg.publicUrl}/assist, enter the owner passphrase, log in / complete the verification in the live browser, press "Save session", then retry.`;
}

/** Poll until the page shows a logged-in Instagram (human logging in), or give up after totalMs. */
export async function waitForLogin(page, totalMs = WAIT_MS) {
  const until = Date.now() + totalMs;
  while (Date.now() < until) {
    const c = await ig.classify(page);
    if (c.state === 'ok') return true;
    await realSleep(3000);
  }
  return false;
}

/** @returns {Promise<{ok:boolean, state?:string}>} and keeps the stored session status truthful. */
export async function ensureLoggedIn(page) {
  const s = await ig.ensureSession(page, cfg.ig);
  if (s.ok) { await bm.saveSession('VALID', 'session verified'); return { ok: true }; }
  if (cfg.headed && (s.state === 'login_required' || s.state === 'challenge')) {
    info('waiting_for_human_login', { state: s.state, seconds: Math.round(WAIT_MS / 1000) });
    if (await waitForLogin(page)) { await bm.saveSession('VALID', 'logged in by hand'); return { ok: true }; }
  }
  await bm.setSessionStatus(s.state === 'challenge' ? 'CHALLENGE' : s.state === 'rate_limited' ? 'BLOCKED' : 'EXPIRED', s.state).catch(() => {});
  return { ok: false, state: s.state };
}
