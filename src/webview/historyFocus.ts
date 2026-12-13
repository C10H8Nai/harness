import { useEffect, type RefObject } from 'react';
import type { SearchFocus } from '../core/historySearch';
import { post } from './vscode';

// Each webview shows one transcript. A second jump replaces the first highlight immediately.
let clearHighlight: (() => void) | undefined;
export function dismissHighlight() {
  clearHighlight?.();
  clearHighlight = undefined;
}

// A split answer has multiple rows. Resolve the original part after rendering, never persist a row key.
export function useHistoryFocus(focus: SearchFocus | undefined, chat: string | undefined,
  scroller: RefObject<HTMLDivElement | null>, stick: { current: boolean }) {
  useEffect(() => {
    const pane = scroller.current;
    if (!focus || focus.id !== chat || !pane) return;
    dismissHighlight();
    const { hit, token } = focus;
    const rows = [...pane.querySelectorAll<HTMLElement>('[data-message]')].filter(row => row.dataset.message === hit.message);
    const target = hit.card ? document.getElementById('question-' + hit.card)
      : rows.map(row => row.querySelector<HTMLElement>('[data-part="' + hit.part + '"]')).find(Boolean) ?? rows[0];
    if (!target || !rows.some(row => row.contains(target))) {
      post({ type: 'historyLocated', token });
      return;
    }
    const collapsed = target.closest('.msg-content.collapsed');
    if (collapsed) collapsed.parentElement?.querySelector<HTMLButtonElement>('.history-expand')?.click();
    stick.current = false;
    const frame = requestAnimationFrame(() => {
      // Center the literal text even inside a very long Markdown block. Formatted spans may split the match.
      const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      const nodes: Text[] = [];
      let contents = '';
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        nodes.push(node as Text);
        contents += node.textContent;
      }
      let box = target.getBoundingClientRect();
      let offset = contents.indexOf(hit.match);
      if (offset >= 0) {
        // The first and last characters may be in different emphasis, link or code elements.
        const range = new Range();
        let end = offset + hit.match.length;
        for (const node of nodes) {
          if (offset >= 0 && offset < node.length) range.setStart(node, offset);
          if (end <= node.length) {
            range.setEnd(node, end);
            box = range.getBoundingClientRect();
            break;
          }
          offset -= node.length;
          end -= node.length;
        }
      }
      pane.scrollTop += box.top - pane.getBoundingClientRect().top - Math.max(8, (pane.clientHeight - box.height) / 2);
      stick.current = false;
      target.classList.add('history-located');
      const timer = window.setTimeout(dismissHighlight, 2300);
      clearHighlight = () => {
        clearTimeout(timer);
        target.classList.remove('history-located');
      };
      post({ type: 'historyLocated', token });
    });
    return () => cancelAnimationFrame(frame);
  }, [focus?.token, chat]);
}
