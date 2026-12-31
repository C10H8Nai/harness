import { chatLinks } from '../../core/chatLabel';
import { fileLink, isFileRef } from '../../core/paths';
import { markdown as md } from '../replyImages';
import { memo, useContext, useEffect, useMemo, type KeyboardEvent, type MouseEvent } from 'react';
import { t } from '../../i18n';
import type { ChatNames } from '../../protocol';
import { chatFace, chatStyle } from '../chatChip';
import { ChatLinks, chatNumbersIn } from '../chatLinks';
import { post } from '../vscode';

const escape = md.utils.escapeHtml;
/** What the webview's context menu passes to "Copy Link" (`harness.copyLink`); `webviewSection` shows the item. */
const linkContext = (link: string, linkKind: 'link' | 'file') => JSON.stringify({ webviewSection: 'link', link, linkKind });

md.renderer.rules.link_open = (tokens, idx, options, _env, self) => {
  const href = tokens[idx].attrGet('href');
  if (href) tokens[idx].attrSet('data-vscode-context', linkContext(href, 'link'));
  return self.renderToken(tokens, idx, options);
};

// Keep destinations clickable without letting reply text embed remote images or broken local URLs.
md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const href = token.attrGet('src') ?? '';
  const label = self.renderInlineAsText(token.children ?? [], options, env) || href;
  const title = token.attrGet('title');
  const tooltip = title ? ` title="${escape(title)}"` : '';
  return `<a href="${escape(href)}"${tooltip} data-vscode-context="${escape(linkContext(href, 'link'))}">${escape(label)}</a>`;
};

md.renderer.rules.fence = (tokens, idx) => {
  const token = tokens[idx];
  const lang = token.info.trim().split(/\s+/)[0] ?? '';
  return (
    `<div class="codeblock"><div class="codeblock-head"><span>${escape(lang)}</span>` +
    `<button class="codeblock-copy" data-code="${escape(token.content)}" title="${escape(t().copy)}"><i class="codicon codicon-copy"></i></button></div>` +
    `<pre><code>${escape(token.content)}</code></pre></div>`
  );
};

/** Inside a link the link says where to go, and what to copy. */
const inLink = (tokens: { type: string }[], idx: number) =>
  tokens.slice(0, idx).reduce((open, { type }) => (type === 'link_open' ? true : type === 'link_close' ? false : open), false);

interface Env { chats?: { names: ChatNames; current?: number; chips: boolean } }
const chatAnchor = (number: number, look: string) => `<a class="${look}" role="link" tabindex="0" data-chat="${number}"`;

// In the user's own message such a chat is a chip, as in the input (P01S36 D5). Its name is taken before anything in it is
// read as Markdown: it may hold code, bold text or an address.
md.inline.ruler.before('text', 'chat', (state, silent) => {
  const { chats } = state.env as Env;
  // Counted by markdown-it's own rules, though its types leave it out.
  if (!chats?.chips || (state as { linkLevel?: number }).linkLevel || state.src[state.pos] !== '#') return false;
  const hit = chatLinks(state.src.slice(state.pos, state.posMax), chats.names, chats.current)[0];
  if (hit?.start !== 0) return false;
  if (!silent) {
    const token = state.push('chat', '', 0);
    token.content = state.src.slice(state.pos, state.pos + hit.end);
    token.meta = hit.number;
  }
  state.pos += hit.end;
  return true;
});
md.renderer.rules.chat = (tokens, idx) => {
  const { content, meta: number } = tokens[idx];
  return `${chatAnchor(number, 'chip')} style="${chatStyle(number)}" title="${escape(content)}">${chatFace(number, content.slice(`#${number} `.length))}</a>`;
};

// A chat named by its number and name goes to it (P01S34 D5). Only a member's reply comes with names to match.
md.renderer.rules.text = (tokens, idx, _options, env: Env | undefined) => {
  const { content } = tokens[idx];
  if (!env?.chats || env.chats.chips || inLink(tokens, idx)) return escape(content);
  let html = '';
  let at = 0;
  for (const { start, end, number } of chatLinks(content, env.chats.names, env.chats.current)) {
    const tag = `#${number}`;
    html +=
      `${escape(content.slice(at, start))}${chatAnchor(number, 'chat-link')}>` +
      `<span class="chat-number" style="${chatStyle(number)}">${tag}</span> ` +
      `<span class="chat-link-name">${escape(content.slice(start + tag.length + 1, end))}</span></a>`;
    at = end;
  }
  return html + escape(content.slice(at));
};

md.renderer.rules.code_inline = (tokens, idx) => {
  const content = tokens[idx].content;
  if (!inLink(tokens, idx) && isFileRef(content)) {
    return `<code class="file-ref" data-path="${escape(content)}" data-vscode-context="${escape(linkContext(content, 'file'))}" title="${escape(t().openFile)}">${escape(content)}</code>`;
  }
  return `<code>${escape(content)}</code>`;
};

/** Agent output rendered as markdown; file references and links route through the extension host. `chats`: other chats it names are links, or chips in the user's own message. */
export const Markdown = memo(function Markdown({ text, part, chats }: { text: string; part?: number; chats?: boolean | 'chips' }) {
  const links = useContext(ChatLinks);
  const numbers = useMemo(() => (chats ? chatNumbersIn(text) : []), [text, chats]);
  useEffect(() => links?.look(numbers), [numbers, links?.look]);
  // As text, so that only a name this reply uses renders it again.
  const names = JSON.stringify(Object.fromEntries(numbers.flatMap((n) => (links?.names[n] ? [[n, links.names[n]]] : []))));
  const current = links?.current;
  const html = useMemo(() => md.render(text, names === '{}' ? {} : { chats: { names: JSON.parse(names), current, chips: chats === 'chips' } }), [text, names, current, chats]);
  const open = (e: MouseEvent | KeyboardEvent) => {
    const chat = (e.target as HTMLElement).closest<HTMLElement>('[data-chat]');
    if (chat) links?.open(Number(chat.dataset.chat));
    return !!chat;
  };
  return (
    <div
      className="markdown"
      data-part={part}
      onClick={(e) => open(e) || onClick(e)}
      onKeyDown={(e) => e.key === 'Enter' && open(e)}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

function onClick(e: MouseEvent<HTMLDivElement>) {
  const target = e.target as HTMLElement;
  // A link decides by where it goes, even when its text names a file.
  const link = target.closest<HTMLAnchorElement>('a[href]');
  if (link) {
    // VS Code opens web and mail addresses from the panel itself, asking first for sites not trusted: opening them
    // here as well opened them twice, before the question was answered. Only links to files are left to the extension.
    if (fileLink(link.getAttribute('href')!)) {
      e.preventDefault();
      post({ type: 'openLink', url: link.getAttribute('href')! });
    }
    return;
  }
  const file = target.closest<HTMLElement>('[data-path]');
  if (file) {
    e.preventDefault();
    post({ type: 'openFile', path: file.dataset.path! });
    return;
  }
  const copy = target.closest<HTMLButtonElement>('.codeblock-copy');
  if (copy) {
    post({ type: 'copy', text: copy.dataset.code ?? '' });
    copy.classList.add('done');
    setTimeout(() => copy.classList.remove('done'), 1200);
    return;
  }
}
