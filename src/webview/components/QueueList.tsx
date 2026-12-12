import type { QueuedView } from '../../core/types';
import { t } from '../../i18n';

interface Props {
  queue: QueuedView[];
  onPromote: (id: string) => void;
  onRemove: (id: string) => void;
}

/** Messages waiting for this chat to be free. Those sent ahead never wait here: they hang under the work (P01S04 D6). */
export function QueueList({ queue, onPromote, onRemove }: Props) {
  if (queue.length === 0) return null;

  const c = t().composer;

  return (
    <div className="queue">
      {queue.map((item) => (
        <div key={item.id} className={item.handoff ? 'queue-item handoff' : 'queue-item'} title={item.text}>
          <i className="codicon codicon-clock" />
          <span>{item.text}</span>
          {!item.handoff && (
            <button className="icon-button subtle" title={c.queuedAhead} onClick={() => onPromote(item.id)}>
              <i className="codicon codicon-arrow-up" />
            </button>
          )}
          <button className="icon-button subtle" title={item.handoff ? c.cancelHandoff : c.unqueue} onClick={() => onRemove(item.id)}>
            <i className="codicon codicon-close" />
          </button>
        </div>
      ))}
    </div>
  );
}
