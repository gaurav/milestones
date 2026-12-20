#!/usr/bin/env node
// Drives a read-only board in a headless browser and says what held: the URL following the
// view, the filters and a reload; the toolbar's menus; the card panel's buttons. For debugging
// the parts of the page that `npm test` cannot reach (signals and the DOM), not a CI gate.
//
//   node tools/board-check.mjs [OWNER/NAME] [--shots DIR] [--port N]
//
// It starts its own board with MILESTONES_PERMISSIONS=read and a scratch XDG_STATE_HOME, and
// refuses to go on unless that board says it is read-only, so nothing here can write to GitHub
// or disturb a saved view. What it changes goes to a plan file in the scratch directory, which
// is deleted. Write paths are not covered: see the issue on testing them.
//
// Playwright is not a dependency of this repo (its browsers are some 300 MB). Install it
// anywhere and say where:  PLAYWRIGHT_FROM=/path/to/a/project/with/playwright
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const flag = (name) => { const at = args.indexOf(name); return at < 0 ? undefined : args.splice(at, 2)[1]; };
const shots = flag('--shots');
const port = flag('--port') ?? '8791';
const repo = args[0] ?? 'gaurav/milestones';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let chromium;
try {
  const from = process.env.PLAYWRIGHT_FROM;
  ({ chromium } = from ? createRequire(join(resolve(from), 'package.json'))('playwright') : await import('playwright'));
} catch {
  console.error('Playwright not found. Set PLAYWRIGHT_FROM to a directory whose node_modules has it.');
  process.exit(2);
}

const state = mkdtempSync(join(tmpdir(), 'board-check-'));
// A last-known overview from "three hours ago", holding one milestone no repo has: the home
// page must show it at once, and drop it when the real answer arrives.
const KEPT = 'Kept only v0.0';
mkdirSync(join(state, 'milestones'), { recursive: true });
writeFileSync(join(state, 'milestones', 'overview.json'), JSON.stringify({
  fetched_at: new Date(Date.now() - 3 * 3600 * 1000).toISOString(), params: {},
  data: {
    milestones: [{ repo: 'kept/copy', title: KEPT, number: 1, due: null, open: 1, closed: 0, open_prs: 0, closed_prs: 0, percent: 0, flags: [], focus: false, bucket: false, url: 'https://github.com/kept/copy/milestone/1' }],
    quiet_repos: [], stranded: [], untriaged: [], untriaged_fresh: true,
    findings: [{ kind: 'undated', repo: 'kept/copy', title: KEPT, number: 1, detail: '', due: null, bucket: false, url: '', issues: 1, prs: 0, free_buckets: [] }],
    kinds: { stranded: '', rename: '', undated: 'Set a due date', overdue: '', done: '', empty: '' },
    buckets: [], repos: ['kept/copy'], focus: [], today: '2026-01-01',
  },
}));
const board = spawn('uv', ['run', '--project', root, 'milestones', 'board', repo, '--no-open', '--port', port], {
  cwd: state,   // not the checkout: a .env there must not decide the mode
  env: { ...process.env, MILESTONES_PERMISSIONS: 'read', XDG_STATE_HOME: state },
  stdio: ['ignore', 'ignore', 'pipe'],
});
const stop = () => { board.kill('SIGINT'); rmSync(state, { recursive: true, force: true }); };
process.on('exit', stop);

const url = await new Promise((done, fail) => {
  let said = '';
  board.stderr.on('data', (chunk) => {
    said += chunk;
    const found = /^http:\/\/127\.0\.0\.1\S+/m.exec(said);
    if (!found) return;
    if (/read-only: nothing will be written/.test(said)) done(found[0]);
    else fail(new Error('the board did not start read-only; not driving it'));
  });
  board.on('exit', (code) => fail(new Error(`the board exited (${code}):\n${said}`)));
});

let failed = 0;
const check = (what, ok, detail = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail && !ok ? `  — ${JSON.stringify(detail)}` : ''}`);
};
const note = (what, value) => console.log(`     ${what}: ${JSON.stringify(value)}`);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
const shot = async (name, clip) => {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`), ...(clip ? { clip } : {}) });
};
const settle = () => page.waitForTimeout(120);
const search = () => page.evaluate(() => location.search);
const query = async () => Object.fromEntries(new URLSearchParams(await search()));
const heads = () => page.$$eval('.column-title', (els) => els.map((e) => e.textContent.replace(/^\d/, '')));
const menus = () => page.locator('.menu-body').count();
const menu = (label) => page.click(`.menu > button:has-text("${label}")`);
const focusedCard = () => page.$eval('.card.focused .card-facts a, .card.focused .card-title a', (e) => e.textContent).catch(() => null);

