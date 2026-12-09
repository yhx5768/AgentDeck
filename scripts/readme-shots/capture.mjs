// Capture the English README screenshots from the isolated demo instance.
//
//   ./run.sh          seed + build + serve + capture + stop
//   node capture.mjs  capture only (server must already be up on :8324)
//
// The real frontend is used as-is; ui-en.js rewrites the chrome to English at
// runtime. Chat content, board cards and the workspace project come from
// seed.py / seed-board.py / make-project.sh, never from real conversations.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', '..', 'docs', 'images', 'readme', 'en');
mkdirSync(OUT, { recursive: true });

const BASE = process.env.DEMO_BASE || 'http://127.0.0.1:8324';
const TOKEN = process.env.DEMO_TOKEN || 'agentdeck-readme-en';
const MAIN = 'demo-main-0000';
const FRONTEND = 'demo-frontend-0001';
const REGRESSION = 'demo-regression-0002';
const RELEASE = 'demo-release-0006';
const WORKSPACE = 'demo-workspace-0007';

// ---------------------------------------------------------------- fake stats
// Shape copied from server.handleStats; values are pinned so the picture does
// not depend on the capture machine's real usage (the demo server would
// otherwise scan ~/.claude and leak the user's numbers).
function fakeStats() {
  const days = [];
  const models = ['deepseek-v4.1-flash', 'glm-5.3', 'MiniMax-M3.1-Flash-Preview', 'deepseek-v4-pro'];
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  for (let i = 119; i >= 0; i--) {
    const d = new Date(today.getTime() - i * 86400000);
    const key = d.toISOString().slice(0, 10);
    const dow = d.getUTCDay();
    const weekend = dow === 0 || dow === 6;
    const base = 1 + Math.round((119 - i) / 22);
    const n = weekend ? Math.max(0, base - 4) : base;
    const sessions = i === 40 || i === 41 ? 0 : n;
    if (sessions === 0) continue;
    days.push({
      date: key,
      session_count: sessions,
      message_count: sessions * 72,
      tool_call_count: sessions * (18 + ((i * 7) % 40)),
    });
  }
  const tokens = days.map((d) => {
    const byModel = {};
    const total = d.session_count * (240000 + ((d.session_count * 31337) % 900000));
    models.forEach((m, i) => {
      const share = [0.46, 0.27, 0.17, 0.1][i];
      const v = Math.round(total * share);
      if (v > 0) byModel[m] = v;
    });
    return { date: d.date, tokens_by_model: byModel };
  });
  return {
    engines: { claude: 512, opencode: 148, mcode: 63, qoder: 41, codex: 88 },
    total_sessions: 852,
    total_messages: 61_482,
    active_days: 97,
    total_days: 120,
    streaks: { current: 23, longest: 47 },
    peak_activity_hour: 22,
    favorite_model: 'deepseek-v4.1-flash',
    daily_activity: days,
    daily_model_tokens: tokens,
  };
}

const browser = await chromium.launch({ channel: 'chrome' });

async function newPage({ theme = 'light', mode = 'agent', aside = 'open', width = 1600, height = 1000, mobile = false, dsf = 1 } = {}) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: dsf,
    isMobile: mobile,
    hasTouch: mobile,
    userAgent: mobile
      ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
      : undefined,
  });
  await ctx.addCookies([{ name: 'ccgw_token', value: TOKEN, url: BASE }]);
  const page = await ctx.newPage();
  await page.addInitScript({ path: join(HERE, 'ui-en.js') });
  await page.route('**/api/stats*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fakeStats()) }),
  );
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.evaluate(
    ([t, m, a]) => {
      localStorage.setItem('cc-webui-theme', t);
      localStorage.setItem('cc-webui:mode', m);
      localStorage.setItem('cc-webui:pa-aside', a);
      localStorage.setItem('cc-webui:ws-panel-tree-collapsed', '0');
    },
    [theme, mode, aside],
  );
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(900);
  return { ctx, page };
}

async function settle(page, ms = 1200) {
  await page.waitForTimeout(ms);
}

async function shot(page, name, clip) {
  // Freeze timers first: the 5s session poll can re-render the sidebar with
  // Chinese labels between the translation sweep and the screenshot. Let any
  // in-flight request finish, then sweep and shoot.
  await page.evaluate(() => {
    const max = setTimeout(() => {}, 0);
    for (let i = 0; i <= max; i++) {
      clearInterval(i);
      clearTimeout(i);
    }
  });
  await page.waitForTimeout(700);
  // Last synchronous translation sweep: a re-render must not race the shot.
  await page.evaluate(() => window.__agentdeckEnSweep && window.__agentdeckEnSweep());
  const path = join(OUT, name + '.png');
  await page.screenshot({ path, clip });
  console.log('  ✓', name + '.png');
}

