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

const INDEX_KEY = 'harness.conversations';
const LAST_KEY = 'harness.lastConversation';
const MAX_HISTORY = 100;

/**
 * Conversations as JSON files in the workspace storage; the index lives in workspaceState.
 * Writes go one at a time, in call order: saves started a moment apart (a run starting, a run settling, the window
 * closing) must not finish out of order and leave an older copy on disk, or drop each other's index entries.
 */
export class ConversationStore {
  private writes: Promise<void> = Promise.resolve();
  /** Chats deleted in this window: a save still on its way (a run settling, a delayed write) must not bring one back. */
  private readonly removed = new Set<string>();

  constructor(private readonly context: vscode.ExtensionContext) {}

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
    const entry: IndexEntry = {
      id: conv.id,
      title: conv.title,
      updatedAt: conv.updatedAt,
      ...(conv.name && { name: conv.name }),
      ...(!conv.messages.length && { blank: true as const }),
    };
    return this.queued(async () => {
      await vscode.workspace.fs.createDirectory(this.dir);
      await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(this.dir, `${entry.id}.json`), Buffer.from(json));
      const entries = this.list().filter((e) => e.id !== entry.id);
      entries.unshift(entry);
      entries.sort((a, b) => b.updatedAt - a.updatedAt);
      const dropped = entries.splice(MAX_HISTORY);
      await this.context.workspaceState.update(INDEX_KEY, entries);
      if (last) await this.context.workspaceState.update(LAST_KEY, entry.id);
      for (const e of dropped) await this.delete(e.id);
    });
  }

  /** In line with the saves: one still waiting can't set its chat as the last one after this. */
  setLast(id: string | undefined): Promise<void> {
    return this.queued(async () => {
      await this.context.workspaceState.update(LAST_KEY, id);
    });
  }

  remove(id: string): Promise<void> {
    this.removed.add(id);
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
