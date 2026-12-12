import { randomUUID } from 'node:crypto';
import { rename } from 'node:fs/promises';
import * as vscode from 'vscode';
import { keptChat, type Conversation } from '../core/types';

interface IndexEntry {
  id: string;
  /** From the first message: what Telegram shows. */
  title: string;
  updatedAt: number;
  /** The user's name for the chat (P01S01C04): what the window shows. */
  name?: string;
  /** Named before its first message: listed in the window only, as Telegram's list never had such chats. */
  blank?: true;
}

type PendingSave = { chat: Conversation; status: 'failed' | 'retrying' | 'retryFailed' };

const INDEX_KEY = 'harness.conversations';
const LAST_KEY = 'harness.lastConversation';

/**
 * Conversations as JSON files in the workspace storage; the index lives in workspaceState.
 * Writes go one at a time, in call order: saves started a moment apart (a run starting, a run settling, the window
 * closing) must not finish out of order and leave an older copy on disk, or drop each other's index entries.
 */
export class ConversationStore {
  private writes: Promise<void> = Promise.resolve();
  /** Chats deleted in this window: a save still on its way (a run settling, a delayed write) must not bring one back. */
  private readonly removed = new Set<string>();

  // A failed first write has no index entry. Keep the live chat reachable until saved or explicitly deleted.
  private readonly unsaved = new Map<string, PendingSave>();

  constructor(private readonly context: vscode.ExtensionContext, private readonly changed?: () => void) {}

  saveStatus(id: string): PendingSave['status'] | undefined {
    return this.unsaved.get(id)?.status;
  }

  /** For desktop history only. A successful save must never persist another chat's in-memory entry. */
  history(): (IndexEntry & { unsaved?: boolean })[] {
    const entries = this.list();
    if (!this.unsaved.size) return entries;
    const pending = [...this.unsaved.values()].map(({ chat }) => ({ ...this.entry(chat), unsaved: true }));
    return [...pending, ...entries.filter((e) => !this.unsaved.has(e.id))].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async retry(conv: Conversation, last = true): Promise<void> {
    const pending = this.unsaved.get(conv.id);
    if (!pending || pending.status === 'retrying') return;
    pending.status = 'retrying';
    this.changed?.();
    await this.save(conv, last);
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
    return this.context.workspaceState.get<IndexEntry[]>(INDEX_KEY, []);
  }

  lastId(): string | undefined {
    return this.context.workspaceState.get<string>(LAST_KEY);
  }

  async load(id: string): Promise<Conversation | undefined> {
    await this.writes;
    const failed = this.unsaved.get(id);
    if (failed) return failed.chat;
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
  save(conv: Conversation, last = true): Promise<void> {
    if (!keptChat(conv) || this.removed.has(conv.id)) return this.writes;
    const json = JSON.stringify(conv);
    const entry = this.entry(conv);
    return this.queued(async () => {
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
      const entries = this.list().filter((e) => e.id !== entry.id);
      entries.unshift(entry);
      entries.sort((a, b) => b.updatedAt - a.updatedAt);
      await this.context.workspaceState.update(INDEX_KEY, entries);
      if (last) await this.context.workspaceState.update(LAST_KEY, entry.id);
    }).then(
      () => {
        if (this.unsaved.delete(entry.id)) this.changed?.();
      },
      () => {
        if (this.removed.has(entry.id)) return;
        const pending = this.unsaved.get(entry.id);
        if (pending) {
          pending.chat = conv;
          return;
        }
        this.unsaved.set(entry.id, { chat: conv, status: 'failed' });
        this.changed?.();
      },
    );
  }

  private entry(conv: Conversation): IndexEntry {
    return {
      id: conv.id,
      title: conv.title,
      updatedAt: conv.updatedAt,
      ...(conv.name && { name: conv.name }),
      ...(!conv.messages.length && { blank: true as const }),
    };
  }

  /** In line with the saves: one still waiting can't set its chat as the last one after this. */
  setLast(id: string | undefined): Promise<void> {
    return this.queued(async () => {
      await this.context.workspaceState.update(LAST_KEY, id);
    });
  }

  remove(id: string): Promise<void> {
    this.removed.add(id);
    this.unsaved.delete(id);
    return this.queued(async () => {
      await this.delete(id);
      await this.context.workspaceState.update(
        INDEX_KEY,
        this.list().filter((e) => e.id !== id),
      );
    });
  }

  private async delete(id: string): Promise<void> {
    await vscode.workspace.fs.delete(vscode.Uri.joinPath(this.dir, `${id}.json`)).then(undefined, () => {});
  }
}
