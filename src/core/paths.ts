/** Image files the chat shows as pictures. */
export const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|avif|svg|ico|tiff?|hei[cf]|psd|tga)$/i;
/** Those neither the webview nor VS Code's own viewer can show: ffmpeg makes the thumbnail, the system opens the file. */
export const CONVERTED_IMAGE = /\.(tiff?|hei[cf]|psd|tga)$/i;
/** Files the chat plays. `.ts` is missing on purpose: here it is almost always TypeScript. */
export const VIDEO_FILE = /\.(mp4|m4v|mov|mkv|webm|avi|wmv|flv|mpe?g|m2ts|ogv|3gp|vob)$/i;
const AUDIO_FILE = /\.(mp3|wav|flac|ogg|oga|opus|m4a|aac|wma|aiff?|ac3|mka|ape|amr)$/i;
export const isMedia = (path: string): boolean => VIDEO_FILE.test(path) || AUDIO_FILE.test(path);
const isShown = (path: string): boolean => IMAGE_FILE.test(path) || isMedia(path);

/**
 * A CEO message as the chat shows it. The composer writes attachments at the end of the message, one path in backticks
 * per line: image and media paths become pictures and players, and the lines that carry nothing else leave the text.
 * A media path pasted as Windows copies it, in quotes or as a line of its own, gets a player too.
 */
export function splitAttachments(text: string): { text: string; images: string[]; media: string[] } {
  const images: string[] = [];
  const media: string[] = [];
  const add = (path: string) => {
    const list = IMAGE_FILE.test(path) ? images : isMedia(path) ? media : undefined;
    if (list && !list.includes(path)) list.push(path);
  };
  const lines = text.split('\n');
  for (const line of lines) {
    const whole = line.trim();
    if (ABSOLUTE.test(whole) && mediaPath(whole)) add(whole);
    else for (const [, ticked, quoted] of line.matchAll(/`([^`]+)`|"([^"]+)"/g)) {
      // A line of its own is an attachment, whatever its name looks like.
      if (ticked && (whole === `\`${ticked}\`` || isFileRef(ticked))) add(ticked);
      else if (ABSOLUTE.test(quoted) && mediaPath(quoted)) add(quoted);
    }
  }

  while (lines.length) {
    const last = lines[lines.length - 1].trim();
    const only = /^`([^`]+)`$/.exec(last);
    if (last && !(only && isShown(only[1]))) break;
    lines.pop();
  }
  return { text: lines.join('\n'), images, media };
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

const ABSOLUTE = /^(?:[a-z]:[\\/]|\/(?!\/))/i;

function hasScheme(path: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path);
}

// Names may be in any script (`docs/設計.md`); a reference may point at a line, line:col or a range (`a.ts:12-30`).
const FILE_REF = /^(?:\.{1,2}[\\/]|\/)?[\p{L}\p{N}_@.\-[\]]+(?:[\\/][\p{L}\p{N}_@.\-[\] ]+)*\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+(?::\d+|-\d+)?)?$/u;
const DRIVE_REF = /^[a-z]:[\\/][^<>:"|?*]*\.[a-z][a-z0-9]{0,7}(?::\d+(?::\d+|-\d+)?)?$/i;
// A file or an option with more after it (`tools/a.mjs --fix b.ts`), or a program with a path (`git diff docs/a.png`).
const COMMAND = /\.[a-z][a-z0-9]{0,7},?\s|\s--?[a-z]/i;
const PROGRAM = /^[a-z][\w.-]*\s[^\\/]*[\\/]|^(?:git|node|npm|npx|python3?|py|uv|pip|cp|mv|rm|ls|cat|cd|ffmpeg|ffprobe|magick|curl)\s/;
/** Whether text that ends in a file name is a command or a list rather than one path. */
export const isCommand = (text: string): boolean => COMMAND.test(text) || PROGRAM.test(text);
/** Whether code in a message names one file, to open, or to show when it is a picture or media. */
export const isFileRef = (text: string): boolean =>
  !isCommand(text) && (DRIVE_REF.test(text) || (FILE_REF.test(text) && !/^\d[^\\/]*$/.test(text)) || !!(imagePath(text) ?? mediaPath(text)));

/** Backticks contain literal paths, including spaces and percent signs. */
export const imagePath = (path: string | undefined): string | undefined => localPath(path, (p) => IMAGE_FILE.test(p));
export const mediaPath = (path: string | undefined): string | undefined => localPath(path, isMedia);

function localPath(path: string | undefined, wanted: (path: string) => boolean): string | undefined {
  if (!path || !wanted(path) || hasScheme(path) || /[\x00-\x1f]/.test(path)) return;
  return path.replace(/\\/g, '/').replace(/^(?:\.\/)+(?=[^/])/, '');
}
