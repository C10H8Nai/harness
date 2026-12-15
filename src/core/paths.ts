/** Image files the chat shows as pictures. */
export const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp)$/i;

/**
 * A CEO message as the chat shows it. The composer writes attachments at the end of the message, one path in backticks
 * per line: image paths become pictures, and the lines that carry nothing else leave the text.
 */
export function splitAttachments(text: string): { text: string; images: string[] } {
  const images: string[] = [];
  for (const m of text.matchAll(/`([^`\n]+)`/g)) if (IMAGE_FILE.test(m[1]) && !images.includes(m[1])) images.push(m[1]);

  const lines = text.split('\n');
  while (lines.length) {
    const last = lines[lines.length - 1].trim();
    const only = /^`([^`]+)`$/.exec(last);
    if (last && !(only && IMAGE_FILE.test(only[1]))) break;
    lines.pop();
  }
  return { text: lines.join('\n'), images };
}

/** Resolve the file part of a Markdown destination exactly once, for previews, opening and copying. */
export function fileLink(url: string): string | undefined {
  const [path, anchor = ''] = url.split('#');
  if (!path) return;
  let file = path;
  try {
    file = decodeURIComponent(path);
  } catch {
    // Keep a stray percent sign as written.
  }
  if (hasScheme(file)) return;
  const line = /^L(\d+)/.exec(anchor)?.[1];
  return line ? `${file}:${line}` : file;
}

function hasScheme(path: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path);
}

/** Backticks contain literal paths, including spaces and percent signs. */
export function imagePath(path: string | undefined): string | undefined {
  if (!path || !IMAGE_FILE.test(path) || hasScheme(path) || /[\x00-\x1f]/.test(path)) return;
  return path.replace(/\\/g, '/').replace(/^(?:\.\/)+(?=[^/])/, '');
}
