import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, rmSync, type Stats } from 'node:fs';
import { mkdtemp, open, readdir, rm, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { constants, setPriority, tmpdir } from 'node:os';
import { basename, dirname, extname, join, posix, win32 } from 'node:path';
import type { Readable } from 'node:stream';
import { VIDEO_FILE } from './paths';
import type { Logger } from './proc';

/** What a player shows before anything is played. */
export interface MediaLook {
  video: boolean;
  /** Seconds; 0 while unknown. */
  duration: number;
  width?: number;
  height?: number;
  /** A data URL of one frame. */
  poster?: string;
  /** The version of the file: changes whenever it is written again. */
  stamp: string;
  /** There was no ffmpeg to ask, and the film has a sound track VS Code may not decode. */
  maybeSilent?: boolean;
}

export type MediaProblem = 'missing' | 'ffmpeg' | 'broken';

export interface Volume {
  level: number;
  muted: boolean;
}

/** What the user set for each file, the latest last, and the level last set: a file never set starts there. */
export interface Volumes {
  files: [string, Volume][];
  level: number;
}

/** Files whose volume is kept. Each is a path and two values: a few dozen KB at most. */
const KEPT_VOLUMES = 200;

/** One name per file however it is written: on Windows case and slashes don't count. */
export const volumeKey = (file: string, windows = process.platform === 'win32'): string => (windows ? win32.resolve(file).toLowerCase() : posix.resolve(file));

/** Only for a file the user set: the others follow the level set last, even one set after they showed up. */
export const ownVolume = (saved: Volumes | undefined, key: string): Volume | undefined => saved?.files.find(([file]) => file === key)?.[1];

/** `dropped`: the files no longer kept, which a panel has to forget as well. */
export function rememberVolume(saved: Volumes | undefined, key: string, volume: Volume): { saved: Volumes; dropped: string[] } {
  const level = saved?.level ?? 1;
  const before = ownVolume(saved, key)?.level ?? level;
  const files = (saved?.files ?? []).filter(([file]) => file !== key);
  files.push([key, volume]);
  const over = Math.max(0, files.length - KEPT_VOLUMES);
  // Only the slider says how loud the next file should be: muting or unmuting one leaves its level as it was.
  return { saved: { files: files.slice(over), level: volume.level === before ? level : volume.level }, dropped: files.slice(0, over).map(([file]) => file) };
}

/** Where a player gets its data. A live one is converted while it plays and can't seek: it starts over somewhere else. */
export interface MediaSource {
  url: string;
  /** The second of the file the data starts at. */
  start: number;
  live: boolean;
  stamp: string;
}

export interface MediaRequest {
  at: number;
  /** The version `at` belongs to. A newer one plays from its start. */
  stamp: string;
  /** The player still holds its data and only asks whether the file is the same. */
  held?: boolean;
  /** The file as it is failed to play. */
  convert?: boolean;
}

interface Track {
  index: number;
  codec: string;
}

export interface Probe {
  format: string;
  /** Seconds; 0 when the file doesn't say. */
  duration: number;
  /** Bytes. */
  size: number;
  video?: Track & { width: number; height: number };
  audio?: Track;
}

/**
 * How to play a file. The list is what VS Code's own decoder was seen to play (1.150.0): its ffmpeg has few codecs, and
 * `canPlayType` answers for Chromium instead. An MP4 with AAC does open there, but silently.
 * Short files are converted whole, because only a complete file loops without a gap. Big ones would fill the disk, and
 * pictures above full HD take so much longer that only shorter ones are worth the wait.
 */
export function playback({ format, duration, size, video, audio }: Probe, convert = false): 'direct' | 'whole' | 'live' {
  const sound = audio?.codec ?? '';
  const direct = /\bmp4\b/.test(format)
    ? (!video || video.codec === 'h264') && /^(|mp3|flac|pcm_\w+)$/.test(sound)
    : !video && ((format === 'mp3' && sound === 'mp3') || (format === 'flac' && sound === 'flac')
      || (format === 'wav' && /^pcm_/.test(sound)) || (format === 'ogg' && sound === 'vorbis'));
  if (direct && !convert) return 'direct';
  const quick = !video || video.codec === 'h264'
    ? duration <= 600
    : duration * Math.max(1, (video.width * video.height) / (1920 * 1080)) <= 60;
  return size <= 500 * MB && quick ? 'whole' : 'live';
}

const MB = 1024 * 1024;
/** Plays without ffmpeg, judging by the name alone. */
const PLAIN = /\.(mp3|wav|flac|ogg|oga|mp4|m4v|mov)$/i;
const GPU = ['-c:v', 'h264_nvenc', '-preset', 'p3', '-cq', '21'];
const CPU = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21'];
/** Converted files kept at a time, and their bytes together. */
const KEPT = 12;
const KEPT_BYTES = 2048 * MB;
/** A media file can name others to read, over the network too. */
const LOCAL_ONLY = ['-protocol_whitelist', 'file'];
/** Each thread holds frames of its own. Four still convert a 4K film several times faster than it plays. */
const THREADS = ['-threads', '4'];
const TEMP = 'harness-media-';

interface Entry {
  file: string;
  /** Who plays it: a closed panel takes its addresses along. */
  owner: object;
  /** The player's request, unique in its panel. It can be taken back before there is an answer. */
  id: number;
  /** The version to give out; none for a converted copy, which never changes. */
  stamp?: string;
  live?: { probe: Probe; at: number };
  /** Aborted when the player lets go. */
  gone: AbortController;
}

/** A file converted whole, or on its way there. */
interface Copy {
  made: Promise<{ path: string; size: number }>;
  /** Players that can't start before it is done. */
  waiting: number;
  stop: AbortController;
}

/** Plays media files in the panel: serves them on a local port and has ffmpeg convert what VS Code can't decode. */
export class MediaPlayback {
  private server?: Promise<{ server: Server; origin: string }>;
  private readonly entries = new Map<string, Entry>();
  private readonly reading = new Set<ChildProcess>();
  /** Conversions told to stop that haven't ended yet. */
  private readonly ending = new Set<Promise<unknown>>();
  private readonly copies = new Map<string, Copy>();
  private temp?: Promise<string>;
  private folder?: string;
  private looking: Promise<unknown> = Promise.resolve();
  private files = 0;
  private encoder = GPU;

  constructor(private readonly ffmpeg: () => string, private readonly log: Logger) {}

  /** One at a time: opening a chat full of players must not start a crowd of processes. */
  look(file: string): Promise<MediaLook | MediaProblem> {
    const next = this.looking.then(() => this.lookAt(file));
    this.looking = next.catch(() => undefined);
    return next;
  }

  private async lookAt(file: string): Promise<MediaLook | MediaProblem> {
    const stamp = await stampOf(file);
    if (!stamp) return 'missing';
    const probe = await this.probe(file);
    if (probe === 'ffmpeg' && PLAIN.test(file)) {
      const video = VIDEO_FILE.test(file);
      return { video, duration: 0, stamp, ...(video && (await hasSoundTrack(file)) && { maybeSilent: true }) };
    }
    if (typeof probe === 'string') return probe;
    const { video, duration } = probe;
    if (!video) return { video: false, duration, stamp };
    // Films often open on black, so look a little further in.
    const frame = await this.picture(['-ss', String(Math.min(3, duration / 10)), '-i', file, '-map', `0:${video.index}`,
      '-vf', 'scale=w=640:h=640:force_original_aspect_ratio=decrease', '-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p', '-q:v', '4']);
    return {
      video: true, duration, width: video.width, height: video.height, stamp,
      ...(frame && { poster: `data:image/jpeg;base64,${frame.toString('base64')}` }),
    };
  }

  /** Nothing when the player let go before there was an answer. */
  async open(owner: object, id: number, file: string, request: MediaRequest): Promise<MediaSource | MediaProblem | 'same' | undefined> {
    // Addresses can't be guessed, so nothing else on this computer can read files through the port.
    const token = randomBytes(24).toString('base64url');
    const entry: Entry = { owner, id, file, gone: new AbortController() };
    this.entries.set(token, entry);
    let answer: Omit<MediaSource, 'url'> | MediaProblem | 'same';
    try {
      answer = await this.prepare(entry, request);
      if (typeof answer === 'object') return { ...answer, url: `${(await (this.server ??= this.listen())).origin}/${token}` };
    } catch (e) {
      if (!entry.gone.signal.aborted) this.log.error(`media ${file}: ${String(e)}`);
      answer = 'broken';
    }
    this.entries.delete(token);
    return entry.gone.signal.aborted ? undefined : answer;
  }

  private async prepare(entry: Entry, { at, stamp: known, held, convert }: MediaRequest): Promise<Omit<MediaSource, 'url'> | MediaProblem | 'same'> {
    const { file } = entry;
    const stamp = await stampOf(file);
    if (!stamp) return 'missing';
    if (held && stamp === known) return 'same';
    const probe = await this.probe(file);
    const plain = probe === 'ffmpeg' && PLAIN.test(file) && !convert;
    if (typeof probe === 'string' && !plain) return probe;
    const how = typeof probe === 'string' ? 'direct' : playback(probe, convert);
    const start = how === 'live' && stamp === known ? at : 0;
    if (how === 'direct') entry.stamp = stamp;
    else if (how === 'live') entry.live = { probe: probe as Probe, at: start };
    else entry.file = await this.whole(entry, `${file}|${stamp}`, probe as Probe);
    return { start, live: how === 'live', stamp };
  }

  /** The player let go of what it asked for, ready or not, or, without an id, its panel is gone. */
  close(owner: object, id?: number): void {
    for (const [token, entry] of this.entries) {
      if (entry.owner !== owner || (id !== undefined && entry.id !== id)) continue;
      this.entries.delete(token);
      entry.gone.abort();
    }
  }

  /** A still picture the webview can't decode, as PNG. */
  still(file: string): Promise<Buffer | undefined> {
    return this.picture(['-i', file, '-c:v', 'png']);
  }

  /** Everything that can't wait happens at once: a closing window may not give the rest any time. */
  async dispose(): Promise<void> {
    for (const entry of this.entries.values()) entry.gone.abort();
    this.entries.clear();
    for (const child of this.reading) child.kill();
    void this.server?.then(({ server }) => {
      server.close();
      server.closeAllConnections();
    }, () => undefined);
    const folder = this.folder;
    if (!folder) return;
    try {
      rmSync(folder, { recursive: true, force: true });
    } catch {
      // A conversion still holds its file. Without time for this, the next start removes the folder.
      await Promise.all(this.ending);
      await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // ---- ffmpeg ----

  /** ffprobe comes with ffmpeg, in the same folder and under the same kind of name. */
  private get ffprobe(): string {
    const ffmpeg = this.ffmpeg();
    const name = `ffprobe${extname(ffmpeg).toLowerCase() === '.exe' ? '.exe' : ''}`;
    return basename(ffmpeg) === ffmpeg ? name : join(dirname(ffmpeg), name);
  }

  private async probe(file: string): Promise<Probe | 'ffmpeg' | 'broken'> {
    let out: string;
    try {
      out = (await this.read(this.ffprobe, ['-v', 'error', ...LOCAL_ONLY, '-show_streams', '-show_format', '-of', 'json', file])).toString();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'EACCES' ? 'ffmpeg' : 'broken';
    }
    const { streams = [], format = {} } = JSON.parse(out) as {
      streams?: { index: number; codec_type: string; codec_name?: string; width?: number; height?: number; disposition?: { attached_pic?: number } }[];
      format?: { format_name?: string; duration?: string; size?: string };
    };
    const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
    const audio = streams.find((s) => s.codec_type === 'audio');
    if (!video && !audio) return 'broken';
    return {
      format: format.format_name ?? '',
      duration: Number(format.duration) || 0,
      size: Number(format.size) || 0,
      ...(video && { video: { index: video.index, codec: video.codec_name ?? '', width: video.width ?? 0, height: video.height ?? 0 } }),
      ...(audio && { audio: { index: audio.index, codec: audio.codec_name ?? '' } }),
    };
  }

  private picture(args: string[]): Promise<Buffer | undefined> {
    return this.read(this.ffmpeg(), ['-v', 'error', ...LOCAL_ONLY, ...THREADS, ...args, '-frames:v', '1', '-f', 'image2pipe', 'pipe:1'])
      .then((data) => (data.length ? data : undefined), () => undefined);
  }

  private read(tool: string, args: string[]): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const child = execFile(tool, args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 30_000, windowsHide: true },
        (error, stdout) => (error ? reject(error) : resolve(stdout)));
      this.reading.add(child);
      child.on('close', () => this.reading.delete(child));
      yieldToOthers(child);
    });
  }

  /**
   * Runs a conversion to its end, or until `stop`. A stopped ffmpeg is asked to finish by itself instead of being killed
   * in the middle of its work, and the next one waits for that: jumping around in a film must not pile them up.
   */
  private async convert(file: string, probe: Probe, at: number, output: string[], stop: AbortSignal, started?: (out: Readable) => void): Promise<void> {
    while (this.ending.size) await Promise.all(this.ending);
    stop.throwIfAborted();
    const { video, audio } = probe;
    const { encoder } = this;
    // Copied video can only start at a keyframe, seconds away from the time asked for.
    const copy = video?.codec === 'h264' && !at;
    const child = spawn(this.ffmpeg(), [
      '-v', 'error', '-y', ...LOCAL_ONLY, ...THREADS, ...(at ? ['-ss', String(at)] : []), '-i', file,
      ...(video ? ['-map', `0:${video.index}`] : []),
      ...(copy ? ['-c:v', 'copy'] : []),
      ...(video && !copy ? [...encoder, ...THREADS, '-g', '48', '-pix_fmt', 'yuv420p', '-vf',
        "scale=w='min(1920,iw)':h='min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"] : []),
      // FLAC keeps the exact length. MP3 pads both ends, which is heard when a short clip loops.
      ...(audio ? ['-map', `0:${audio.index}`, '-c:a', 'flac', '-sample_fmt', 's16', '-strict', '-2'] : []),
      ...output,
    ], { windowsHide: true });
    yieldToOthers(child);
    let error = '';
    child.stderr.on('data', (d: Buffer) => { error = (error + d).slice(-2000); });
    child.stdin.on('error', () => undefined);
    const ended = new Promise<number | null>((resolve) => {
      child.on('error', (e) => { error = String(e); resolve(null); });
      child.on('close', resolve);
    });
    const end = () => {
      this.ending.add(ended);
      // It reads the key only while its output is taken.
      child.stdout.unpipe();
      child.stdout.resume();
      child.stdin.end('q');
      const stuck = setTimeout(() => child.kill(), 5000);
      void ended.then(() => {
        clearTimeout(stuck);
        this.ending.delete(ended);
      });
    };
    stop.addEventListener('abort', end, { once: true });
    let sent = false;
    child.stdout.once('data', () => { sent = true; });
    started?.(child.stdout);
    const code = await ended;
    stop.removeEventListener('abort', end);
    stop.throwIfAborted();
    if (code === 0) return;
    if (encoder === GPU && error.includes('nvenc')) {
      // No such encoder, or no memory left on the card for one. From now on the processor does it.
      this.encoder = CPU;
      if (!sent) return this.convert(file, probe, at, output, stop, started);
    }
    throw new Error(error.trim() || `ffmpeg ended with ${code}`);
  }

  private async whole({ file, gone }: Entry, key: string, probe: Probe): Promise<string> {
    gone.signal.throwIfAborted();
    const copy = this.copies.get(key) ?? this.makeCopy(file, key, probe);
    copy.waiting++;
    const leave = () => {
      if (--copy.waiting) return;
      this.copies.delete(key);
      copy.stop.abort();
    };
    gone.signal.addEventListener('abort', leave, { once: true });
    try {
      return (await copy.made).path;
    } finally {
      gone.signal.removeEventListener('abort', leave);
    }
  }

  private makeCopy(file: string, key: string, probe: Probe): Copy {
    const stop = new AbortController();
    const made = (async () => {
      const path = join(this.folder = await (this.temp ??= tempFolder()), `${++this.files}.mp4`);
      try {
        await this.convert(file, probe, 0, ['-movflags', '+faststart', path], stop.signal);
      } catch (e) {
        await rm(path, { force: true }).catch(() => undefined);
        throw e;
      }
      return { path, size: (await stat(path)).size };
    })();
    const copy: Copy = { made, waiting: 0, stop };
    this.copies.set(key, copy);
    made.then(() => this.trim(), () => { if (this.copies.get(key) === copy) this.copies.delete(key); });
    return copy;
  }

  /** Drops the oldest conversions; the newest always stays. */
  private async trim(): Promise<void> {
    const done = await Promise.all([...this.copies].map(async ([key, { made }]) => ({ key, ...(await made.catch(() => ({ path: '', size: 0 }))) })));
    let total = done.reduce((sum, { size }) => sum + size, 0);
    for (let left = done.length; left > 1 && (left > KEPT || total > KEPT_BYTES); left--) {
      const { key, path, size } = done[done.length - left];
      total -= size;
      if (path && this.copies.delete(key)) void rm(path, { force: true }).catch(() => undefined);
    }
  }

  // ---- The local server ----

  private listen(): Promise<{ server: Server; origin: string }> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.serve(req, res).catch((e) => {
          this.log.error(`media: ${String(e)}`);
          if (res.headersSent) res.destroy();
          else res.writeHead(500).end();
        });
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.unref();
        resolve({ server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
      });
    });
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const entry = this.entries.get((req.url ?? '').slice(1));
    if (!entry || req.method !== 'GET') return void res.writeHead(404).end();
    // The panel draws the last frame of a released video on a canvas, which needs permission from the origin.
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (entry.live) return this.serveLive(res, entry.file, entry.live, entry.gone.signal);
    const info = await stat(entry.file).catch(() => undefined);
    // Parts of two versions don't make a file.
    if (!info?.isFile() || (entry.stamp && entry.stamp !== version(info))) return void res.writeHead(404).end();
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = Math.min(range?.[2] ? Number(range[2]) : Infinity, info.size - 1);
    if (range && start > end) return void res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end();
    res.writeHead(range ? 206 : 200, {
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      ...(range && { 'Content-Range': `bytes ${start}-${end}/${info.size}` }),
    });
    if (!info.size) return void res.end();
    const data = createReadStream(entry.file, { start, end });
    data.on('error', () => res.destroy());
    res.on('close', () => data.destroy());
    data.pipe(res);
  }

  /** The conversion lasts as long as someone reads it. */
  private async serveLive(res: ServerResponse, file: string, { probe, at }: NonNullable<Entry['live']>, gone: AbortSignal): Promise<void> {
    const stop = new AbortController();
    const end = () => stop.abort();
    res.on('close', end);
    gone.addEventListener('abort', end, { once: true });
    try {
      await this.convert(file, probe, at, [
        // ffmpeg patches a fragment's length in afterwards, which fails in a pipe once its index outgrows the 32 KB
        // buffer. Cutting by time keeps it small, however far apart the keyframes are.
        '-movflags', `${probe.video ? 'frag_keyframe+' : ''}empty_moov+default_base_moof`, '-frag_duration', '1000000', '-f', 'mp4', 'pipe:1',
      ], stop.signal, (out) => {
        out.once('data', () => { if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'video/mp4' }); });
        out.pipe(res, { end: false });
      });
      res.end();
    } catch (e) {
      if (!stop.signal.aborted) throw e;
      res.destroy();
    }
  }
}

