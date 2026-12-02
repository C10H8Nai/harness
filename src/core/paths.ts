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
