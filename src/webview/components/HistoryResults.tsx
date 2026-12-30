import { useEffect, useRef, useState } from 'react';
import type { SearchHit, SearchRow } from '../../core/historySearch';
import { rowName } from '../../core/types';
import { t } from '../../i18n';
import type { ToWebview } from '../../protocol';
import { dismissHighlight } from '../historyFocus';
import { post } from '../vscode';
import { ChatNumber } from './ChatNumber';

interface Props {
  project: string;
  query: string;
  status: (row: SearchRow) => string;
  onClose: () => void;
}

// The parent keys this component by project and query. Old batches cannot replace a new search.
export function HistoryResults({ project, query, status, onClose }: Props) {
  const [request] = useState(() => crypto.randomUUID());
  const [rows, setRows] = useState<SearchRow[]>([]);
  const [partial, setPartial] = useState(false);
  const [done, setDone] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    dismissHighlight();
    const results = new Map<string, SearchRow>();
    const receive = ({ data }: MessageEvent<ToWebview>) => {
      if (data?.type === 'historyOpened' && data.request === request) close.current();
      if (data?.type !== 'historyResults' || data.request !== request || data.project !== project) return;
      for (const id of data.removed) results.delete(id);
      for (const row of data.rows) results.set(row.id, row);
      setRows([...results.values()].sort((a, b) => b.updatedAt - a.updatedAt));
      setPartial(data.partial);
      setDone(data.done);
    };
    window.addEventListener('message', receive);
    const timer = setTimeout(() => post({ type: 'searchHistory', query, request, project }), 130);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      post({ type: 'searchHistory', query: '', request, project });
    };
  }, [request, project, query]);

  const labels = t().header;
  function snippet(id: string, hit: SearchHit, index: number) {
    return <button key={index} className="history-hit"
      onClick={() => post({ type: 'openHistoryHit', project, request, id, hit })}>
      {hit.before}<mark>{hit.match}</mark>{hit.after}
    </button>;
  }
  return <div className="history-results" aria-busy={!done}>
    {partial && <div role="status" className="history-reason">{labels.searchPartial}</div>}
    {rows.map(row => (
      <div key={row.id} className="history-result">
        <div className="history-result-head">
          <strong><ChatNumber number={row.number} />{rowName(row, t().newChat)}</strong>
          <span>{labels.matchCount(row.hits.length)}</span>
        </div>
        <div className="history-result-info">
          {[row.pinned && labels.pinned, row.archived && labels.archived,
            row.blocked ? t().host.shared[row.blocked] : status(row)].filter(Boolean).join(' · ')}
        </div>
        {snippet(row.id, row.hits[0], 0)}
        {row.hits.length > 1 && <>
          <button className="history-toggle" aria-expanded={expanded.has(row.id)} onClick={() => {
            const next = new Set(expanded);
            if (!next.delete(row.id)) next.add(row.id);
            setExpanded(next);
          }}>{expanded.has(row.id) ? t().message.collapse : labels.moreHits(row.hits.length - 1)}</button>
          {expanded.has(row.id) && row.hits.slice(1).map((hit, i) => snippet(row.id, hit, i + 1))}
        </>}
      </div>
    ))}
    {(!done || !rows.length) && <div className="history-empty" role="status">
      {done ? labels.noHits : labels.searching}
    </div>}
  </div>;
}
