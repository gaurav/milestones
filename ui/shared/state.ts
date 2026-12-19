// The board's state and everything a view may do to it. Views read the signals and call the
// functions; nothing else talks to the API.
import { computed, effect, signal } from '@preact/signals';
import { setIcon } from './icon.ts';
import { Api, parseLocation, repoFromPath } from './api.ts';
import type { Action, BoardData, Card, CardsPage, Filling, Gap, Kind, Milestone, Move, PlanInfo, Suggestion, Value } from './api.ts';
import {
  DIMENSIONS, NONE, PLAIN_MAPPING, allColumns, columnFor, columnLabel, dimColumns, filtersFrom, group, initialView,
  describe, focusAfter, latestAction, nextFocus, noFilters, unsettled, viewQuery, withValue,
} from './logic.ts';
import type { ColumnId, DimKind, Filters, Hidden, Layout } from './logic.ts';

const asked = parseLocation(location.search, location.hash);
export const token = asked.token;
export const api = new Api(asked.token, repoFromPath(location.pathname));
/** The card the address asked to open at (`?card=N`): a pull request's page, a link from
 *  another page. Asked once; the view's own query replaces it as soon as the view changes. */
const askedCard = Number(new URLSearchParams(location.search).get('card')) || null;

export const loading = signal(true);
/** What the page says while there is no board to show yet: until the milestones are read. */
export const reading = signal('');
/** How far a read of the cards has got, while one is under way; null once it has ended. */
export const filling = signal<Filling | null>(null);
/** A read of the whole repo is under way: set on the click, so Refresh can't be pressed twice,
 *  and cleared by the snapshot that ends the read. */
export const rereading = signal(false);
/** What the last read couldn't get: the board shows what it has, and says so. */
export const gaps = signal<Gap[]>([]);
export const fatal = signal('');
export const toast = signal('');
export const board = signal<BoardData | null>(null);
export const cards = signal<Map<number, Card>>(new Map());
export const milestones = signal<Map<number, Milestone>>(new Map());
export const actions = signal<Map<number, Action>>(new Map());
export const filters = signal<Filters>(filtersFrom(location.search));
/** The milestone columns ticked under Columns, in the milestone view. */
export const shown = signal<ColumnId[]>([]);
/** The columns unticked under Columns in the priority and effort views. Kept as the hidden
 *  ones, unlike `shown`, so that a level nobody has thought about is on show. */
export const hidden = signal<Hidden>({ priority: [], effort: [] });
/** The one milestone the board is narrowed to, in every view: the Milestone dropdown. null is
 *  all of them. Read through `scope`, which ignores a milestone the board hasn't got (yet: a
 *  closed one is a column only once a card on it has been read). */
export const picked = signal<ColumnId | null>(null);
/** What the columns are, and what cards are grouped by within a column. */
export const dimension = signal<DimKind>('milestone');
export const groupBy = signal<DimKind[]>([]);
export const focused = signal<number | null>(null);
/** The card the last change made here was asked of, for `.` to go back to. */
export const lastChanged = signal<number | null>(null);
export const selected = signal<Set<number>>(new Set());
/** Which dialog is open: the milestone picker, or the editor for one kind. */
export const modal = signal<Kind | 'ask' | null>(null);
export const suggestions = signal<Map<number, Suggestion>>(new Map());
export const trayOpen = signal(false);
/** Whether the card panel on the right is open. Collapsed, the columns get its room; the
 *  suggestions tray still opens over it. Saved with the view. */
export const detailOpen = signal(true);
/** Where the plan file is and how many changes it holds. */
export const planInfo = signal<PlanInfo>({ path: null, count: 0 });
/** Whether the read-only notice has been given: once is enough to say it. */
let warned = false;
/** Batches of changes made here, newest last, for undo: what the batch did, in words, and
 *  each card's way back. A signal, so the Undo button can say what it would undo. */
export const undoStack = signal<{ what: string; back: { issue: number; kind: Kind; previous: Value }[] }[]>([]);

export const layout = computed<Layout>(() => ({
  kind: dimension.value,
  order: board.value?.columns ?? [],
  mapping: board.value?.labelValues ?? PLAIN_MAPPING,
  milestones: [...milestones.value.values()],
}));
/** Every milestone column there is: what the Milestone dropdown lists, in any view. */
export const milestoneColumns = computed<ColumnId[]>(() =>
  board.value ? allColumns(board.value.columns, [...milestones.value.values()], [...cards.value.values()]) : []);