/** Someone may be generating pictures or playing a game meanwhile. */
function yieldToOthers(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // It has finished already.
  }
}

/** Whether an MP4 or MOV has a sound track, read from its index without ffmpeg. */
async function hasSoundTrack(file: string): Promise<boolean> {
  const data = await open(file).catch(() => undefined);
  try {
    const head = Buffer.alloc(16);
    for (let at = 0; data && (await data.read(head, 0, 16, at)).bytesRead >= 8;) {
      const short = head.readUInt32BE(0);
      const size = short === 1 ? Number(head.readBigUInt64BE(8)) : short;
      if (head.toString('latin1', 4, 8) === 'moov') {
        const index = Buffer.alloc(Math.min(size, 64 * MB));
        await data.read(index, 0, index.length, at);
        return index.includes('soun');
      }
      if (size < 8) break;
      at += size;
    }
    return false;
  } finally {
    await data?.close();
  }
}

async function stampOf(file: string): Promise<string | undefined> {
  const info = await stat(file).catch(() => undefined);
  return info?.isFile() ? version(info) : undefined;
}

const version = ({ mtimeMs, size }: Stats): string => `${mtimeMs}-${size}`;

/** A folder for this process; those left behind by a crash go first. */
async function tempFolder(): Promise<string> {
  for (const name of await readdir(tmpdir())) {
    const pid = name.startsWith(TEMP) && Number(name.slice(TEMP.length).split('-')[0]);
    if (pid && !alive(pid)) await rm(join(tmpdir(), name), { recursive: true, force: true }).catch(() => undefined);
  }
  return mkdtemp(join(tmpdir(), `${TEMP}${process.pid}-`));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
