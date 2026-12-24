import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { MediaLook, MediaProblem, MediaSource } from '../../core/media';
import { t } from '../../i18n';
import { closeMedia, letGo, lookMedia, openMedia, setVolume, takeOver, useMediaLook, useVolume } from '../media';
import { cx } from '../util';
import { post } from '../vscode';

/** How long a paused player keeps ffmpeg waiting for it. */
const IDLE_MS = 60_000;

/** Plays a file named in a message. `missing` stands in for a file that isn't there. */
export function MediaPlayer({ path, missing, onPlay }: { path: string; missing?: ReactNode; onPlay?: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const near = useNear(box);
  const { look, file = path } = useMediaLook(path, near) ?? {};
  return (
    <div className="media-slot" ref={box}>
      {look === undefined ? null : look === 'missing' ? missing : typeof look === 'string' ? (
        <div className="media-player">
          <Name path={file} />
          <Problem path={file} problem={look} />
        </div>
      ) : (
        <Player key={file} path={file} look={look} onLook={() => lookMedia(path)} onPlay={onPlay} />
      )}
    </div>
  );
}

function useNear(box: { current: HTMLElement | null }): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const target = box.current!;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      setNear(true);
      observer.disconnect();
    }, { root: target.closest('.messages'), rootMargin: '320px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [box]);
  return near;
}

const Name = ({ path }: { path: string }) => (
  <div className="media-name" title={path}>{path.split(/[\\/]/).pop()}</div>
);

function Problem({ path, problem }: { path: string; problem: MediaProblem }) {
  const s = t().message.media;
  return (
    <div className="media-note" role="status">
      <span>{problem === 'ffmpeg' ? s.ffmpeg : problem === 'missing' ? t().host.fileNotFound(path) : s.broken}</span>
      {problem !== 'missing' && (
        <button className="link-button" onClick={() => post({ type: 'openFile', path, exact: true })}>{s.openOutside}</button>
      )}
    </div>
  );
}