export const columns = computed<ColumnId[]>(() =>
  board.value ? dimColumns(dimension.value, layout.value, [...cards.value.values()]) : []);
/** The picked milestone, as the set of milestones whose cards are on the board; null when it
 *  is all of them. */
export const scope = computed<Set<ColumnId> | null>(() =>
  (picked.value !== null && milestoneColumns.value.includes(picked.value) ? new Set([picked.value]) : null));
export const grouped = computed(() =>
  group([...cards.value.values()], filters.value, layout.value, scope.value, groupBy.value.filter((k) => k !== dimension.value)));
/** How many cards each column holds before the filters, for "12 of 40". */
export const totals = computed(() => {
  const all = group([...cards.value.values()], noFilters, layout.value, scope.value);
  return new Map([...all].map(([id, list]) => [id, list.length]));
});
/** Whether a column of the current view is ticked under Columns. */
export function columnShown(id: ColumnId): boolean {
  return dimension.value === 'milestone' ? shown.value.includes(id) : !hidden.value[dimension.value].includes(id);
}
/** The columns drawn: the ticked ones, or in the milestone view the picked milestone's alone. */
export const visibleColumns = computed(() => columns.value.filter((id) =>
  (dimension.value === 'milestone' && scope.value ? scope.value.has(id) : columnShown(id))));
export const pending = computed(() => unsettled(actions.value.values()));
export const readOnly = computed(() => board.value?.permissions === 'read');
export const openSuggestions = computed(() => [...suggestions.value.values()].filter((s) => s.status === 'open'));

export function notify(message: string) { say(message); }

export function columnTitle(id: ColumnId, kind: DimKind = dimension.value): string {
  return columnLabel(id, kind, layout.value.milestones);
}

/** The column a card stands in, in the current view. */
export const currentColumn = (card: Card): ColumnId => columnFor(card, dimension.value, layout.value);

export function setDimension(kind: DimKind) {
  dimension.value = kind;
  refocus();
}

/** Narrow the board to one milestone, or to all of them (null). */
export function pickMilestone(id: ColumnId | null) {
  picked.value = id;
  refocus();
}

/** After the view has changed under the cards: drop the selection, which may now be out of
 *  sight, and keep the focus only if its card is still on show. */
function refocus() {
  selected.value = new Set();
  const here = focused.value === null ? undefined : cards.value.get(focused.value);
  // Keep the focus if its card is still on show; otherwise start at the top of the view.
  if (!here || !(grouped.value.get(currentColumn(here)) ?? []).includes(here)) {
    focused.value = visibleColumns.value.map((id) => grouped.value.get(id)?.[0]).find(Boolean)?.number ?? null;
  }
}

export function cycleDimension() {
  const at = DIMENSIONS.findIndex((d) => d.kind === dimension.value);
  setDimension(DIMENSIONS[(at + 1) % DIMENSIONS.length]!.kind);
}

export function selectAll(numbers: number[]) {
  const next = new Set(selected.value);
  // A second click on a group that is wholly selected lets it go.
  if (numbers.every((n) => next.has(n))) numbers.forEach((n) => next.delete(n));
  else numbers.forEach((n) => next.add(n));
  selected.value = next;
  if (numbers.length && (focused.value === null || !numbers.includes(focused.value))) focused.value = numbers[0]!;
}

function say(message: string) {
  toast.value = message;
  setTimeout(() => { if (toast.value === message) toast.value = ''; }, 6000);
}

function take(data: BoardData, first: boolean) {
  board.value = data;
  filling.value = data.filling ?? null;
  rereading.value = data.reading ?? false;
  gaps.value = data.gaps ?? [];
  cards.value = new Map(data.cards.map((c) => [c.number, c]));
  milestones.value = new Map(data.milestones.map((m) => [m.number, m]));
  actions.value = new Map(data.actions.map((a) => [a.id, a]));
  suggestions.value = new Map(data.suggestions.map((s) => [s.id, s]));
  planInfo.value = data.plan ?? { path: null, count: 0 };
  if (first) {
    const view = initialView(asked, data.view, milestoneColumns.value, data.milestones);
    shown.value = view.shown;
    picked.value = view.picked;
    hidden.value = view.hidden;
    dimension.value = view.by;
    groupBy.value = view.group;
    detailOpen.value = view.detail;
    if (askedCard !== null) {
      if (cards.value.has(askedCard)) { focused.value = askedCard; detailOpen.value = true; }
      else if (data.filling) openAsked(askedCard, data.repo);
      else say(`#${askedCard} is not on the board: it is closed or merged, or not in ${data.repo}.`);
    }
    rememberView();
    document.title = `milestones: ${data.repo}`;   // the tool first, so its tabs sort and search together
  }
  focusTop();
}

