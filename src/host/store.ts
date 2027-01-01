import { randomUUID } from 'node:crypto';
import { rename } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import * as vscode from 'vscode';
import { chatAliases, chatName } from '../core/chatLabel';
import { chatRecord, chatSpeakers, type ChatPeer, type ChatRead } from '../core/chatRecord';
import type { ChatNames } from '../protocol';
import { OpenChats } from './openChats';
import { chatToSave } from '../core/suggestion';
import { keptChat, type Conversation } from '../core/types';
import { ChatNumbers } from './chatNumbers';
import { SharedHistory, summary, type HistoryEntry } from './sharedHistory';
import { physical } from './historyLock';

type IndexEntry = HistoryEntry;

type PendingSave = { chat: Conversation; metadataOnly: boolean; status: 'failed' | 'retrying' | 'retryFailed' };

const INDEX_KEY = 'harness.conversations';
const LAST_KEY = 'harness.lastConversation';

/**
 * Local windows share individual files. The legacy workspace index remains private to the phone.
 * Writes go one at a time, in call order: saves started a moment apart (a run starting, a run settling, the window
 * closing) must not finish out of order and leave an older copy on disk, or drop each other's index entries.
 */
export class ConversationStore {
  private writes: Promise<void> = Promise.resolve();
  /** Chats deleted in this window: a save still on its way (a run settling, a delayed write) must not bring one back. */
  private readonly removed = new Set<string>();

  // A failed first write has no index entry. Keep the live chat reachable until saved or explicitly deleted.
  private readonly unsaved = new Map<string, PendingSave>();

  // Opaque for the webview, scoped to this host and the workspace it was created for.
  readonly project = randomUUID();
  private readonly folder = vscode.workspace.workspaceFolders?.[0]?.uri.toString();

  matches(project: string): boolean {
    const first = vscode.workspace.workspaceFolders?.[0]?.uri;
    return project === this.project && first?.toString() === this.folder &&
      (!this.shared || (!!first && physical(first.fsPath) === this.shared.cwd));
  }

  readonly shared?: SharedHistory;
  /** The numbers of this project's chats (P01S34 D1): only where windows share a history. */
  readonly numbers?: ChatNumbers;
  readonly windows?: OpenChats;
  readonly ready: Promise<void>;
  historyChanged?: () => void;
  writerReleased?: (chat: string) => void;
  private readonly localVersions = new Map<string, number>();

  // A search only sees persisted data, even if a newer in-memory save failed.
  searchEntries() {
    return (this.shared?.entries() ?? this.index()).map(entry => ({
      entry, version: this.shared ? this.shared.version(entry.id) : this.localVersions.get(entry.id) ?? 0,
    }));
  }

  constructor(private readonly context: vscode.ExtensionContext, private readonly changed?: () => void,
    private readonly external?: () => void, base?: string) {
    const first = vscode.workspace.workspaceFolders?.[0]?.uri;
    // Desktop VS Code exposes local profile storage as vscode-userdata, including in the Node extension host.
    const profile = context.globalStorageUri;
    if (!vscode.env.remoteName && first?.scheme === 'file' &&
      (profile?.scheme === 'file' || profile?.scheme === 'vscode-userdata') && isAbsolute(profile.fsPath)) {
      this.shared = SharedHistory.local(first.fsPath, context.globalStorageUri.fsPath, () => {
        // Another window saving a chat for the first time numbers it as well.
        void this.numbers?.refresh();
        this.historyChanged?.();
        this.external?.();
      }, base);
    }
    if (this.shared) {
      this.numbers = new ChatNumbers(this.shared.dir, () => { this.historyChanged?.(); this.changed?.(); });
      this.windows = new OpenChats(this.shared.dir, (vscode.workspace.workspaceFile ?? first)?.toString());
    }
    this.ready = this.shared?.init(context.storageUri?.scheme === 'file' ? this.dir.fsPath : undefined) ?? Promise.resolve();
  }

  async refresh(): Promise<void> {
    await this.ready;
    // An old chat opened in another window gets its number without its own file changing.
    await Promise.all([this.shared?.refresh(), this.numbers?.refresh()]);
  }

  /** Only the desktop menu includes private chats. The model's roster below is built separately. */
  async chatMenu(currentId: string, project: string) {
    const { shared, numbers, windows } = this;
    if (!this.matches(project)) return { rows: [], unreadable: true };
    if (!shared || !numbers || !windows) return { rows: [], unreadable: false };
    await this.ready;
    const [open, numbered, scanned] = await Promise.all([windows.read(), numbers.refresh(), shared.refreshForMenu()]);
    // Cached rows are only safe to show inside the same project.
    if (!this.matches(project)) return { rows: [], unreadable: true };
    const rows = shared.entries().flatMap(entry => {
      const { id, blocked } = entry;
      const number = numbers.get(id);
      if (!number || id === currentId || blocked === 'conflict' || blocked === 'broken') return [];
      const running = shared.owns(id) || blocked === 'busy';
      return [{ number, name: chatName(entry), speakers: shared.speakers(id), running, open: running || !!open?.has(id) }];
    }).sort((a, b) => Number(b.open) - Number(a.open));
    return { rows, unreadable: !numbered || !scanned };
  }

