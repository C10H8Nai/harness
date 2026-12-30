import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import * as vscode from 'vscode';
import { searchConversation, type SearchFocus, type SearchHit, type SearchRow } from '../core/historySearch';
import type { Conversation } from '../core/types';
import type { ToHost, ToWebview } from '../protocol';
import { t } from '../i18n';
import { summary } from './sharedHistory';
import type { ConversationStore } from './store';

type Query = Extract<ToHost, { type: 'searchHistory' }>;
type Open = Extract<ToHost, { type: 'openHistoryHit' }>;
type Cached = { version?: string | number; blocked?: SearchRow['blocked']; row?: SearchRow; failed: boolean };
type Search = Query & { scan: number; cache: Map<string, Cached> };

function same(a: SearchHit, b: SearchHit) {
  return a.message === b.message && a.part === b.part && a.card === b.card &&
    a.before === b.before && a.match === b.match && a.after === b.after;
}

export class HistorySearch {
  private readonly active = new Map<vscode.Webview, Search>();
  private readonly targets = new WeakMap<object, SearchFocus>();

  constructor(private readonly store: ConversationStore) {
    store.historyChanged = () => {
      for (const [view, search] of this.active) void this.scan(view, search);
    };
  }

  close(view: vscode.Webview) { this.active.delete(view); }
  dispose() { this.active.clear(); }

  async start(view: vscode.Webview, m: Query) {
    if (!m.query.trim()) {
      if (this.active.get(view)?.request === m.request) this.close(view);
      return;
    }
    this.close(view);
    if (!this.store.matches(m.project)) return;
    const search: Search = { ...m, scan: 0, cache: new Map() };
    this.active.set(view, search);
    await this.store.ready;
    if (this.active.get(view) === search) await this.scan(view, search);
  }

  // Publish only changed rows. An interrupted batch never enters the cache before it reaches the view.
  private async scan(view: vscode.Webview, search: Search) {
    const { project, request, query, cache } = search;
    const generation = ++search.scan;
    const current = () => this.active.get(view) === search && search.scan === generation && this.store.matches(project);
    if (!current()) return;
    const entries = this.store.searchEntries();
    const pending = entries.filter(({ entry, version }) => {
      const old = cache.get(entry.id);
      return !old || old.failed || old.version !== version || old.blocked !== entry.blocked;
    });
    const ids = new Set(entries.map(e => e.entry.id));
    const removed = [...cache.keys()].filter(id => !ids.has(id));
    let partial = !!this.store.shared?.problem;
    do {
      const rows: SearchRow[] = [];
      const batch = pending.splice(0, 12);
      const results = await Promise.all(batch.map(async ({ entry, version }): Promise<Cached> => {
        const result: Cached = { version, blocked: entry.blocked, failed: true };
        try {
          const chat = entry.blocked !== 'broken' && await this.store.readSaved(entry.id);
          if (chat && chat.id === entry.id) {
            const hits = searchConversation(chat, query);
            const number = this.store.numbers?.get(entry.id);
            if (hits.length) result.row = { ...summary(chat), blocked: entry.blocked, ...(number && { number }), hits };
            result.failed = false;
          }
        } catch { /* One malformed record must not hide matches from the rest of the project. */ }
        return result;
      }));
      if (!current()) return;
      for (const id of removed) cache.delete(id);
      results.forEach((result, i) => {
        const { entry } = batch[i];
        partial ||= result.failed;
        if (result.row) rows.push(result.row);
        else if (cache.get(entry.id)?.row) removed.push(entry.id);
        cache.set(entry.id, result);
      });
      // A chat gets its number when another window opens it, with nothing in the chat itself changed to read again.
      for (const [id, old] of cache) {
        const number = this.store.numbers?.get(id);
        if (!old.row || old.row.number === number) continue;
        old.row = { ...old.row, number };
        rows.push(old.row);
      }
      void view.postMessage({ type: 'historyResults', project, request, rows, removed: removed.splice(0),
        done: !pending.length, partial } satisfies ToWebview);
      if (pending.length) await setImmediate();
    } while (pending.length && current());
  }

  // Revalidate both the saved source and an already open copy before moving any view.
  async open(view: vscode.Webview, m: Open, live: () => Conversation | undefined,
    reveal: (chat: Conversation) => Promise<object | undefined>) {
    const search = this.active.get(view);
    if (!search || search.request !== m.request || search.project !== m.project || !this.store.matches(m.project)) return;
    const hit = m.hit && search.cache.get(m.id)?.row?.hits.find(h => same(h, m.hit));
    // Honor pending writes and failed saves exactly as a normal history open does.
    const current = hit && await this.store.load(m.id);
    const saved = current && this.store.saveStatus(m.id) ? await this.store.readSaved(m.id) : current;
    if (this.active.get(view) !== search || !this.store.matches(m.project)) return;
    const visible = live();
    const matches = (chat: Conversation) => chat.id === m.id && searchConversation(chat, search.query).some(h => same(h, m.hit));
    if (hit && saved && current && matches(saved) && (current === saved || matches(current)) && (!visible || matches(visible))) {
      const owner = await reveal(current);
      if (owner) {
        if (hit.message) this.targets.set(owner, { token: randomUUID(), id: m.id, hit });
        else this.targets.delete(owner);
        if (this.active.get(view) === search) {
          this.close(view);
          void view.postMessage({ type: 'historyOpened', request: m.request } satisfies ToWebview);
        }
        return;
      }
    }
    void vscode.window.showWarningMessage(t().header.historyChanged);
    await this.store.refresh();
    if (this.active.get(view) === search) await this.scan(view, search);
  }

  target(owner: object, id: string) {
    const target = this.targets.get(owner);
    return target?.id === id ? target : undefined;
  }

  located(owner: object, token: string) {
    if (this.targets.get(owner)?.token === token) this.targets.delete(owner);
  }
}