/** Focus the top card of the first column if nothing on the board is focused. */
function focusTop() {
  if (focused.value === null || !cards.value.has(focused.value)) {
    const top = visibleColumns.value.map((id) => grouped.value.get(id)?.[0]).find(Boolean);
    focused.value = top?.number ?? null;
  }
}

/** The card the address asked for, while the board is still reading: read it on its own,
 *  rather than wait for its page, and open it. */
async function openAsked(number: number, repo: string) {
  try {
    const data = await api.refresh([number]);
    take(data, false);
    if (cards.value.has(number)) { focused.value = number; detailOpen.value = true; }
    else say(`#${number} is not on the board: it is closed or merged, or not in ${repo}.`);
  } catch (error) {
    say((error as Error).message);
  }
}

/** A page of cards from a read under way: onto the board, without moving the focus. */
function takePage(page: CardsPage) {
  const next = new Map(cards.value);
  for (const card of page.cards) next.set(card.number, card);
  cards.value = next;
  page.suggestions.forEach(applySuggestion);
  filling.value = page.filling;
  focusTop();
}

/** Tell the server how the board is being looked at whenever that changes, so the next run
 *  opens the same way. Storage in the browser would not do: each run is on a new port. */
function rememberView() {
  let last = '';
  effect(() => {
    const view = {
      by: dimension.value, group: groupBy.value, shown: shown.value.filter((id): id is number => typeof id === 'number'),
      picked: picked.value as number | null, hidden: hidden.value, detail: detailOpen.value,
    };
    const now = JSON.stringify(view);
    const first = last === '';
    if (now === last) return;
    last = now;
    if (!first) api.saveView(view).catch(() => {});
  });
  // And say it in the URL, which is what a reload reads first. replaceState, so that ticking a
  // column is not a stop on the way Back; the fragment, where the token is, is kept as it is.
  effect(() => {
    const now = `?${viewQuery({ by: dimension.value, group: groupBy.value, shown: shown.value, picked: picked.value, hidden: hidden.value }, milestoneColumns.value, [...milestones.value.values()], filters.value)}`;
    if (location.search === now) return;
    // Safari refuses more than a hundred of these in thirty seconds, which fast typing in the
    // search box could reach; a URL one keystroke behind is better than an exception.
    try { history.replaceState(null, '', `${location.pathname}${now}${location.hash}`); } catch { /* next change will catch up */ }
  });
}

export async function start() {
  try {
    // The app reads a repo the first time its board is asked for, and answers at once with
    // how far it has got; ask again until there is a board.
    // Only its milestones are waited for, which takes a second or two; the cards arrive as
    // `cards` events after.
    let data = await api.board();
    while (data.loading) {
      if (data.error) throw new Error(data.error);
      reading.value = `Reading ${data.repo} …`;
      await new Promise((done) => setTimeout(done, 300));
      data = await api.board();
    }
    take(data, true);
  } catch (error) {
    fatal.value = `Could not load the board: ${(error as Error).message}. If the token is `
      + 'wrong: the link carries one that is new each time `milestones` starts; open the one it printed.';
    return;
  } finally {
    loading.value = false;
  }
  api.events({
    action: applyAction,
    milestone: (m) => { milestones.value = new Map(milestones.value).set(m.number, m); },
    suggestion: applySuggestion,
    plan: (p) => { planInfo.value = p; },
    cards: takePage,
    reload: () => { api.board().then((data) => take(data, false)).catch(() => {}); },
  });
}

/** The cards being read again on their own, which the panel shows as busy. */
export const refreshing = signal<Set<number>>(new Set());

