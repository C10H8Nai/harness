import type { AgentId, AgentView, QueuedView } from '../../core/types';
import { t } from '../../i18n';
import { cx } from '../util';

interface Props {
  queue: QueuedView[];
  agents: AgentView[];
  onPromote: (id: string) => void;
  onRemove: (index: number) => void;
}

export function QueueList({ queue, agents, onPromote, onRemove }: Props) {
  if (queue.length === 0) return null;

  const c = t().composer;
  const nameOf = (id: AgentId) => agents.find((agent) => agent.id === id)?.label ?? id;

  return (
    <div className="queue">
      {queue.map((item, index) => (
        <div key={item.id} className={cx('queue-item', item.priority && 'ahead')} title={item.text}>
          {item.priority ? <b className="queue-badge">{c.ahead}</b> : <i className="codicon codicon-clock" />}
          <span>{item.text}</span>
          {item.priority && (
            <em className="queue-when">
              {item.to ? `${item.to.map(nameOf).join(', ')} · ${c.aheadNext}` : c.aheadRouting}
            </em>
          )}
          {!item.priority && (
            <button className="icon-button subtle" title={c.queuedAhead} onClick={() => onPromote(item.id)}>
              <i className="codicon codicon-arrow-up" />
            </button>
          )}
          <button className="icon-button subtle" title={c.unqueue} onClick={() => onRemove(index)}>
            <i className="codicon codicon-close" />
          </button>
        </div>
      ))}
    </div>
  );
}
