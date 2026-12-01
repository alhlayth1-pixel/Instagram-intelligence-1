import './setup.mjs';
process.env.II_TIME_SCALE = '0.02';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as bm from '../src/browser/manager.mjs';
import { waitForLogin, loginHint } from '../src/browser/session.mjs';
import { cfg } from '../src/config.mjs';

const NAV = '<nav><a href="/direct/inbox/">Inbox</a><svg aria-label="Home"></svg></nav>';
after(async () => { await bm.close(); });

test('waitForLogin returns true once the human has logged in (page changes), false on timeout', async () => {
  const p = await bm.getPage();
  await p.setContent('<form><input name="password" type="password"></form>');
  setTimeout(() => p.setContent(`<html><body>${NAV}<main>feed</main></body></html>`), 1500);
  assert.equal(await waitForLogin(p, 15000), true);
  await p.setContent('<form><input name="password" type="password"></form>');
  assert.equal(await waitForLogin(p, 1500), false);
});
test('login hints match the mode', () => {
  const was = { headed: cfg.headed, mode: cfg.browserMode };
  cfg.headed = true; assert.match(loginHint(), /Chrome window/);
  cfg.headed = false; cfg.browserMode = 'remote'; assert.match(loginHint(), /laptop/);
  cfg.browserMode = 'local'; assert.match(loginHint(), /\/assist/);
  Object.assign(cfg, { headed: was.headed, browserMode: was.mode });
});