/** `path`: the file it is for. `onLook`: read it again, by the path the message has. */
function Player({ path, look, onLook, onPlay }: { path: string; look: MediaLook; onLook: () => void; onPlay?: () => void }) {
  const s = t().message.media;
  const volume = useVolume(path);
  const element = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [time, setTime] = useState(0);
  const [played, setPlayed] = useState<number>();
  const length = played ?? look.duration;
  const [drag, setDrag] = useState<number>();
  const [loop, setLoop] = useState(false);
  const [still, setStill] = useState<string>();
  const [problem, setProblem] = useState<MediaProblem>();
  const [silent, setSilent] = useState(false);
  // What the element plays, if anything, and the second to go on from when it holds nothing.
  const source = useRef<MediaSource & { id: number }>();
  const at = useRef(0);
  // The request without an answer yet.
  const asked = useRef<number>();
  const converted = useRef(false);
  // The version of the file all of this belongs to.
  const version = useRef(look.stamp);
  const idle = useRef<ReturnType<typeof setTimeout>>();

  const position = () => (source.current ? source.current.start + (element.current?.currentTime ?? 0) : at.current);

  const cancel = () => {
    if (asked.current) closeMedia(asked.current);
    asked.current = undefined;
  };

  /** Lets go of the data, which ends ffmpeg, and leaves the last frame on screen. */
  const drop = () => {
    const el = element.current;
    if (source.current) {
      const frame = el && lastFrame(el);
      if (frame) setStill(frame);
      closeMedia(source.current.id);
    }
    source.current = undefined;
    el?.removeAttribute('src');
    el?.load();
  };

  const release = (to = position()) => {
    cancel();
    clearTimeout(idle.current);
    at.current = to;
    setTime(to);
    drop();
    setPlaying(false);
    setBusy(false);
  };
  const self = useRef({ release });
  self.current.release = () => release();

  const renew = (stamp: string) => {
    version.current = stamp;
    converted.current = false;
    setStill(undefined);
    setPlayed(undefined);
    setProblem(undefined);
    setSilent(false);
  };

  // The file was written again: what this player showed is out of date, unless it is being watched.
  useEffect(() => {
    if (look.stamp === version.current || playing || busy) return;
    release(0);
    renew(look.stamp);
  }, [look.stamp, playing, busy]);

  /** `held`: only paused, so its data still serves as long as the file is the same. */
  const play = async (from: number, held = false) => {
    const el = element.current!;
    // Loading the element within the click lets it play later, when the browser no longer counts the click.
    if (!held) {
      release(from);
      setBusy(true);
    }
    takeOver(self.current);
    clearTimeout(idle.current);
    setProblem(undefined);
    cancel();
    const { id, answer } = openMedia(path, { at: from, stamp: version.current, held, convert: converted.current });
    asked.current = id;
    const got = await answer;
    asked.current = undefined;
    if (typeof got === 'object') {
      const same = got.stamp === version.current;
      if (held) drop();
      if (!same) {
        renew(got.stamp);
        if (look.stamp !== got.stamp) onLook();
      }
      setBusy(true);
      source.current = { ...got, id };
      el.src = got.url;
      if (!got.live && same && from) el.currentTime = from;
    } else if (got !== 'same') {
      release(from);
      setProblem(got);
      return;
    }
    await el.play().catch(() => undefined);
  };

  const toggle = () => {
    if (busy) return release();
    if (playing) return element.current!.pause();
    onPlay?.();
    void play(position(), !!source.current);
  };

  const seek = (to: number) => {
    if (source.current && !source.current.live) {
      setTime(to);
      element.current!.currentTime = to;
    } else if (playing || busy) void play(to);
    else release(to);
  };

  useEffect(() => {
    const el = element.current!;
    el.volume = volume.level;
    el.muted = volume.muted;
  }, [volume.level, volume.muted]);

  // A live source can't go back to its start: there the end is handled below.
  useEffect(() => {
    element.current!.loop = loop && !source.current?.live;
  });

  // React removes the element, but its connection would stay open until it is collected.
  useEffect(() => {
    const el = element.current!;
    const player = self.current;
    return () => {
      cancel();
      clearTimeout(idle.current);
      if (source.current) closeMedia(source.current.id);
      source.current = undefined;
      el.removeAttribute('src');
      el.load();
      letGo(player);
    };
  }, []);

  /** Whether the sound track of a file played as it is turned out to be one VS Code can't decode. */
  const listen = () => {
    const el = element.current! as HTMLVideoElement & { webkitAudioDecodedByteCount?: number };
    // Decoding may lag a moment behind the start, and a clip can be over within a second.
    if (look.maybeSilent && el.currentTime > Math.min(1, el.duration / 2)) setSilent(el.webkitAudioDecodedByteCount === 0);
  };

  const events = {
    onPlaying: () => { clearTimeout(idle.current); setBusy(false); setPlaying(true); },
    onWaiting: () => setBusy(true),
    onPause: () => {
      setPlaying(false);
      if (source.current?.live) idle.current = setTimeout(() => release(), IDLE_MS);
    },
    onTimeUpdate: () => {
      if (!source.current) return;
      setTime(position());
      listen();
    },
    onDurationChange: () => {
      const { duration } = element.current!;
      if (source.current && !source.current.live && Number.isFinite(duration)) setPlayed(duration);
    },
    onEnded: () => {
      // A whole file loops by itself and never ends.
      if (loop) return void play(0);
      listen();
      release(0);
      setTime(length);
    },
    onError: () => {
      if (!source.current) return;
      const from = position();
      // Written again while it was paused: nobody asked to play yet.
      if (!playing && !busy) return release(from);
      const retry = !source.current.live && !converted.current;
      converted.current = true;
      if (retry) return void play(from);
      release(from);
      setProblem('broken');
    },
  };

  const shown = drag ?? time;
  const ratio = look.width && look.height ? look.width / look.height : 16 / 9;
  const Element = look.video ? 'video' : 'audio';
  const media = (
    <Element ref={element} poster={look.video ? still ?? look.poster : undefined} crossOrigin="anonymous" preload="auto" playsInline {...events} />
  );
  return (
    <div className={cx('media-player', look.video && 'video', playing && 'playing')} style={{ '--ratio': ratio } as CSSProperties}>
      {look.video ? (
        <div className="media-screen" onClick={toggle}>
          {media}
          {busy ? <i className="codicon codicon-loading codicon-modifier-spin" /> : !playing && <i className="codicon codicon-play" />}
        </div>
      ) : media}
      <Name path={path} />
      <div className="media-controls">
        <button className="icon-button media-toggle" title={busy ? s.converting : playing ? s.pause : s.play} aria-label={playing ? s.pause : s.play} onClick={toggle}>
          <i className={cx('codicon', busy ? 'codicon-loading codicon-modifier-spin' : playing ? 'codicon-debug-pause' : 'codicon-play')} />
        </button>
        <input
          className="media-seek"
          type="range"
          min={0}
          max={length || 1}
          step="any"
          value={Math.min(shown, length || 1)}
          disabled={!length}
          aria-label={s.position}
          aria-valuetext={clock(shown)}
          onChange={(e) => {
            const to = Number(e.target.value);
            // A converted stream starts over at every jump, so it waits for the mouse to let go.
            if (source.current?.live || !source.current) setDrag(to);
            else seek(to);
          }}
          onPointerUp={() => settle()}
          onKeyUp={() => settle()}
          onBlur={() => settle()}
        />
        <span className="media-time">{clock(shown)}{length > 0 && ` / ${clock(length)}`}</span>
        <button className={cx('icon-button media-loop', loop && 'on')} title={s.loop} aria-label={s.loop} aria-pressed={loop} onClick={() => setLoop((v) => !v)}>
          <i className="codicon codicon-sync" />
        </button>
        <button className="icon-button media-mute" title={s.mute} aria-label={s.mute} aria-pressed={volume.muted} onClick={() => setVolume(path, { ...volume, muted: !volume.muted })}>
          <i className={cx('codicon', volume.muted || !volume.level ? 'codicon-mute' : 'codicon-unmute')} />
        </button>
        <input
          className="media-volume"
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={volume.muted ? 0 : volume.level}
          aria-label={s.volume}
          onChange={(e) => setVolume(path, { level: Number(e.target.value), muted: false })}
        />
        <button className="icon-button" title={s.openOutside} aria-label={s.openOutside} onClick={() => post({ type: 'openFile', path, exact: true })}>
          <i className="codicon codicon-link-external" />
        </button>
      </div>
      {problem && <Problem path={path} problem={problem} />}
      {silent && !volume.muted && <div className="media-note" role="status">{s.silent}</div>}
    </div>
  );

  function settle() {
    if (drag === undefined) return;
    setDrag(undefined);
    seek(drag);
  }
}

function lastFrame(el: HTMLVideoElement): string | undefined {
  if (!el.videoWidth) return undefined;
  const canvas = document.createElement('canvas');
  canvas.width = Math.min(960, el.videoWidth);
  canvas.height = Math.round((canvas.width * el.videoHeight) / el.videoWidth);
  canvas.getContext('2d')?.drawImage(el, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.85);
}

/** 75.4 → "1:15"; hours only when there are any. */
function clock(seconds: number): string {
  const all = Math.floor(seconds);
  const pad = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(all / 3600);
  const m = Math.floor(all / 60) % 60;
  return h ? `${h}:${pad(m)}:${pad(all % 60)}` : `${m}:${pad(all % 60)}`;
}
