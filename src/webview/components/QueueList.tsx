import type { QueuedView } from '../../core/types';
import { t } from '../../i18n';

interface Props {
  queue: QueuedView[];
  onPromote: (id: string) => void;
  onRemove: (index: number) => void;
}

/** Messages waiting for this chat to be free. Those sent ahead never wait here: they hang under the work (P01S04 D6). */
export function QueueList({ queue, onPromote, onRemove }: Props) {
  if (queue.length === 0) return null;

  const c = t().composer;

  return (
    <div className="queue">
      {queue.map((item, index) => (
        <div key={item.id} className="queue-item" title={item.text}>
          <i className="codicon codicon-clock" />
          <span>{item.text}</span>
          <button className="icon-button subtle" title={c.queuedAhead} onClick={() => onPromote(item.id)}>
            <i className="codicon codicon-arrow-up" />
          </button>
          <button className="icon-button subtle" title={c.unqueue} onClick={() => onRemove(index)}>
            <i className="codicon codicon-close" />
          </button>
        </div>
      ))}
    </div>
  );
}