try {
  await page.goto(url);
  await page.waitForSelector('.column');
  // The board comes up once its milestones are read, and its cards arrive a page at a time
  // after: the refresh button says how far that has got, then Refresh once every card is in.
  const label = await page.textContent('header .refresh');
  check('the board shows while its cards are still being read', /^Reading/.test(label), label);
  await page.waitForFunction(() => document.querySelector('header .refresh')?.textContent === 'Refresh', null, { timeout: 120000 });
  check('and fills in to every card', (await page.locator('.card').count()) > 0);
  // Refresh answers at once and reads in the background: the button must say so from the
  // click, not fall back to Refresh until the first page of cards arrives.
  await page.click('header .refresh');
  {
    const [off, said] = await page.$eval('header .refresh', (b) => [b.disabled, b.textContent]);
    check('Refresh is off and says so from the click', off && said !== 'Refresh', said);
  }
  await page.waitForFunction(() => {
    const b = document.querySelector('header .refresh');
    return b?.textContent === 'Refresh' && !b.disabled;
  }, null, { timeout: 120000 });
  check('and comes back once the read ends', true);

  // --- The tab's icon counts the board's open pull requests, or its issues if it has none.
  const iconText = (href) => /<text[^>]*>([^<]*)<\/text>/.exec(decodeURIComponent(href ?? ''))?.[1];
  {
    const want = await page.evaluate(async () => {
      const b = await (await fetch(`/api/v1/repos${location.pathname.slice(2)}board`,
        { headers: { 'X-Milestones-Token': location.hash.slice(3) } })).json();
      const prs = b.cards.filter((c) => c.kind === 'pr').length;
      return String(prs || b.cards.length);
    });
    const got = iconText(await page.getAttribute('link[rel="icon"]', 'href'));
    check("the tab's icon counts the board's pull requests, or its issues", got === want, { got, want });
  }

  // --- The URL follows the view, and a reload reads it back.
  check('the token stays in the fragment', (await page.evaluate(() => location.hash)).startsWith('#t='));

  // --- A new board is grouped by priority and effort, and each part of a heading has its colour.
  const groupHeads = await page.$$eval('.group-head', (e) => e.slice(0, 40).map((h) => ({
    bar: /\blevel-\d\b/.test(h.className) && getComputedStyle(h).boxShadow !== 'none',
    parts: [...h.querySelectorAll('span[class^="level-"]')].map((p) => getComputedStyle(p).color),
    muted: getComputedStyle(h.querySelector('small')).color,
  })));
  check('columns open grouped, each heading with a bar and a part per dimension', groupHeads.length > 0 && groupHeads.every((h) => h.bar && h.parts.length === 2), groupHeads[0]);
  check("a heading's parts are coloured, not the grey of its count", groupHeads.every((h) => h.parts.every((c) => c !== h.muted)), groupHeads[0]);
  await page.click('.segmented button:has-text("Priority")');
  await page.selectOption('.toolbar > select.group', 'effort');
  let q = await query();
  check('by and group are written to the query', q.by === 'priority' && q.group === 'effort', q);
  await page.click('.segmented button:has-text("Milestone")');
  const all = await heads();
  await menu('Columns');
  const boxes = page.locator('.menu-body label input');
  if (await boxes.count() > 2) {
    await boxes.nth(1).click();
    q = new URLSearchParams(await search());
    check('an unticked milestone puts the rest in from=', q.getAll('from').length === all.length - 1, q.getAll('from'));
    const left = await heads();
    await page.keyboard.press('Escape');
    await page.reload(); await page.waitForSelector('.column');
    check('a reload shows the same columns', JSON.stringify(await heads()) === JSON.stringify(left), await heads());
    await menu('Columns');
  }
  await page.click('.menu-actions button:has-text("None")');
  check('none ticked is one empty from=', (await search()).endsWith('from='), await search());
  await page.keyboard.press('Escape');
  await page.reload(); await page.waitForSelector('.toolbar');
  check('a reload keeps none ticked', (await page.locator('.column').count()) === 0);
  await menu('Columns'); await page.click('.menu-actions button:has-text("All")'); await page.keyboard.press('Escape');
  check('all ticked drops from=', !(await search()).includes('from='), await search());

  // --- The Milestone dropdown narrows the board to one milestone, whatever the columns are.
  {
    const picker = '.toolbar > select.milestone';
    const options = await page.$$eval(`${picker} option`, (e) => e.map((o) => [o.value, o.textContent]));
    check('the top bar offers every milestone, after all of them', options[0][1] === 'All milestones' && options.length === all.length + 1, options.map((o) => o[1]));
    // The fullest one, so that there are cards to look at.
    const [value, count] = options.slice(1).map(([v, text]) => [v, Number(/\((\d+)\)$/.exec(text)?.[1] ?? 0)]).sort((x, y) => y[1] - x[1])[0];
    await page.selectOption(picker, value); await settle();
    check('picking a milestone leaves its one column, with nothing to hide it by',
      (await page.locator('.column').count()) === 1 && (await page.locator('.column .hide').count()) === 0, await heads());
    check('and it is in the query', (await query()).milestone !== '' && !('from' in await query()), await query());
    check('Columns is off while the one column is the picked milestone\'s', await page.isDisabled('.filterbar .menu > button'));
    await page.click('.segmented button:has-text("Priority")'); await settle();
    check("the priority view holds that milestone's cards and no others", (await page.locator('.card').count()) === count, [await page.locator('.card').count(), count]);

    // Columns is the view's own, down with the filters: here it lists the levels.
    const shown = (title) => heads().then((h) => h.some((t) => t.startsWith(title)));
    check('and on again in a view the milestone does not decide the columns of', await page.isEnabled('.filterbar .menu > button'));
    check('Columns is in the filter bar, not the top bar', (await page.locator('.filterbar .menu').count()) === 1 && (await page.locator('.toolbar .menu > button:has-text("Columns")').count()) === 0);
    await menu('Columns');
    await page.click('.menu-body label:has-text("Low") input'); await shot('milestone-picked');
    await page.keyboard.press('Escape'); await settle();
    check('an unticked level goes, and is in the query', !(await shown('Low')) && (await query()).hide === 'Low', await query());
    check('and Columns is marked as a filter that is on', (await page.locator('.filterbar .column-ticks.narrowed').count()) === 1);
    await page.reload(); await page.waitForSelector('.column');
    check('a reload keeps the milestone and the hidden level', (await page.inputValue(picker)) === value && !(await shown('Low')), [await page.inputValue(picker), await heads()]);
    if (await page.locator('.column:first-child .card').count()) {
      // 4 is Low: a card sent to a column that is hidden brings the column back.
      await page.click('.column:first-child .card >> nth=0'); await settle();
      await page.keyboard.press('4'); await settle();
      check('a card sent to a hidden column shows the column', (await shown('Low')) && (await query()).hide === '', await query());
      await page.keyboard.press('z'); await settle();
    } else {
      note('show a hidden column', 'nothing without a priority on that milestone; skipped');
      await menu('Columns'); await page.click('.menu-actions button:has-text("All")'); await page.keyboard.press('Escape');
    }
    await page.click('.segmented button:has-text("Milestone")');
    await page.selectOption(picker, ''); await settle();
    check('all milestones brings the ticked columns back', JSON.stringify(await heads()) === JSON.stringify(all), await heads());
  }

  // --- A column's hide button is on its title line, not beside the due date it once seemed to clear.
  check("a column's × is on its title line",
    (await page.locator('.column-title .hide').count()) > 0 && (await page.locator('.column-sub .hide').count()) === 0);

  const repoLink = await page.locator('.toolbar .repo .out').getAttribute('href');
  check("the repo's name has a ↗ to it on GitHub", /^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(repoLink ?? ''), repoLink);

  // --- + New milestone, given the title of one that is open but hidden, shows it again
  // without writing anything (so it passes on a read-only board).
  {
    const before = await heads();
    const head = page.locator('.column-title', { has: page.locator('.name') }).first();
    const first = await head.locator('.name').textContent();
    await head.locator('.hide').click(); await settle();
    page.once('dialog', (d) => d.accept(first));
    await page.click('.new-column'); await settle();
    check('+ New milestone with an existing title shows its column again',
      (await heads()).length === before.length && (await heads()).some((h) => h.includes(first)), first);
  }

  // --- The due date's field has a Today button, which a click reaches before the field's blur.
  {
    await page.locator('.column-sub .due').first().click();
    check('the due date field has a Today button', (await page.locator('.due-today').count()) === 1);
    const asked = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().includes('/milestones/'));
    await page.click('.due-today');
    const body = (await asked).postDataJSON();
    check('Today sends today, as the browser counts it',
      body.due === await page.evaluate(() => new Date().toLocaleDateString('en-CA')) && /^\d{4}-\d\d-\d\d$/.test(body.due), body);
    await settle();
    check('and closes the field', (await page.locator('.due-input').count()) === 0);
  }

  // --- A milestone's title renames it on a click; the ↗ beside it is what opens GitHub.
  check('every milestone column has a ↗ to GitHub',
    (await page.locator('.column-title .out').count()) === (await page.locator('.column-title .name').count()));
  const renamable = page.locator('.column-title button.name').first();
  if (await renamable.count()) {
    const name = await renamable.textContent();
    await renamable.click();
    check('a click on a title opens a field holding it',
      (await page.locator('.column-title .title-input').inputValue()) === name, name);
    await page.waitForTimeout(50); await page.keyboard.press('Escape');
    check('Escape closes the field', (await page.locator('.column-title .title-input').count()) === 0);
  } else {
    check('a click on a title opens a field holding it', true, 'skipped: every column is a bucket');
  }

  // --- Filters ride in the URL too.
  await page.fill('#search', 'the'); await page.keyboard.press('Enter');
  await page.selectOption('.filterbar select >> nth=0', 'issue');
  check('a filter that is on is marked', (await page.locator('.filterbar label.filtering').count()) === 1);
  q = await query();
  check('search and filters are in the query', q.q === 'the' && q.kind === 'issue', q);
  const shown = await page.locator('.card').count();
  await page.reload(); await page.waitForSelector('.toolbar');
  check('a reload keeps the search and filters',
    (await page.inputValue('#search')) === 'the' && (await page.locator('.card').count()) === shown);
  await page.click('.filterbar .search-clear');
  check("the search's × empties it and keeps the cursor there",
    (await page.inputValue('#search')) === '' && await page.evaluate(() => document.activeElement?.id === 'search')
    && !('q' in await query()) && (await page.locator('.filterbar .search-clear').count()) === 0);
  await page.keyboard.press('Escape');
  await page.click('.filterbar .clear');
  check('Clear goes once nothing is on', (await page.locator('.filterbar .clear').count()) === 0);
  check('clearing them clears the query', !('q' in await query()) && !('kind' in await query()), await query());

  // --- Menus: one at a time, closed from outside, by Escape, and through the description.
  await page.waitForSelector('.card');
  await page.click('.card >> nth=0');
  await menu('Columns');
  const body = await page.locator('.menu-body').boundingBox();
  check('a menu opens inside the page', body.x >= 0 && body.x + body.width <= 1440, body);
  const before = await focusedCard();
  await page.keyboard.press('j');
  check('board keys stand down behind a menu', before === await focusedCard());
  await page.click('.menu > button:has-text("?")');
  check('opening one menu closes the other', (await menus()) === 1);
  await page.keyboard.press('j'); await settle();
  check('but they work while the list of keys is open', (await page.locator('.card').count()) < 2 || before !== await focusedCard());
  await page.keyboard.press('k');
  await page.keyboard.press(' ');
  await page.keyboard.press('Escape'); await settle();
  check('Escape closes a menu and keeps the selection', (await menus()) === 0 && (await page.locator('.card.selected').count()) === 1);
  await page.keyboard.press('Escape'); await settle();
  check('a second Escape clears the selection', (await page.locator('.card.selected').count()) === 0);
  await menu('Columns'); await page.mouse.click(300, 500); await settle();
  check('a click outside closes a menu', (await menus()) === 0);
  if (await page.locator('.detail-strip').count()) await page.click('.detail-strip .open');
  const frame = await page.locator('iframe.body').boundingBox();
  if (frame) {
    await menu('Columns');
    await page.mouse.click(frame.x + frame.width / 2, frame.y + Math.min(40, frame.height / 2)); await settle();
    check('so does a click in the description', (await menus()) === 0);
  }

  // --- A card: its title holds nothing but the title, and its buttons are the panel's, for that card.
  if (await page.locator('.card-places').count()) {
    check("a card's title holds only its title", (await page.locator('.card-title .chip, .card-title a').count()) === 0);
    const other = page.locator('.card:not(.focused)').filter({ has: page.locator('.card-places .place') }).first();
    const number = (await other.locator('.card-facts a').textContent()).trim();
    await other.locator('.card-places .place').first().click(); await settle();
    check("a card's button focuses that card and opens its dialog",
      (await page.textContent('.card.focused .card-facts a')).trim() === number && (await page.locator('.picker').count()) === 1,
      [number, await page.textContent('.picker-head')]);
    await page.keyboard.press('Escape'); await settle();
  } else {
    note('card buttons', 'not in this build; skipped');
  }

  // --- A pull request's card: its lines changed among the facts, what it closes below them.
  const prCards = await page.locator('.card .tag.kind.pr').count();
  if (prCards && await page.locator('.card-facts .diff').count()) {
    check("every pull request's card shows its lines added and removed", (await page.locator('.card-facts .diff').count()) === prCards);
    check('what a pull request closes is below its facts, not among them',
      !(await page.$$eval('.card-facts', (e) => e.some((x) => /closes/.test(x.textContent)))));
    note('cards saying what they close', await page.locator('.card-ties .closes').count());
  } else {
    note('pull request rows', 'none in view or not in this build; skipped');
  }

  // --- An issue's card: the pull requests that close it, and those that only mention it, apart.
  const issueTies = await page.locator('.card-ties .closed-by, .card-ties .mentioned-in').count();
  if (issueTies) {
    check("an issue's linked pull requests are below its facts, not counted among them",
      !(await page.$$eval('.card-facts', (e) => e.some((x) => /⇄/.test(x.textContent)))));
    check('each linked pull request is a link to it',
      await page.$$eval('.card-ties .closed-by a, .card-ties .mentioned-in a', (e) => e.length > 0 && e.every((a) => /\/pull\/\d+$/.test(a.href))));
    note('cards saying which pull requests close or mention them', issueTies);
    // In the panel, a linked pull request that is on the board (an open one) is focused rather
    // than opened on GitHub; a closed one, which has no card, still opens GitHub.
    if (await page.locator('.detail-strip').count()) { await page.click('.detail-strip .open'); await settle(); }
    // Only where some card is closed by a pull request: a repo may have mentions and no more.
    const closed = page.locator('.card:has(.card-ties .closed-by) .card-title').first();
    if (await closed.count()) { await closed.click(); await settle(); }
    const link = page.locator('.detail dt:text-is("Closed by") + dd a').first();
    if (await closed.count() && await link.count()) {
      const number = (await link.textContent()).trim();
      const popup = page.context().waitForEvent('page', { timeout: 1500 }).catch(() => null);
      await link.click(); await settle();
      const opened = await popup;
      if (opened) { await opened.close(); note('closed-by link in the panel', `${number} is closed, so it opened GitHub`); }
      else check("the panel's closed-by link focuses an open pull request's card", (await page.textContent('.detail h2 a')).trim() === number, number);
    }
  } else {
    note('closed by / mentioned in', 'none in view or not in this build; skipped');
  }

  // --- A pull request's panel: its branch, and the branch and the pull request it targets.
  if (prCards) {
    if (await page.locator('.detail-strip').count()) { await page.click('.detail-strip .open'); await settle(); }
    await page.click('.card:has(.tag.kind.pr) .card-title >> nth=0'); await settle();
    const facts = await page.$$eval('.detail dt', (e) => e.map((x) => x.textContent));
    if (facts.includes('Branch')) {
      check("a pull request's panel names its branch and the branch it targets",
        facts.includes('Targets') && (await page.locator('.detail .copy-field input').count()) === 2, facts);
      const below = await page.$$eval('.detail dt', (e) => {
        const dd = e.find((x) => x.textContent === 'Targets')?.nextElementSibling;
        return dd ? [...dd.querySelectorAll('a')].map((a) => a.href) : [];
      });
      check('the pull request it targets, if any, is a link to it', below.every((h) => /\/pull\/\d+$/.test(h)), below);
      const branch = await page.inputValue('.detail .copy-field input >> nth=0');
      const field = await page.$eval('.detail .copy-field input', (i) => [i.readOnly, i.getBoundingClientRect().width, i.closest('dd').getBoundingClientRect().width]);
      check('the branch is a read-only field nearly as wide as its row', field[0] && field[1] > field[2] * 0.75, field);
      await page.click('.detail .copy-field button.copy >> nth=0'); await settle();
      const copied = await page.evaluate(() => navigator.clipboard.readText()).catch((e) => `unreadable: ${e}`);
      check("the branch's copy button copies it", copied === branch, [branch, copied]);
      check('the copy button is an icon, not text', await page.locator('.detail .copy-field button.copy svg >> nth=0').count() === 1);
      if (below.length) {
        const target = below[0].match(/\/pull\/(\d+)$/)[1];
        await page.click('.detail dd:has(.copy-field) a >> nth=-1'); await settle();
        const head = (await page.textContent('.detail h2 a')).trim();
        check("a click on the target pull request focuses its card", head === `#${target}`, [target, head]);
      } else {
        note('target pull request', 'none for this one; focusing it not checked');
      }
    } else {
      note('pull request branches', 'not in this build; skipped');
    }
  }

  // --- A double-click on a card opens the collapsed panel on it.
  if (await page.locator('.detail .collapse').count()) {
    await page.click('.detail .collapse'); await settle();
    const card = page.locator('.column:first-child .card >> nth=1');
    const number = (await card.locator('.card-facts a').first().textContent()).trim();
    await card.locator('.card-title').dblclick(); await settle();
    const head = (await page.textContent('.detail h2 a').catch(() => '')).trim();
    check('a double-click on a card opens the panel on it', head === number, [number, head]);
    check('and selects no text', (await page.evaluate(() => String(getSelection()))) === '');
  }

  // --- The panel's ↻ reads its card again on its own: a read, so safe on a read-only board.
  if (await page.locator('.detail .reread').count()) {
    const head = (await page.textContent('.detail h2 a')).trim();
    await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.click()));
    await page.click('.detail .reread');
    const toast = await page.waitForSelector('.toast', { timeout: 20000 }).then((t) => t.textContent()).catch(() => null);
    check('the panel\'s ↻ reads its card again, and says so', toast === `Read ${head} from GitHub again.`, toast);
    check('and the card stays focused', (await page.textContent('.detail h2 a')).trim() === head);
  }

  // --- Number keys walk down a column: each moved card hands the focus to the one below it.
  {
    const first = () => page.$$eval('.column:first-child .card .card-facts a, .column:first-child .card .card-title a',
      (e) => e.map((x) => x.textContent.trim()));
    const start = await first();
    if (start.length >= 3) {
      await page.click('.column:first-child .card >> nth=0'); await settle();
      await page.keyboard.press('2'); await settle();
      await page.keyboard.press('2'); await settle();
      check('number keys walk down a column', (await focusedCard())?.trim() === start[2], [start.slice(0, 3), await focusedCard()]);
      await page.keyboard.press('.'); await settle();
      check('. goes back to the last card moved', (await focusedCard())?.trim() === start[1], [start[1], await focusedCard()]);
      await page.keyboard.press('z'); await settle();
      await page.keyboard.press('z'); await settle();
      check('and z puts them back', JSON.stringify((await first()).slice(0, 3)) === JSON.stringify(start.slice(0, 3)), await first());
    } else {
      note('walk down a column', 'first column too short; skipped');
    }
  }

  // --- A drop leaves the dragged card focused, where a key would walk on to the next.
  if ((await page.locator('.column').count()) >= 2 && (await page.locator('.column:first-child .card').count()) >= 2) {
    const card = page.locator('.column:first-child .card').first();
    const number = (await card.locator('.card-facts a').textContent()).trim();
    await card.click(); await settle();
    await card.dragTo(page.locator('.column:nth-child(2)')); await settle();
    check('a dragged card stays focused after the drop', (await focusedCard())?.trim() === number, [number, await focusedCard()]);
    await page.keyboard.press('z'); await settle();
  } else {
    note('drag keeps focus', 'fewer than two columns, or a short first column; skipped');
  }

  // --- The card panel's buttons, where this build has them.
  if (await page.locator('.places .place').count()) {
    const places = () => page.$$eval('.places .place, .detail-strip .place', (e) => e.map((x) => x.textContent));
    const was = await places();
    await page.click('.places .place >> nth=1'); await settle();
    check('the priority button opens the priority dialog', /^Priority for/.test(await page.textContent('.picker-head')));
    await page.keyboard.press('1'); await settle();
    check('choosing sets it, as planned on a read-only board',
      (await places())[1] !== was[1] && (await page.locator('.card.focused .status.would').count()) === 1, await places());
    await shot('panel-open');
    await page.click('.detail .collapse'); await settle();
    check('the collapsed strip carries the same buttons', JSON.stringify(await places()) !== '[]' && (await places())[1] !== was[1]);
    note('strip width', Math.round((await page.locator('.detail-strip').boundingBox()).width));
    await shot('panel-strip');
    await page.click('.detail-strip .place >> nth=0'); await settle();
    check('the strip opens the milestone picker', /^Move #/.test(await page.textContent('.picker-head')));
    await page.keyboard.press('Escape'); await settle();
    check('Escape closes a dialog opened by a click', (await page.locator('.overlay').count()) === 0);
    await page.keyboard.press('z'); await settle();
    check('z undoes the change', JSON.stringify(await places()) === JSON.stringify(was), await places());
    check('and opens the panel on the card it put back', (await page.locator('.detail').count()) === 1);

    // Effort's number keys run down its list: 1 is XL, 3 is M.
    await page.keyboard.press('e'); await settle();
    const rows = await page.$$eval('.picker li', (e) => e.map((x) => x.textContent.replace(/\s+/g, ' ').trim()));
    check('the effort dialog numbers its sizes in order', rows[0] === '1 XL' && rows[2] === '3 M' && rows.at(-1) === '0 Clear', rows);
    await page.keyboard.press('3'); await settle();
    check('3 sets M effort', (await places()).some((p) => /effort M/.test(p)), await places());
    await page.keyboard.press('z'); await settle();
    check('and z takes it off again', JSON.stringify(await places()) === JSON.stringify(was), await places());

    // The Undo button says what it would undo; ⌘Z (Ctrl+Z off a Mac) does what z does.
    const card = await focusedCard();
    await page.keyboard.press('e'); await settle(); await page.keyboard.press('3'); await settle();
    const undoTitle = await page.getAttribute('.toolbar .undo', 'title');
    check('the Undo button names what it would undo', /^Undo: #\d+: .*Effort: M/.test(undoTitle), undoTitle);
    await page.keyboard.press('ControlOrMeta+z'); await settle();
    check('⌘Z undoes it too', JSON.stringify(await places()) === JSON.stringify(was), await places());
    check('and leaves that card focused', (await focusedCard()) === card, await focusedCard());
    check('and the toast says what was undone', /^Undone: /.test(await page.textContent('.toast').catch(() => '')), await page.textContent('.toast').catch(() => null));
  } else {
    note('card panel buttons', 'not in this build; skipped');
  }

  // --- How tall the top bar and the filter row are at each width: reported, since what is right depends on the repo's name.
  for (const width of [1440, 1280, 1000, 760]) {
    await page.setViewportSize({ width, height: 900 });
    note(`top bar height at ${width}px`, Math.round((await page.locator('.toolbar').boundingBox()).height));
    note(`filter row height at ${width}px`, Math.round((await page.locator('.filterbar').boundingBox()).height));
    await shot(`bar-${width}`, { x: 0, y: 0, width, height: 200 });
  }
  // --- The pages that are not a board. From the board, as a person gets there: its link home.
  await page.setViewportSize({ width: 1440, height: 900 });
  const token = await page.evaluate(() => location.hash);
  // The number from the link alone: the facts' text runs the number into the age, so #88 updated
  // 18 days ago reads "#8818".
  const number = await page.$eval('.card .card-facts a', (e) => /#(\d+)/.exec(e.textContent)?.[1]).catch(() => null);
  check("the board's link home carries the token", (await page.getAttribute('.toolbar a.home', 'href')) === `/${token}`);
  await page.click('.toolbar a.home');
  await page.waitForSelector('table.milestones');
  check('home has the icon too', iconText(await page.getAttribute('link[rel="icon"]', 'href')) === '12');
  // The app may have read the overview already, while the board was being driven: then there
  // is no kept copy left to see, and that is said rather than failed.
  if (await page.locator(`a.title:text-is("${KEPT}")`).count()) {
    check('home shows the kept answer first, and says how old it is', /as of 3 h ago/.test(await page.textContent('header.top .age')), await page.textContent('header.top .age'));
    check('a fix waits for a fresh read', await page.$$eval('.fixes button', (e) => e.length > 0 && e.every((b) => b.disabled)));
  } else {
    note('kept answer', 'already replaced by a fresh read; not checked');
  }
  await shot('home-kept');
  await page.waitForFunction((kept) => ![...document.querySelectorAll('a.title')].some((a) => a.textContent === kept), KEPT, { timeout: 90000 });
  await page.waitForFunction(() => !document.querySelector('header.top .refresh')?.disabled, null, { timeout: 90000 });
  check('then the answer read from GitHub replaces it', (await page.locator('table.milestones tbody tr').count()) > 0 && /as of just now/.test(await page.textContent('header.top .age')), await page.textContent('header.top .age'));
  check('and the fixes are offered', await page.$$eval('.fixes button', (e) => e.every((b) => !b.disabled)));
  await page.click('header.top .refresh');
  {
    const [off, said] = await page.$eval('header.top .refresh', (b) => [b.disabled, b.textContent]);
    check("home's Refresh is off and says Refreshing… from the click", off && said === 'Refreshing…', said);
  }
  await page.waitForFunction(() => !document.querySelector('header.top .refresh')?.disabled, null, { timeout: 90000 });
  check('and comes back once the read ends', (await page.textContent('header.top .refresh')) === 'Refresh');
  check('every link to a board carries the token', await page.$$eval('a.repo, table.milestones a.title', (e, t) => e.length > 0 && e.every((a) => a.href.endsWith(t) && /\/r\/[^/]+\/[^/]+\//.test(a.href)), token));
  await page.fill('header.top input[type="search"]', 'zzz-no-such-repo'); await settle();
  check('the filter narrows the milestones', (await page.locator('table.milestones tbody tr').count()) === 0);
  await page.click('header.top .search-clear'); await settle();
  check("the filter's × empties it", (await page.inputValue('header.top input[type="search"]')) === '' && (await page.locator('table.milestones tbody tr').count()) > 0);
  const fixes = page.locator('.fixes button:text-is("Set a date…")').first();
  if (await fixes.count()) {
    await fixes.click(); await page.waitForTimeout(200);
    check('a fix opens its dialog', /^Due date for/.test(await page.textContent('.picker-head')));
    await page.keyboard.press('Escape'); await settle();
    check('and Escape closes it', (await page.locator('.overlay').count()) === 0);
  }
  // A milestone's ✎ renames it in the same dialog a rename finding opens; a bucket has none.
  check('no bucket has a ✎', (await page.locator('tr.bucket button.rename').count()) === 0);
  const pencil = page.locator('table.milestones button.rename:not([disabled])').first();
  if (await pencil.count()) {
    const name = await pencil.locator('xpath=preceding-sibling::a[1]').textContent();
    await pencil.click(); await page.waitForTimeout(200);
    check("a milestone's ✎ opens the rename dialog, holding its title",
      /^Rename /.test(await page.textContent('.picker-head')) && (await page.inputValue('.overlay input')) === name, name);
    await page.keyboard.press('Escape'); await settle();
  } else {
    check("a milestone's ✎ opens the rename dialog, holding its title", true, 'skipped: no milestone here but buckets');
  }
  await shot('home');
  await page.click('header.top nav a:text-is("My pull requests")');
  await page.waitForSelector('table.prs, p.fatal');
  await page.waitForFunction(() => !document.querySelector('header.top .refresh')?.disabled, null, { timeout: 90000 });
  check('the pull requests page lists them, or says there are none', (await page.locator('table.prs tbody tr').count()) > 0 || /No open pull requests/.test(await page.textContent('#app')));
  await shot('prs');
  if (number) {
    await page.goto(`${new URL(url).origin}/r/${repo}/?card=${number}${token}`);
    await page.waitForSelector('.column');
    check('?card=N opens the board at that card', (await page.textContent('.detail h2 a')).trim() === `#${number}` && (await page.locator('.card.focused').count()) === 1, await page.textContent('.detail h2'));
  }
  check('no errors on the page', errors.length === 0, errors);
} finally {
  await browser.close();
}
console.log(failed ? `\n${failed} failed` : '\nall held');
process.exit(failed ? 1 : 0);
