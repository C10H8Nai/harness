import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { rowName, type ViewState } from '../../core/types';
import { t } from '../../i18n';
import type { ToHost } from '../../protocol';
import { cx } from '../util';
import { ChatNumber } from './ChatNumber';
import { HistoryResults } from './HistoryResults';
import { post } from '../vscode';

type Row = ViewState['history'][number];
type Action = Extract<ToHost, { type: 'historyAction' }>['action'];
type Menu = { row: Row; project: string; trigger: HTMLElement; x: number; y: number };

interface Props {
  state: ViewState;
  status: (row: Row) => string;
  onClose: () => void;
}

export function HistoryMenu({ state, status, onClose }: Props) {
  const s = t();
  const labels = s.header;
  const list = useRef<HTMLDivElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<Menu>();
  const [expanded, setExpanded] = useState(false);
  const [input, setInput] = useState('');
  const query = input.trim();
  const position = useRef({ top: 0, id: '', offset: 0 });
  function change(value: string) {
    const el = list.current;
    if (el && !query && value.trim()) {
      const start = el.scrollTop + (el.firstElementChild?.clientHeight ?? 0);
      const row = [...el.querySelectorAll<HTMLElement>('[data-history-id]')].find(node => node.offsetTop >= start);
      position.current = { top: el.scrollTop, id: row?.dataset.historyId ?? '', offset: (row?.offsetTop ?? 0) - el.scrollTop };
    }
    setInput(value);
  }
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const { top, id, offset } = position.current;
    const row = [...el.querySelectorAll<HTMLElement>('[data-history-id]')].find(n => n.dataset.historyId === id);
    el.scrollTop = query ? 0 : row ? row.offsetTop - offset : top;
  }, [query]);
  const items = state.history;
  const pinned = items.filter(h => h.pinned && !h.archived);
  const recent = items.filter(h => !h.pinned && !h.archived);
  const archived = items.filter(h => h.archived);
  const target = menu && items.find(h => h.id === menu.row.id);
  const reason = !menu || !target || menu.project !== state.historyProject
    ? labels.historyChanged : target.blocked && s.host.shared[target.blocked];

  function dismiss() {
    setMenu(undefined);
    menu?.trigger.focus({ preventScroll: true });
  }

  useEffect(() => {
    const outside = (e: MouseEvent) => {
      const node = e.target as HTMLElement;
      if (popup.current?.contains(node)) return;
      // An in-list dismissal waits for click so the row cannot open on mouseup.
      if (!list.current?.contains(node) && !node.closest('.title-button')) onClose();
    };
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      if (menu) dismiss();
      else if (input) setInput('');
      else {
        list.current?.closest('header')?.querySelector<HTMLButtonElement>('.title-button')?.focus();
        onClose();
      }
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', escape, true);
    };
  }, [onClose, menu, input]);

  useLayoutEffect(() => {
    const node = popup.current;
    if (!node || !menu) return;
    const place = () => {
      node.style.left = Math.max(4, Math.min(menu.x, window.innerWidth - node.offsetWidth - 4)) + 'px';
      node.style.top = Math.max(4, Math.min(menu.y, window.innerHeight - node.offsetHeight - 4)) + 'px';
    };
    place();
    window.addEventListener('resize', place);
    (node.querySelector<HTMLButtonElement>('button:enabled') ?? node).focus({ preventScroll: true });
    return () => window.removeEventListener('resize', place);
  }, [menu, reason]);

  function navigate(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Tab') { dismiss(); return; }
    const actions = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
    if (!actions.length) return;
    const index = actions.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === 'ArrowDown' ? index + 1 : e.key === 'ArrowUp' ? index - 1
      : e.key === 'Home' ? 0 : e.key === 'End' ? actions.length - 1 : undefined;
    if (next === undefined) return;
    e.preventDefault();
    actions[(next + actions.length) % actions.length].focus();
  }

  function show(row: Row, trigger: HTMLElement, x?: number, y?: number) {
    if (!state.historyProject) return;
    const rect = trigger.getBoundingClientRect();
    setMenu({ row, project: state.historyProject, trigger, x: x ?? rect.left, y: y ?? rect.bottom });
  }

  function row(h: Row) {
    const name = rowName(h, s.newChat);
    const title = (h.number ? `#${h.number} ` : '') + name;
    const info = h.blocked ? s.host.shared[h.blocked] : status(h);
    return (
      <div key={h.id} data-history-id={h.id} className={cx('history-item', h.id === state.conversation.id && 'current')}
        onContextMenu={e => {
          e.preventDefault();
          const trigger = e.currentTarget.querySelector<HTMLButtonElement>('.history-actions')!;
          show(h, trigger, e.clientX, e.clientY);
        }}
        onKeyDown={e => {
          if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
          e.preventDefault();
          show(h, e.target as HTMLElement);
        }}>
        <button className="history-open" title={title + ' · ' + info} disabled={h.blocked === 'broken'}
          onClick={() => { post({ type: 'openChat', id: h.id }); onClose(); }}>
          <span className="history-title"><ChatNumber number={h.number} />{name}</span>
          <span className="history-time">{info}</span>
          {!!h.title && h.title !== name && <span className="history-first">{h.title}</span>}
        </button>
        <button className="icon-button subtle history-actions" aria-haspopup="menu" aria-expanded={menu?.row.id === h.id}
          title={labels.actions} aria-label={labels.actions + ' · ' + title}
          onClick={e => show(h, e.currentTarget)}>
          <i className="codicon codicon-ellipsis" />
        </button>
      </div>
    );
  }

  function more(section?: 'pinned' | 'archived') {
    return <button className="history-item new history-more"
      onClick={() => post({ type: 'moreHistory', section })}>{labels.moreHistory}</button>;
  }

  function item(action: Action) {
    return <button role="menuitem" disabled={!!reason} onClick={() => {
      if (!menu || reason) return;
      post({ type: 'historyAction', id: menu.row.id, project: menu.project, action });
      dismiss();
    }}>{labels[action]}{(action === 'rename' || action === 'delete') && '…'}</button>;
  }

  return (
    <div className="history-menu" ref={list} onClickCapture={e => {
      if (!menu || popup.current?.contains(e.target as Node)) return;
      e.preventDefault();
      e.stopPropagation();
      dismiss();
    }}>
      <div className="history-search">
        <input type="search" value={input} aria-label={labels.search} placeholder={labels.search}
          onChange={e => change(e.target.value)} />
      </div>
      {query && state.historyProject ?
        <HistoryResults key={state.historyProject + ':' + query} project={state.historyProject} query={query}
          status={row => state.historyUnsaved?.includes(row.id) ? labels.searchUnsaved
            : state.historyRunning?.includes(row.id) ? labels.searchRunning : status(row)}
          onClose={onClose} /> : <>
          <button className="history-item new" onClick={() => { post({ type: 'newChat' }); onClose(); }}>
            <i className="codicon codicon-add" /> {s.newChat}
          </button>
          {!items.length && <div className="history-empty">{labels.historyEmpty}</div>}
          {!!pinned.length && <div className="history-label">{labels.pinned}</div>}
          {pinned.map(row)}
          {state.morePinned && more('pinned')}
          {!!pinned.length && !!recent.length && <div className="history-label">{labels.recent}</div>}
          {recent.map(row)}
          {state.moreHistory && more()}
          {!!archived.length && <button className="history-item new history-archive" aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>
            <i className={cx('codicon', expanded ? 'codicon-chevron-down' : 'codicon-chevron-right')} /> {labels.archived}
          </button>}
          {expanded && archived.map(row)}
          {expanded && state.moreArchived && more('archived')}
      </>}
      {menu && <div className="history-popup" ref={popup} role="menu" tabIndex={-1} onKeyDown={navigate}
        onContextMenu={e => e.preventDefault()} aria-label={labels.actions}>
        <div className="history-label">{rowName(menu.row, s.newChat)}</div>
        {reason && <div className="history-reason">{reason}</div>}
        {item('rename')}
        {item(menu.row.pinned ? 'unpin' : 'pin')}
        {item(menu.row.archived ? 'unarchive' : 'archive')}
        <hr />
        {item('delete')}
      </div>}
    </div>
  );
}
