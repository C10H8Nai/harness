import { fileLink, imagePath, mediaPath } from '../../core/paths';
import { markdown as md } from '../replyImages';
import { memo, useMemo, type MouseEvent } from 'react';
import { t } from '../../i18n';
import { post } from '../vscode';

const escape = md.utils.escapeHtml;
/** What the webview's context menu passes to "Copy Link" (`harness.copyLink`); `webviewSection` shows the item. */
const linkContext = (link: string, linkKind: 'link' | 'file') => JSON.stringify({ webviewSection: 'link', link, linkKind });

md.renderer.rules.link_open = (tokens, idx, options, _env, self) => {
  const href = tokens[idx].attrGet('href');
  if (href) tokens[idx].attrSet('data-vscode-context', linkContext(href, 'link'));
  return self.renderToken(tokens, idx, options);
};

// Names may be in any script (`docs/設計.md`); a reference may point at a line, line:col or a range (`a.ts:12-30`).
const FILE_REF = /^(?:\.{1,2}\/|\/)?[\p{L}\p{N}_@.\-[\]]+(?:\/[\p{L}\p{N}_@.\-[\]]+)*\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+(?::\d+|-\d+)?)?$/u;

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

md.renderer.rules.code_inline = (tokens, idx) => {
  const content = tokens[idx].content;
  if ((FILE_REF.test(content) && !/^\d/.test(content)) || imagePath(content) || mediaPath(content)) {
    return `<code class="file-ref" data-path="${escape(content)}" data-vscode-context="${escape(linkContext(content, 'file'))}" title="${escape(t().openFile)}">${escape(content)}</code>`;
  }
  return `<code>${escape(content)}</code>`;
};

/** Agent output rendered as markdown; file references and links route through the extension host. */
export const Markdown = memo(function Markdown({ text, part }: { text: string; part?: number }) {
  const html = useMemo(() => md.render(text), [text]);
  return <div className="markdown" data-part={part} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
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
