#!/usr/bin/env node
// Clips food-only digital coupons on kingsoopers.com by driving the Playwright MCP server.
//
//   node clip.mjs              sign in (if needed) and clip food coupons
//   node clip.mjs --dry-run    show what would be clipped, clip nothing (no sign-in needed)
//
// Options: --manual-login     skip the credential prompt; sign in yourself in the browser window
//          --delay <ms>       base pause between clips (default 1500)

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const COUPONS_URL = 'https://www.kingsoopers.com/savings/cl/coupons/';
const SIGNIN_URL = 'https://www.kingsoopers.com/signin?redirectUrl=/savings/cl/coupons/';
const APP_DIR = path.dirname(new URL(import.meta.url).pathname);
const PROFILE_DIR = path.join(APP_DIR, '.browser-profile');
const RUNS_DIR = path.join(APP_DIR, 'runs');

// Department names as they appear in the site's "Departments" filter / data-category attribute.
const FOOD_DEPARTMENTS = new Set([
  'Bakery', 'Baking Goods', 'Beverages', 'Breakfast', 'Candy', 'Canned & Packaged',
  'Condiment & Sauces', 'Dairy', 'Deli', 'Frozen', 'International', 'Meat & Seafood',
  'Pasta', 'Produce', 'Snacks', 'Adult Beverage',
]);
// Medicine (Health) and Tobacco are never clipped, and already-clipped ones are unclipped to free up room
// under the site's clip limit. The site mis-tags some foods (e.g. cookies) as Tobacco, so a coupon that also
// carries a food department is left alone.
const MEDICINE_DEPARTMENTS = new Set(['Health', 'Tobacco']);
const MEDICINE_WORDS = /\b(medicine|medication|tablets?|caplets?|capsules?|gelcaps?|softgels?|ibuprofen|acetaminophen|naproxen|aspirin|antacid|laxative|allergy|cold (&|and) flu|cough|decongestant|pain relief|sleep aid|cigarettes?|cigars?|nicotine|vape|tobacco)\b/i;
// Any of these on a coupon disqualifies it, even if it also carries a food department.
const BLOCKED_DEPARTMENTS = new Set(['Pet Care']);
// Safety net for mis-tagged coupons: descriptions matching this are never clipped.
// Store-wide offers (points multipliers, order discounts) are always clipped, whatever their department.
const STOREWIDE_OFFER = /\b\d+\s*x\s+points\b|\bpoints multiplier\b|\boff your (first )?(pickup|delivery|pickup or delivery) order\b/i;
const NON_FOOD_WORDS = /\b(dog|cat|pet|puppy|kitten|litter|treats? for|paper towel|toilet|tissue|napkin|detergent|bleach|cleaner|dish soap|trash bag|foil|plastic wrap|diaper|wipes|shampoo|deodorant|toothpaste|razor|battery|batteries|charcoal|gift card)\b/i;

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const MANUAL_LOGIN = args.includes('--manual-login');
const delayIdx = args.indexOf('--delay');
const BASE_DELAY = delayIdx >= 0 ? Number(args[delayIdx + 1]) : 1500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = () => BASE_DELAY + Math.floor(Math.random() * BASE_DELAY);

// ---------- MCP plumbing ----------

const require = createRequire(import.meta.url);
const mcpCli = path.join(path.dirname(require.resolve('@playwright/mcp/package.json')), 'cli.js');
const client = new Client({ name: 'kingsoopers-clipper', version: '1.0.0' });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  // Real Chrome + persistent profile: keeps you signed in between runs and looks less like a bot.
  args: [mcpCli, '--browser', 'chrome', '--user-data-dir', PROFILE_DIR, '--snapshot-mode', 'none'],
  stderr: 'ignore',
}));

async function call(name, args) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content.map((c) => c.text ?? '').join('\n');
  if (res.isError) {
    // Tool errors are markdown ("### Error\n<message>..."); report the message, not the header.
    const msg = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('###')).slice(0, 3).join(' | ');
    throw new Error(`${name} failed: ${msg || text}`);
  }
  return text;
}