/** Read some cards again from GitHub, not the whole repo: for a change made elsewhere, or a
 *  pull request that has merged and should leave the board. If the focused card leaves, the
 *  focus goes to the one below it, as when a move takes it out of its column. */
export async function refreshCards(numbers: number[]) {
  if (!numbers.length) return;
  refreshing.value = new Set([...refreshing.value, ...numbers]);
  const here = focused.value === null ? undefined : cards.value.get(focused.value);
  const before = here ? currentColumn(here) : NONE;
  const list = here ? grouped.value.get(before) ?? [] : [];
  try {
    const data = await api.refresh(numbers);
    take(data, false);
    const gone = data.gone ?? [];
    if (here && gone.includes(here.number)) focused.value = nextFocus(list, new Set(gone), here.number) ?? focused.value;
    const named = (ns: number[]) => ns.map((n) => `#${n}`).join(', ');
    say(gone.length
      ? `${named(gone)} ${gone.length === 1 ? 'is' : 'are'} closed or merged, and off the board now.`
      : `Read ${named(numbers)} from GitHub again.`);
  } catch (error) {
    say((error as Error).message);
  } finally {
    const still = new Set(refreshing.value);
    numbers.forEach((n) => still.delete(n));
    refreshing.value = still;
  }
}

/** Read the whole repo again. The answer comes at once, and the cards after it, as events. */
export async function refresh() {
  rereading.value = true;
  try {
    take(await api.refresh(), false);
  } catch (error) {
    rereading.value = false;
    say((error as Error).message);
  }
}

/** Record an action, and make its card show what the latest action of that kind says. */
export function applyAction(action: Action) {
  const all = new Map(actions.value).set(action.id, action);
  actions.value = all;
  const card = cards.value.get(action.issue);
  if (!card || action.kind === 'comment') return;
  const latest = latestAction(all.values(), action.issue, action.kind);
  // No action left standing means the reverted one was the only one: back to before it.
  const value = latest ? latest.value : action.previous;
  cards.value = new Map(cards.value).set(card.number, withValue(card, action.kind, value, board.value?.labels ?? []));
}

export function applySuggestion(suggestion: Suggestion) {
  const next = new Map(suggestions.value);
  if (suggestion.status === 'open' || suggestion.status === 'accepted') next.set(suggestion.id, suggestion);
  else next.delete(suggestion.id);
  suggestions.value = next;
}

/** The focused card, or the whole selection when the focused card is part of it. */
export function targets(of: number | null = focused.value): number[] {
  if (of === null) return [];
  return selected.value.has(of) ? [...selected.value] : [of];
}

function remember(made: Action[]) {
  const kept = made.filter((a) => a.kind !== 'comment');
  if (!kept.length) return;
  const first = kept[0]!;
  const what = kept.length === 1
    ? `#${first.issue}: ${describe(first.kind, first.value, milestones.value)}`
    : `${kept.length} changes, to ${[...new Set(kept.map((a) => `#${a.issue}`))].join(', ')}`;
  undoStack.value = [...undoStack.value, { what, back: kept.map((a) => ({ issue: a.issue, kind: a.kind, previous: a.previous })) }];
}

/** Send changes to the server, which applies them and queues the writes; show the result. */
async function submit(moves: Move[], undoable = true, advance = true): Promise<boolean> {
  if (moves.length === 0) return true;
  // Where the focused card stands now, to tell afterwards whether the change took it away.
  const here = focused.value === null ? undefined : cards.value.get(focused.value);
  const before = here ? currentColumn(here) : NONE;
  const list = here ? grouped.value.get(before) ?? [] : [];
  try {
    const made = await api.act(moves);
    made.forEach(applyAction);
    // A card put in a column that is unticked shows the column: the move says it is wanted.
    for (const m of moves) {
      const card = m.kind === dimension.value ? cards.value.get(m.issue) : undefined;
      if (card && !columnShown(currentColumn(card))) toggleColumn(currentColumn(card));
    }
    // The card asked about, not the last action made: a moved pull request's issues come after it.
    if (made.length) lastChanged.value = moves[0]!.issue;
    if (undoable) remember(made);
    if (readOnly.value && made.length && !warned) {
      warned = true;
      say('Read-only: this was not written to GitHub. It is kept in the plan file, and a writable board can apply it.');
    }
    const now = here ? cards.value.get(here.number) : undefined;
    const after = grouped.value.get(before) ?? [];
    if (advance && now && (currentColumn(now) !== before || !after.some((c) => c.number === now.number))) {
      // It left its column (or the view): carry on with the card that was below it and is
      // still there, so a run of keys walks down a column.
      focused.value = focusAfter(list, after, now.number) ?? now.number;
    }
    return true;
  } catch (error) {
    say((error as Error).message);
    return false;
  }
}