async function openMain(page) {
  await page.evaluate((id) => openSession(id), MAIN);
  await page.waitForFunction(() => document.querySelectorAll('#messages > *').length > 0, null, { timeout: 20000 });
  await page.evaluate(() => agentShowView('chat'));
  await page.waitForFunction(() => !!document.querySelector('.pa-fold'), null, { timeout: 20000 }).catch(() => {});
  await settle(page, 1200);
}

async function openSession(page, id) {
  await page.evaluate((sid) => openSession(sid), id);
  await page.waitForFunction(() => document.querySelectorAll('#messages > *').length > 0, null, { timeout: 20000 });
  await settle(page, 1200);
}

async function focusCard(page, id) {
  await page.waitForFunction(() => (state.agentBoard?.tasks || []).length > 0, null, { timeout: 20000 });
  await page.evaluate((tid) => agentOpenCard(tid), id);
  await settle(page, 700);
}

async function scrollTo(page, sel, frac = 0.3) {
  await page.evaluate(
    ([s, f]) => {
      const box = document.querySelector('#messages');
      const el = document.querySelector(s);
      if (!box || !el) return;
      const delta = el.getBoundingClientRect().top - box.getBoundingClientRect().top;
      box.scrollTop += delta - box.clientHeight * f;
    },
    [sel, frac],
  );
  await page.waitForTimeout(500);
}

/** Create a live pending prompt. The endpoint blocks until answered/55s, so
 *  fire-and-forget and answer it when the shot is done. */
async function pend(page, sid, kind) {
  await page.evaluate(
    ([s, k]) => {
      const body =
        k === 'ask'
          ? {
              tool: 'AskUserQuestion',
              input: {
                questions: [
                  {
                    header: 'Copy',
                    question: 'Which copy should the risk-control banner use?',
                    multiSelect: false,
                    options: [
                      { label: 'Verify again', description: 'No reason shown — friendlier to the user' },
                      { label: 'Unusual sign-in', description: 'Clearer, but exposes the risk signal' },
                    ],
                  },
                ],
              },
            }
          : {
              tool: 'Bash',
              input: { command: 'npm test -- --runInBand', description: 'Run the smoke suite' },
            };
      fetch(`/api/sessions/${s}/permissions/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).catch(() => {});
    },
    [sid, kind],
  );
  await page.waitForTimeout(2200);
}

async function resolvePending(page, sid) {
  await page.evaluate(async (s) => {
    const r = await fetch(`/api/sessions/${s}/permissions/pending`);
    const d = await r.json();
    for (const p of d.pending || []) {
      await fetch(`/api/sessions/${s}/permissions/${p.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ behavior: 'deny' }),
      }).catch(() => {});
    }
  }, sid);
  await page.waitForTimeout(500);
}

async function hideToasts(page) {
  await page.evaluate(() => {
    const layer = document.querySelector('#toast-layer');
    if (layer) layer.style.display = 'none';
  });
}

console.log('capturing →', OUT);

// ------------------------------------------------- 1. hero: PA overview
{
  const { ctx, page } = await newPage({ theme: 'light', aside: 'open' });
  await openMain(page);
  await focusCard(page, 'DEMO-0001');
  await pend(page, FRONTEND, 'perm');
  await hideToasts(page);
  await scrollTo(page, '#messages .pa-fold', 0.2);
  await settle(page, 600);
  await shot(page, 'readme-pa-overview');
  await resolvePending(page, FRONTEND);
  await ctx.close();
}

// ------------------------------------- 2. main agent greeting (no aside)
{
  const { ctx, page } = await newPage({ theme: 'light', aside: 'closed' });
  await openMain(page);
  await page.evaluate(() => {
    const box = document.querySelector('#messages');
    if (box) box.scrollTop = 0;
  });
  await settle(page, 700);
  await shot(page, 'readme-created-mainagent');
  await ctx.close();
}

// ------------------------------------------------- 3. A2A dispatch/report
{
  const { ctx, page } = await newPage({ theme: 'light', aside: 'open' });
  await openMain(page);
  await focusCard(page, 'DEMO-0001');
  await pend(page, FRONTEND, 'perm');
  await hideToasts(page);
  await settle(page, 500);
  // A2A sends fold into their own group; expand the rows so the card content
  // is legible in the still.
  await page.evaluate(() => {
    document.querySelectorAll('.pa-fold.a2a .pa-rep-h').forEach((b) => {
      if (b.getAttribute('aria-expanded') === 'false') b.click();
    });
    const aside = document.querySelector('#pa-aside');
    if (aside) aside.scrollTop = 0;
  });
  await scrollTo(page, '#messages .pa-fold.a2a', 0.26);
  await settle(page, 600);
  await shot(page, 'readme-pa-a2a');
  await resolvePending(page, FRONTEND);
  await ctx.close();
}