// browser_evaluate returns markdown ("### Result\n<json>\n### Ran Playwright code ..."); pull out the JSON.
async function evaluate(fn) {
  const text = await call('browser_evaluate', { function: fn });
  const m = text.match(/### Result\s*\n([\s\S]*?)(\n### |$)/);
  return m ? JSON.parse(m[1]) : undefined;
}

// ---------- prompts ----------

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => { if (s.includes(question)) rl.output.write(s); };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

// ---------- page helpers ----------

async function waitForCoupons(timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const n = await evaluate(`() => document.querySelectorAll('[data-testid^="CouponCard-"][data-category]').length`);
    if (n > 0) return n;
    await sleep(1000);
  }
  throw new Error('No coupons rendered. The site may be rate-limiting this browser; try again in a few minutes.');
}

async function isSignedIn() {
  return evaluate(`() => {
    const btns = [...document.querySelectorAll('[data-testid^="CouponActionButton-"]')];
    return btns.length > 0 && !btns.some(b => /sign in/i.test(b.innerText));
  }`);
}

// The sign-in form defaults "Keep me signed in" to checked; clear it before submitting.
// Found by its label text since the checkbox's id isn't stable/known.
// Prefer the checkbox's own <label>/aria-label; only fall back to its immediate parent's text,
// and skip hidden inputs (the form has _bcn_* honeypots that must never be touched).
const FIND_KEEP_SIGNED_IN = `
  const re = /keep me signed in/i;
  const boxes = [...document.querySelectorAll('input[type="checkbox"]')];
  const ownText = b => [...(b.labels || [])].map(l => l.innerText).join(' ') || b.getAttribute('aria-label') || '';
  const visible = b => b.getClientRects().length > 0 && !(b.name || '').startsWith('_bcn');
  const box = boxes.find(b => re.test(ownText(b)))
    || boxes.find(b => visible(b) && re.test(b.parentElement?.innerText || ''));
`;

// Click at most once per attempt, then let the page re-render before reading the state,
// so a framework-controlled checkbox isn't toggled twice.
async function uncheckKeepSignedIn() {
  let result;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      result = await evaluate(`() => {${FIND_KEEP_SIGNED_IN}
        if (!box) return 'not-found';
        if (!box.checked) return 'unchecked';
        (${attempt} === 0 ? box : (box.labels?.[0] || box)).click();
        return 'clicked';
      }`);
      if (result !== 'clicked') break;
      await sleep(500);
      result = await evaluate(`() => {${FIND_KEEP_SIGNED_IN}
        return !box ? 'not-found' : box.checked ? 'still-checked' : 'unchecked';
      }`);
      if (result !== 'still-checked') break;
    }
  } catch (err) {
    result = `error: ${err.message}`;
  }
  if (result !== 'unchecked') {
    console.warn(`Warning: couldn't uncheck "Keep me signed in" (${result}); submitting anyway.`);
  }
}

async function signIn() {
  let email = process.env.KS_EMAIL || '';
  let password = process.env.KS_PASSWORD || '';
  if (!MANUAL_LOGIN && (!email || !password)) {
    email ||= await ask('King Soopers email (blank = sign in manually in the browser): ');
    if (email) password ||= await ask('Password: ', { hidden: true });
  }

  await call('browser_navigate', { url: SIGNIN_URL });
  if (email && password) {
    await call('browser_wait_for', { time: 3 });
    // Only fill the real fields; the form also contains hidden honeypot inputs (_bcn_*).
    await call('browser_type', { element: 'email field', target: '#signInName', text: email, slowly: true });
    await call('browser_type', { element: 'password field', target: '#password', text: password, slowly: true });
    await uncheckKeepSignedIn();
    await call('browser_click', { element: 'Sign In button', target: '#continue' });
    console.log('Submitted credentials. Complete any verification code / captcha in the browser window if asked...');
  } else {
    console.log('Sign in using the browser window. Waiting up to 5 minutes...');
  }

  const deadline = Date.now() + 5 * 60 * 1000;
  while (Date.now() < deadline) {
    await sleep(2000);
    const href = await evaluate('() => location.href').catch(() => '');
    if (href.startsWith('https://www.kingsoopers.com/') && !href.includes('/signin')) break;
  }
  await call('browser_navigate', { url: COUPONS_URL });
  await waitForCoupons();
  if (!(await isSignedIn())) throw new Error('Still not signed in after login attempt.');
}