/** Move cards to a column. */
export async function move(issues: number[], to: ColumnId) {
  const value = to === NONE ? null : (to as number);
  const moving = issues.map((n) => cards.value.get(n)).filter((c): c is Card => !!c && c.milestone !== value);
  if (moving.length === 0) return;
  const target = milestones.value.get(to as number);
  if (to !== NONE && target?.state !== 'open') {
    say(`'${columnTitle(to, 'milestone')}' is closed. Press m to reopen it and move there.`);
    return;
  }
  selected.value = new Set();
  await submit(moving.map((c) => ({ issue: c.number, kind: 'milestone' as const, value })));
}

/** Put cards in a column of the current view: a milestone, a priority or an effort. */
export async function place(issues: number[], to: ColumnId) {
  if (dimension.value === 'milestone') return move(issues, to);
  const kind = dimension.value;
  const placing = issues.map((n) => cards.value.get(n)).filter((c): c is Card => !!c && currentColumn(c) !== to);
  selected.value = new Set();
  await submit(placing.map((c) => ({ issue: c.number, kind, value: to === NONE ? null : to })));
}

/** Change one kind on some cards: a priority, a title, the labels… */
export async function change(issues: number[], kind: Kind, value: Move['value']) {
  await submit(issues.map((issue) => ({ issue, kind, value })));
}

/** Undo the last batch of changes made here. Undo is a change like any other, so it is
 *  written to GitHub too. */