  /** Resolve links against the complete cache, never the currently loaded page of history. */
  chatNames(currentId: string, numbers: number[]): ChatNames {
    const names: ChatNames = {};
    if (!this.matches(this.project)) return names;
    for (const n of new Set(numbers)) {
      const id = this.numbers?.id(n);
      const entry = id && id !== currentId ? this.shared?.entry(id) : undefined;
      if (entry && !entry.blocked) names[n] = chatAliases(entry);
    }
    return names;
  }

  async otherChats(currentId: string): Promise<ChatPeer[] | undefined> {
    const { shared, numbers, windows } = this;
    if (!shared || !numbers || !windows || !this.matches(this.project)) return;
    await this.ready;
    const [open] = await Promise.all([windows.read(), numbers.refresh()]);
    if (!open) return;
    const peers: ChatPeer[] = [];
    for (const id of open) {
      const number = numbers.get(id);
      if (!number || id === currentId) continue;
      const speakers = shared.speakers(id);
      const entry = shared.entry(id);
      if (speakers.length >= 2 && entry && !entry.blocked) {
        // A newer reply by an existing participant must not cause a new roster notice.
        peers.push({ number, name: chatName(entry), speakers: [...speakers].sort() });
      }
    }
    return peers.sort((a, b) => a.number - b.number);
  }

  /** Authorize and extract from the very same saved copy. Never ask for a writer or use a live tab. */
  async readChat(currentId: string, number: number): Promise<ChatRead> {
    const unavailable = { status: 'unreachable' } as const;
    const { shared, numbers, windows } = this;
    if (!shared || !numbers || !windows || !this.matches(this.project)) return unavailable;
    try {
      await this.ready;
      if (!numbers.id(number)) await numbers.refresh();
      const id = numbers.id(number);
      if (!id) return unavailable;
      if (id === currentId) return { status: 'self' };
      const chat = await shared.load(id);
      if (!chat) return unavailable;
      const speakers = chatSpeakers(chat);
      if (speakers.length < 2) return unavailable;
      const [open, writing] = await Promise.all([windows.read(), shared.writing(id)]);
      const busy = writing ? chat.messages.flatMap(m =>
        m.role === 'agent' && m.status === 'streaming' && m.agent ? [m.agent] : []) : [];
      return {
        status: 'ok', number, name: chatName(chat), speakers, record: chatRecord(chat), busy,
        state: open?.has(id) ? undefined : writing ? 'old' : 'closed',
      };
    } catch {
      // JSON errors can contain excerpts of the file itself. Never pass them to the caller or logger.
      return { status: 'unreadable' };
    }
  }

  /** The user opened a saved chat: one from before there were numbers takes its number now (P01S34 D1). */
  async opened(conv: Conversation): Promise<void> {
    if (!this.numbers || !keptChat(conv)) return;
    await this.ready;
    const blocked = this.blocked(conv);
    // A copy that can only be read, or a chat that is gone, isn't one to refer to.
    if (!blocked || blocked === 'busy') await this.numbers.assign(conv.id);
  }

  private readonly admitting = new Map<string, Promise<void>>();
  private readonly commands = new Set<Promise<void>>();

  // Serialize only admission. Queuing, answering and stopping must remain possible throughout the run.
  command(id: string, run: (started: () => void) => Promise<void>, backgroundError?: (e: unknown) => void): Promise<void> {
    const previous = this.admitting.get(id);
    let release!: () => void;
    const admitted = new Promise<void>(resolve => { release = resolve; });
    this.admitting.set(id, admitted);
    const started = () => {
      if (this.admitting.get(id) === admitted) this.admitting.delete(id);
      release();
    };
    const done = (previous ?? Promise.resolve()).then(() => run(started)).finally(() => {
      started();
      this.commands.delete(done);
    });
    this.commands.add(done);
    if (!backgroundError) return done;
    // Telegram polls serially. Acknowledge the enqueue before accepting the next update.
    void done.catch(backgroundError);
    return admitted;
  }

  async finish(last?: string): Promise<void> {
    if (!this.shared) return;
    while (this.commands.size) await Promise.allSettled([...this.commands]);
    await this.drain();
    // Only retry dirty copies. use() refuses a stale copy if another window has saved in the meantime.
    for (const { chat } of [...this.unsaved.values()]) {
      await this.use(chat, current => this.retry(current, current.id === last));
    }
  }