// ------------------------------------------------------------- 4. board
{
  const { ctx, page } = await newPage({ theme: 'light', aside: 'closed' });
  await page.evaluate(() => agentShowView('board'));
  await page.waitForFunction(() => document.querySelectorAll('.board-card').length >= 5, null, { timeout: 20000 });
  await settle(page, 1200);
  await shot(page, 'readme-pa-board');
  await ctx.close();
}

// --------------------------------------------------------- 5. needs you
{
  const { ctx, page } = await newPage({ theme: 'light', aside: 'open' });
  await openMain(page);
  await focusCard(page, 'DEMO-0001');
  await pend(page, FRONTEND, 'perm');
  await pend(page, REGRESSION, 'ask');
  await page.evaluate(() => agentShowView('queue'));
  await page.waitForFunction(
    () => typeof paItems === 'function' && paItems().filter((i) => i.state === 'live').length >= 2,
    null,
    { timeout: 20000 },
  );
  await hideToasts(page);
  await settle(page, 1200);
  await shot(page, 'readme-pa-needs-you');
  await resolvePending(page, FRONTEND);
  await resolvePending(page, REGRESSION);
  await ctx.close();
}

// -------------------------------------------------------------- 6. mobile
{
  const { ctx, page } = await newPage({ theme: 'light', aside: 'closed', width: 414, height: 896, mobile: true, dsf: 2 });
  await openMain(page);
  await page.evaluate(() => {
    const box = document.querySelector('#messages');
    if (box) box.scrollTop = box.scrollHeight;
  });
  await settle(page, 600);
  await shot(page, 'readme-created-mainagent-mobile');
  await ctx.close();
}

// ------------------------------------------- 7. pending ask banner (dark)
{
  const { ctx, page } = await newPage({ theme: 'dark', mode: 'chat', aside: 'closed' });
  await openSession(page, RELEASE);
  await page.addStyleTag({ content: '#worker-cards{display:none!important}' });
  await pend(page, RELEASE, 'ask');
  await page.waitForSelector('#toast-layer .toast', { timeout: 20000 });
  await page.waitForSelector('.perm-card', { timeout: 20000 });
  await settle(page, 800);
  await shot(page, 'readme-ask-banner');
  await resolvePending(page, RELEASE);
  await ctx.close();
}

// --------------------------------------------------------- 8. workspace
{
  const { ctx, page } = await newPage({ theme: 'dark', mode: 'chat', aside: 'closed' });
  await openSession(page, WORKSPACE);
  await page.addStyleTag({ content: '#worker-cards{display:none!important}' });
  await page.evaluate(() => wsToggle(true));
  await settle(page, 800);
  await page.evaluate(() => {
    const root = (state.current.cwd || '').replace(/\/+$/, '');
    wsOpenPath(root + '/src/server/workspace.js');
  });
  await page.waitForFunction(() => wsState.file && !wsState.file.loading, null, { timeout: 15000 });
  await settle(page, 900);
  await shot(page, 'readme-workspace');
  await ctx.close();
}

// ------------------------------------------------------------- 9. stats
{
  // The stats card is 880 CSS px wide; a 1.7 device scale factor gives a crisp
  // ~1500 px asset like the Chinese README's stats shot.
  const { ctx, page } = await newPage({ theme: 'dark', mode: 'chat', aside: 'closed', dsf: 1.7 });
  await openSession(page, MAIN);
  await page.click('#btn-stats');
  await page.waitForSelector('#stats-body:not(.hidden)', { timeout: 20000 });
  // The 52-week heatmap starts mid-month, so the first two month labels can
  // overlap. Drop the partial first label; the rest of the axis is unchanged.
  await page.addStyleTag({ content: '.heat-month-label:first-child{display:none}' });
  await settle(page, 900);
  const box = await page.evaluate(() => {
    const r = document.querySelector('#modal-stats .modal-card').getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  await shot(page, 'readme-stats', {
    x: Math.round(box.x - 8),
    y: Math.round(box.y - 8),
    width: Math.round(box.width + 16),
    height: Math.round(box.height + 16),
  });
  await ctx.close();
}

// --------------------------------------------------------- 10. trajectory
{
  const { ctx, page } = await newPage({ theme: 'dark', aside: 'open' });
  await openMain(page);
  await page.evaluate(() => {
    document.querySelectorAll('.chat-tab').forEach((b) => {
      if (b.dataset.tab === 'traj') b.click();
    });
  });
  await page.waitForFunction(() => document.querySelectorAll('.traj-turn').length > 0, null, { timeout: 20000 });
  await settle(page, 1000);
  await shot(page, 'readme-trajectory');
  await ctx.close();
}

await browser.close();
console.log('done →', OUT);
