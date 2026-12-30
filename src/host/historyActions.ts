import * as vscode from 'vscode';
import { rowName, type Conversation } from '../core/types';
import { t } from '../i18n';
import type { ToHost } from '../protocol';
import { summary } from './sharedHistory';
import type { ConversationStore } from './store';

type Request = Extract<ToHost, { type: 'historyAction' }>;

interface Target {
  current(): Conversation | undefined;
  replace(chat: Conversation): void;
  deleted(): Promise<void> | void;
  closed(): boolean;
}

/** The menu can outlive its row. Never use the active tab or hold a lock across a user prompt. */
export async function manageHistory(store: ConversationStore, request: Request, target: Target): Promise<void> {
  const { id, project, action } = request;
  const strings = t().header;
  const valid = () => !target.closed() && store.matches(project);
  const find = () => store.history().find(entry => entry.id === id);
  const reject = (message = strings.historyChanged) => { void vscode.window.showWarningMessage(message); };
  if (!valid() || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return reject();
  await store.refresh();
  const entry = find();
  if (!entry || !valid()) return reject();
  if (entry.blocked) return reject(t().host.shared[entry.blocked]);
  const title = rowName(entry, t().newChat);
  let change: Partial<Pick<Conversation, 'name' | 'pinned' | 'archived'>>;
  switch (action) {
    case 'rename': {
      const name = (await vscode.window.showInputBox({ title: strings.rename, value: title }))?.trim();
      if (!name) return;
      change = { name };
      break;
    }
    case 'pin': case 'unpin': change = { pinned: action === 'pin' }; break;
    case 'archive': case 'unarchive': change = { archived: action === 'archive' }; break;
    case 'delete': {
      const answer = await vscode.window.showWarningMessage(strings.confirmDelete(title), { modal: true }, strings.delete);
      if (answer !== strings.delete) return;
      break;
    }
    default: return reject();
  }

  await store.command(id, async () => {
    if (!valid()) return reject();
    await store.refresh();
    const row = find();
    if (!row || !valid()) return reject();
    if (row.blocked) return reject(t().host.shared[row.blocked]);
    // Re-resolve the owner after I/O. A local stream must keep writing through the very same object.
    const saved = target.current() ?? await store.load(id);
    const chat = target.current() ?? saved;
    if (!chat || chat.id !== id || !valid()) return reject();
    let applied = false;
    try {
      const acquired = await store.use(chat, async latest => {
        if (!valid()) return;
        if (action === 'delete') {
          if (rowName(summary(latest), t().newChat) !== title) return;
          await store.remove(id);
          await target.deleted();
        } else {
          const live = target.current();
          if (live && live !== latest) target.replace(latest);
          Object.assign(latest, change);
          await store.save(latest, false, live ? 'live' : 'detached');
          if (store.saveStatus(id)) throw new Error('History update failed');
        }
        applied = true;
      });
      if (!acquired || !applied) {
        const blocked = store.shared?.reason(id);
        return reject(blocked ? t().host.shared[blocked] : strings.historyChanged);
      }
    } catch {
      reject(strings.historyFailed);
    }
  });
}