// The coupon grid uses infinite scroll (24 per page); scroll until the card count stops growing.
async function loadAllCoupons() {
  let last = -1;
  let stable = 0;
  while (stable < 3) {
    const n = await evaluate(`() => {
      window.scrollTo(0, document.body.scrollHeight);
      return document.querySelectorAll('[data-testid^="CouponCard-"][data-category]').length;
    }`);
    if (n === last) stable++; else { stable = 0; last = n; process.stdout.write(`\rLoaded ${n} coupons...`); }
    await sleep(1500);
  }
  process.stdout.write('\n');
}

async function readCoupons() {
  return evaluate(`() => [...document.querySelectorAll('[data-testid^="CouponCard-"][data-category]')].map(card => {
    const id = card.dataset.testid.replace('CouponCard-', '');
    const q = (tid) => card.querySelector('[data-testid="' + tid + '-' + id + '"]');
    return {
      id,
      description: (q('CouponDesc')?.innerText || '').trim(),
      brand: card.dataset.brand || '',
      departments: (card.dataset.category || '').split(',').map(s => s.trim()).filter(Boolean),
      button: (q('CouponActionButton')?.innerText || '').trim(),
    };
  })`);
}

function classify(c) {
  if (/unclip/i.test(c.button)) return { clip: false, reason: 'already clipped' };
  // A signed-out dry run shows "Sign In To Clip"; treat that as clippable so the preview is useful.
  const clippable = DRY_RUN ? /^(sign in to )?clip$/i : /^clip$/i;
  if (!clippable.test(c.button)) return { clip: false, reason: `button says "${c.button}"` };
  if (STOREWIDE_OFFER.test(c.description)) return { clip: true };
  const blocked = c.departments.find((d) => BLOCKED_DEPARTMENTS.has(d));
  if (blocked) return { clip: false, reason: `department: ${blocked}` };
  // "Natural & Organic" alone is usually food (e.g. organic applesauce); with Health/Beauty/etc. it isn't.
  const organicOnly = c.departments.length > 0 && c.departments.every((d) => d === 'Natural & Organic');
  if (!organicOnly && !c.departments.some((d) => FOOD_DEPARTMENTS.has(d))) {
    return { clip: false, reason: `non-food: ${c.departments.join(', ') || 'none'}` };
  }
  const word = c.description.match(NON_FOOD_WORDS) || c.description.match(MEDICINE_WORDS);
  if (word) return { clip: false, reason: `keyword: "${word[0]}"` };
  return { clip: true };
}

// An already-clipped coupon is unclipped when it is medicine/tobacco: tagged Health or Tobacco with no food
// department, or its description matches MEDICINE_WORDS.
function shouldUnclip(c) {
  if (!/unclip/i.test(c.button)) return false;
  if (STOREWIDE_OFFER.test(c.description)) return false;
  const hasFood = c.departments.some((d) => FOOD_DEPARTMENTS.has(d));
  const dept = c.departments.find((d) => MEDICINE_DEPARTMENTS.has(d));
  if (dept && !hasFood) return `department: ${dept}`;
  const word = c.description.match(MEDICINE_WORDS);
  if (word) return `keyword: "${word[0]}"`;
  return false;
}

// Clicks the coupon's action button and waits for it to flip: Clip -> Unclip, or Unclip -> Clip.
async function toggleOne(id, { unclip = false } = {}) {
  const target = `[data-testid="CouponActionButton-${id}"]`;
  const done = unclip ? /^clip$/i : /unclip/i;
  await call('browser_click', { element: `${unclip ? 'Unclip' : 'Clip'} button for coupon ${id}`, target });
  for (let i = 0; i < 8; i++) {
    await sleep(500);
    const state = await evaluate(`() => {
      const card = document.querySelector('[data-testid="CouponCard-${id}"]');
      const btn = document.querySelector('${target}');
      const fb = card?.querySelector('[data-testid^="ButtonFeedback"]')?.innerText.trim() || '';
      return { button: btn ? btn.innerText.trim() : '', feedback: fb };
    }`);
    if (done.test(state.button)) return { ok: true };
    if (state.feedback) return { ok: false, error: state.feedback };
  }
  return { ok: false, error: `button never changed to ${unclip ? 'Clip' : 'Unclip'}` };
}