  // A running chat owns all operations on it, including queued jobs and tool replies.
  async use(chat: Conversation, work: (latest: Conversation) => Promise<void>): Promise<boolean> {
    if (!this.shared) { await work(chat); return true; }
    const first = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!first || first.scheme !== 'file' || physical(first.fsPath) !== this.shared.cwd) return false;
    await this.ready;
    if (this.shared.holds(chat)) { await this.shared.nested(chat, () => work(chat)); return true; }
    let entered = false;
    try {
      return await this.shared.use(chat, async latest => {
        if (latest !== chat && this.unsaved.has(chat.id)) throw new Error('Newer saved conversation');
        entered = true;
        try { await work(latest); }
        finally { await this.writes; }
      });
    } catch (e) {
      if (entered) throw e;
      return false;
    } finally {
      // A nested write still belongs to the outer turn. Only its release can unblock a waiting job.
      if (entered) this.writerReleased?.(chat.id);
    }
  }

  blocked(chat: Conversation): HistoryEntry['blocked'] {
    return this.shared?.missing(chat) ? 'removed' : this.shared?.reason(chat.id);
  }

  async updated(chat: Conversation): Promise<Conversation | undefined> {
    if (!this.shared || this.shared.owns(chat.id) || this.unsaved.has(chat.id)) return;
    return this.shared.newer(chat).catch(() => undefined);
  }

  async drain(): Promise<void> { await this.writes; }

  async dispose(): Promise<void> {
    this.shared?.dispose();
    await this.windows?.dispose();
  }

  saveStatus(id: string): PendingSave['status'] | undefined {
    return this.unsaved.get(id)?.status;
  }

  /** For desktop history only. A successful save must never persist another chat's in-memory entry. */
  history(): (IndexEntry & { unsaved?: boolean })[] {
    const entries = this.shared?.entries() ?? this.index();
    if (!this.unsaved.size) return entries;
    const pending = [...this.unsaved.values()].map(({ chat }) => ({ ...this.entry(chat), unsaved: true }));
    return [...pending, ...entries.filter((e) => !this.unsaved.has(e.id))].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  // Split the complete activity-ordered list before limiting each section.
  page(pages: { pinned: number; recent: number; archived: number }) {
    const pinned: IndexEntry[] = [], recent: IndexEntry[] = [], archived: IndexEntry[] = [];
    for (const entry of this.history()) {
      (entry.archived ? archived : entry.pinned ? pinned : recent).push(entry);
    }
    const a = pages.pinned * 100, b = pages.recent * 100, c = pages.archived * 100;
    return {
      historyProject: this.project,
      ...(this.unsaved.size && { historyUnsaved: [...this.unsaved.keys()] }),
      history: [...pinned.slice(0, a), ...recent.slice(0, b), ...archived.slice(0, c)],
      ...(pinned.length > a && { morePinned: true }),
      ...(recent.length > b && { moreHistory: true }),
      ...(archived.length > c && { moreArchived: true }),
    };
  }

  async retry(conv: Conversation, last = true): Promise<void> {
    const pending = this.unsaved.get(conv.id);
    if (!pending || pending.status === 'retrying') return;
    pending.status = 'retrying';
    this.changed?.();
    await this.save(conv, last && !pending.metadataOnly, pending.metadataOnly ? 'live' : undefined);
    if (this.unsaved.get(conv.id) === pending) {
      pending.status = 'retryFailed';
      this.changed?.();
    }
  }

  private queued(write: () => Promise<void>): Promise<void> {
    const run = this.writes.then(write);
    this.writes = run.catch(() => {});
    return run;
  }

  private get dir(): vscode.Uri {
    return vscode.Uri.joinPath(this.context.storageUri ?? this.context.globalStorageUri, 'conversations');
  }

  list(): IndexEntry[] {
    return this.index().map(({ pinned, archived, work, ...entry }) => entry);
  }

  private index(): IndexEntry[] {
    return this.context.workspaceState.get<IndexEntry[]>(INDEX_KEY, []);
  }

  lastId(): string | undefined {
    return this.context.workspaceState.get<string>(LAST_KEY);
  }

  async load(id: string): Promise<Conversation | undefined> {
    await this.ready;
    await this.writes;
    const failed = this.unsaved.get(id);
    if (failed) return failed.chat;
    await this.shared?.refresh();
    return this.readSaved(id);
  }

  async readSaved(id: string): Promise<Conversation | undefined> {
    if (this.shared) return this.shared.load(id).catch(() => undefined);
    try {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(this.dir, `${id}.json`));
      return JSON.parse(Buffer.from(bytes).toString('utf8')) as Conversation;
    } catch {
      return undefined;
    }
  }

  /**
   * Saves the conversation as it is now (later changes don't leak into a write still waiting its turn).
   * `last`: also make it the chat the window reopens with; off for a chat the CEO has already left.
   * A chat with no messages is kept only once the user has named it: its tab comes back with that name.
   */
  save(conv: Conversation, last = true, edit?: 'live' | 'detached'): Promise<void> {
    if ((!conv.messages.length && !summary(conv).name) || this.removed.has(conv.id)) return this.writes;
    // A failed chat save still needs its index update, even when the next edit only changes a flag.
    const metadataOnly = !!edit && this.unsaved.get(conv.id)?.metadataOnly !== false;
    const publish = this.shared?.prepare(conv);
    if (this.shared && !publish) return this.writes;
    const json = publish ? '' : JSON.stringify(chatToSave(conv));
    const entry = this.entry(conv);
    return this.queued(async () => {
      if (this.removed.has(entry.id)) return;
      if (publish) await publish();
      else {
        await vscode.workspace.fs.createDirectory(this.dir);
        const target = vscode.Uri.joinPath(this.dir, `${entry.id}.json`);
        const temp = vscode.Uri.joinPath(this.dir, `.${randomUUID()}.${entry.id}.json.tmp`);
        try {
          await vscode.workspace.fs.writeFile(temp, Buffer.from(json));
          // A same-directory rename replaces the local file in one step. Other providers own their URI semantics.
          if (target.scheme === 'file') await rename(temp.fsPath, target.fsPath);
          else await vscode.workspace.fs.rename(temp, target, { overwrite: true });
        } catch (error) {
          await vscode.workspace.fs.delete(temp).then(undefined, () => {});
          throw error;
        }
      }
      // This workspace's own index still bounds what its phone can see.
      const entries = this.index().slice();
      const position = entries.findIndex(e => e.id === entry.id);
      // Organizing an imported chat must not grant the phone access or move ties in its list.
      if (metadataOnly && position !== -1) {
        if (this.shared && entries[position].name === entry.name) return;
        entries[position] = this.shared ? { ...entries[position], name: entry.name } : entry;
      } else {
        if (metadataOnly && this.shared) return;
        if (position !== -1) entries.splice(position, 1);
        entries.unshift(entry);
        entries.sort((a, b) => b.updatedAt - a.updatedAt);
      }
      await this.context.workspaceState.update(INDEX_KEY, entries);
      if (last) await this.context.workspaceState.update(LAST_KEY, entry.id);
    }).then(
      () => {
        if (!this.shared) {
          this.localVersions.set(entry.id, (this.localVersions.get(entry.id) ?? 0) + 1);
          this.historyChanged?.();
        }
        if (this.unsaved.delete(entry.id)) this.changed?.();
        // Only once the chat is there to keep the number, and without holding up the saves after it. Pinning or
        // archiving a chat nobody opened doesn't number it.
        if (edit !== 'detached' && !this.removed.has(entry.id)) void this.numbers?.assign(entry.id);
      },
      error => {
        if (this.removed.has(entry.id)) return;
        const pending = this.unsaved.get(entry.id);
        // No tab can retry an unopened row. Keeping that snapshot would hide future writes from other windows.
        if (edit === 'detached' && !pending) throw error;
        if (pending) {
          pending.chat = conv;
          pending.metadataOnly &&= metadataOnly;
          return;
        }
        this.unsaved.set(entry.id, { chat: conv, metadataOnly, status: 'failed' });
        this.changed?.();
      },
    );
  }

  private entry(conv: Conversation): IndexEntry { return summary(conv); }

  /** In line with the saves: one still waiting can't set its chat as the last one after this. */
  setLast(id: string | undefined): Promise<void> {
    return this.queued(async () => {
      await this.context.workspaceState.update(LAST_KEY, id);
    });
  }

  remove(id: string): Promise<void> {
    return this.queued(async () => {
      if (this.shared) {
        await this.ready;
        if (!await this.shared.remove(id)) throw new Error('Conversation in use');
      } else await this.delete(id);
      this.removed.add(id);
      this.unsaved.delete(id);
      await this.context.workspaceState.update(
        INDEX_KEY,
        this.index().filter((e) => e.id !== id),
      );
      this.localVersions.delete(id);
      if (!this.shared) this.historyChanged?.();
    });
  }

  private async delete(id: string): Promise<void> {
    try {
      await vscode.workspace.fs.delete(vscode.Uri.joinPath(this.dir, `${id}.json`));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!this.unsaved.has(id) || (code !== 'FileNotFound' && code !== 'ENOENT')) throw error;
    }
  }
}