export async function undo() {
  const batch = undoStack.value.at(-1);
  if (!batch) { say('Nothing to undo.'); return; }
  undoStack.value = undoStack.value.slice(0, -1);
  const ok = await submit(batch.back.map((b) => ({ issue: b.issue, kind: b.kind, value: b.previous })).reverse(), false, false);
  if (!ok) { undoStack.value = [...undoStack.value, batch]; return; }
  // Show the card it put back, in the panel, where it can be looked at.
  const issue = batch.back[0]!.issue;
  focused.value = issue;
  trayOpen.value = false;
  detailOpen.value = true;
  say(`Undone: ${batch.what}${inView(issue) ? '' : `. #${issue} is not in view: its column is hidden, or a filter hides it.`}`);
}

/** Focus the card the last change was made to, which a key move will have walked away from. */
export function focusLastChanged() {
  const issue = lastChanged.value;
  if (issue === null) { say('Nothing changed yet.'); return; }
  focused.value = issue;
  if (!inView(issue)) say(`#${issue} is not in view: its column is hidden, or a filter hides it.`);
}

/** Whether a card is on show: in a shown column, and not hidden by a filter. */
export function inView(issue: number): boolean {
  return visibleColumns.value.some((id) => grouped.value.get(id)?.some((c) => c.number === issue));
}

export async function resolve(ids: number[], decision: 'accept' | 'reject') {
  if (ids.length === 0) return;
  try {
    const result = await api.resolve(ids, decision);
    result.actions.forEach(applyAction);
    result.suggestions.forEach(applySuggestion);
    remember(result.actions);
  } catch (error) {
    say((error as Error).message);
  }
}

/** On a writable board: turn the plan a read-only session left into suggestions. */
export async function reviewPlan() {
  try {
    const result = await api.reviewPlan();
    result.suggestions.forEach(applySuggestion);
    trayOpen.value = result.suggestions.length > 0;
    say(`${result.suggestions.length} planned change${result.suggestions.length === 1 ? '' : 's'} to review under Suggestions`
      + (result.dropped ? `; ${result.dropped} left out as already made or no longer possible.` : '.'));
  } catch (error) {
    say((error as Error).message);
  }
}

export async function discardPlan() {
  try { await api.discardPlan(); } catch (error) { say((error as Error).message); }
}

export async function retry(id: number) {
  try { applyAction(await api.retry(id)); } catch (error) { say((error as Error).message); }
}

export async function revert(id: number) {
  try { applyAction(await api.revert(id)); } catch (error) { say((error as Error).message); }
}

/** Move to a milestone by title, making it or (after asking) reopening it first. */
export async function moveToTitle(issues: number[], title: string) {
  const milestone = await openMilestone(title, `move ${issues.length === 1 ? 'this' : `these ${issues.length}`} there`);
  if (milestone) await move(issues, milestone.number);
}

/** Ask for a title and show that milestone's column, making it or (after asking) reopening it. */
export async function newMilestone() {
  const title = prompt('New milestone:')?.trim();
  if (title) await openMilestone(title, 'show it', false);
}

/** The open milestone of that title, shown as a column: made if there is none (after asking,
 *  unless `ask` is false), reopened if it is closed (always after asking). */
async function openMilestone(title: string, then: string, ask = true): Promise<Milestone | undefined> {
  const existing = [...milestones.value.values()].find((m) => m.title.toLowerCase() === title.toLowerCase());
  let reopen = false;
  if (existing?.state === 'closed') {
    if (!confirm(`'${existing.title}' is closed. Reopen it and ${then}?`)) return;
    reopen = true;
  } else if (!existing && ask && !confirm(`Create a new milestone called '${title}'?`)) {
    return;
  }
  try {
    const milestone = await api.ensureMilestone(title, reopen);
    milestones.value = new Map(milestones.value).set(milestone.number, milestone);
    if (board.value && !board.value.columns.includes(milestone.number)) {
      board.value = { ...board.value, columns: [...board.value.columns, milestone.number] };
    }
    if (!shown.value.includes(milestone.number)) shown.value = [...shown.value, milestone.number];
    return milestone;
  } catch (error) {
    say((error as Error).message);
  }
}

export async function fixMilestone(number: number, change: { title?: string; due?: string | null }) {
  try {
    const milestone = await api.fixMilestone(number, change);
    milestones.value = new Map(milestones.value).set(milestone.number, milestone);
  } catch (error) {
    say((error as Error).message);
  }
}

export function toggleSelected(issue: number) {
  const next = new Set(selected.value);
  if (!next.delete(issue)) next.add(issue);
  selected.value = next;
}

/** Tick or untick a column of the current view under Columns. */
export function toggleColumn(id: ColumnId) {
  const flip = (list: ColumnId[]) => (list.includes(id) ? list.filter((c) => c !== id) : [...list, id]);
  const kind = dimension.value;
  if (kind === 'milestone') shown.value = flip(shown.value);
  else hidden.value = { ...hidden.value, [kind]: flip(hidden.value[kind]) };
}

/** Tick every column of the current view, or none. */
export function tickColumns(all: boolean) {
  const kind = dimension.value;
  if (kind === 'milestone') shown.value = all ? [...columns.value] : [];
  else hidden.value = { ...hidden.value, [kind]: all ? [] : [...columns.value] };
}

/** Step the focus within its column (dy) or to the neighbouring shown column (dx). */
export function step(dx: number, dy: number) {
  const cols = visibleColumns.value;
  const current = focused.value === null ? undefined : cards.value.get(focused.value);
  if (!current) {
    focused.value = cols.map((id) => grouped.value.get(id)?.[0]).find(Boolean)?.number ?? null;
    return;
  }
  const col = currentColumn(current);
  const list = grouped.value.get(col) ?? [];
  const row = Math.max(0, list.findIndex((c) => c.number === current.number));
  if (dy) {
    focused.value = list[Math.min(list.length - 1, Math.max(0, row + dy))]?.number ?? focused.value;
    return;
  }
  // Skip columns the filters have emptied: there is nothing in them to land on.
  for (let at = cols.indexOf(col) + dx; at >= 0 && at < cols.length; at += dx) {
    const next = grouped.value.get(cols[at]!) ?? [];
    if (next.length) { focused.value = next[Math.min(row, next.length - 1)]!.number; return; }
  }
}

// The tab's icon counts the board's open pull requests, or its open issues if it has none, so
// each repo's tab looks different. Issues are read first, so a repo with pull requests shows
// its issues' count until they arrive.
effect(() => {
  if (!board.value) return;
  const all = [...cards.value.values()];
  const prs = all.filter((c) => c.kind === 'pr').length;
  const n = prs || all.length;
  setIcon(n > 999 ? '1k+' : String(n));
});