// ---------- main ----------

const results = [];
const unclipped = [];
let skipped = [];
let runError = null;
try {
  console.log('Opening King Soopers coupons...');
  await call('browser_navigate', { url: COUPONS_URL });
  await waitForCoupons();

  if (await isSignedIn()) console.log('Already signed in (saved browser session).');
  else if (DRY_RUN) console.log('Not signed in; previewing without signing in.');
  else await signIn();

  await loadAllCoupons();
  const coupons = await readCoupons();
  const plan = coupons.map((c) => ({ ...c, ...classify(c) }));
  const toClip = plan.filter((c) => c.clip);
  skipped = plan.filter((c) => !c.clip);
  const toUnclip = coupons.map((c) => ({ ...c, reason: shouldUnclip(c) })).filter((c) => c.reason);

  console.log(`\n${coupons.length} coupons found, ${toClip.length} food coupons to clip.\n`);
  for (const c of skipped) console.log(`  skip  ${c.description}  (${c.reason})`);
  console.log('');

  // Unclip first so the freed slots count toward this run's clips.
  if (toUnclip.length) console.log(`${toUnclip.length} clipped medicine/tobacco coupons to unclip.`);
  for (const c of toUnclip) {
    if (DRY_RUN) { console.log(`  would unclip  ${c.description}  (${c.reason})`); unclipped.push(c); continue; }
    let outcome;
    try { outcome = await toggleOne(c.id, { unclip: true }); } catch (e) { outcome = { ok: false, error: e.message }; }
    console.log(`  ${outcome.ok ? 'unclipped' : 'UNCLIP FAILED'}  ${c.description}  (${c.reason})${outcome.ok ? '' : `  -> ${outcome.error}`}`);
    unclipped.push({ ...c, ...outcome });
    await sleep(jitter());
  }
  if (toUnclip.length) console.log('');

  if (DRY_RUN) {
    for (const c of toClip) console.log(`  would clip  ${c.description}  [${c.departments.join(', ')}]`);
    results.push(...toClip);
  } else {
    let n = 0;
    for (const c of toClip) {
      n++;
      let outcome;
      try { outcome = await toggleOne(c.id); } catch (e) { outcome = { ok: false, error: e.message }; }
      console.log(`  [${n}/${toClip.length}] ${outcome.ok ? 'clipped' : 'FAILED '}  ${c.description}${outcome.ok ? '' : `  -> ${outcome.error}`}`);
      results.push({ ...c, ...outcome });
      if (!outcome.ok && /limit|maximum/i.test(outcome.error)) { console.log('Clip limit reached; stopping.'); break; }
      await sleep(jitter());
    }
    const ok = results.filter((r) => r.ok).length;
    console.log(`\nDone: ${ok} clipped, ${results.length - ok} failed.`);
  }
} catch (e) {
  runError = e.stack || e.message;
  console.error(`\nError: ${e.message}`);
  process.exitCode = 1;
} finally {
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  const logFile = path.join(RUNS_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}${DRY_RUN ? '-dry' : ''}.json`);
  const log = {
    dryRun: DRY_RUN,
    error: runError,
    summary: {
      clipped: results.filter((r) => r.ok).length,
      failed: results.filter((r) => r.ok === false).length,
      skipped: skipped.length,
      unclipped: unclipped.filter((r) => DRY_RUN || r.ok).length,
    },
    results,
    unclipped,
    skipped,
  };
  fs.writeFileSync(logFile, JSON.stringify(log, null, 2));
  console.log(`Run log: ${logFile}`);
  await call('browser_close', {}).catch(() => {});
  await client.close();
}
