import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  agentName,
  defaultName,
  initials,
  lookOf,
  nameProblem,
  tagProblem,
  titleProblem,
  USER_TAG,
  NAME_MAX,
  type LookChange,
  type LookOwner,
  type Looks,
  type NameProblem,
} from "../../core/appearance";
import type { AgentView, Prefs } from "../../core/types";
import { t } from "../../i18n";
import { AGENT_SHORT, cx } from "../util";
import { post } from "../vscode";

/** Colors the CEO can give an agent, after its own. */
const PALETTE = [
  "#c586c0",
  "#e5c07b",
  "#e06c75",
  "#56b6c2",
  "#8b8bff",
  "#9ccc65",
];
/**
 * The built-in agents' own colors (styles.css --c-claude, --c-codex, --c-gemini). Agents don't get each other's, so
 * they stay apart in the chat; the user may take any of them.
 */
const AGENT_COLORS = ["#d97757", "#10a37f", "#4c8df6"];

/** A face inside `.avatar`: the CEO's picture, or initials on the color (the user without a name: a person icon). */
export function AvatarFace({ agent }: { agent: LookOwner }) {
  const { avatar } = lookOf(agent);
  if (avatar)
    return <img className="avatar-img" src={avatar} alt="" draggable={false} />;
  const text = initials(agent, agent === "user" ? "" : AGENT_SHORT[agent]);
  return text ? <>{text}</> : <i className="codicon codicon-account" />;
}

/** The CEO's colors as CSS: every `.agent-<id>` element picks its color from `--agent`. */
export function LookStyles({ looks }: { looks?: Looks }) {
  const css = Object.entries(looks ?? {})
    .filter(([, look]) => look?.color)
    .map(([id, look]) => `.agent-${id}{--agent:${look!.color}}`)
    .join("");
  return css ? <style>{css}</style> : null;
}

/** Game-style character settings: one card per agent, changes apply at once. */
export function LooksDialog({
  agents,
  prefs,
  onClose,
}: {
  agents: AgentView[];
  prefs: Prefs;
  onClose: () => void;
}) {
  const s = t().looks;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) =>
      e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // A member just added shows at the end of the row: scroll it into view.
  const cards = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const count = useRef(agents.length);
  // The members' scroll bar (when they don't fit) takes height the user's card doesn't have: the same is left under
  // the user's card, so every card ends at one line. Measured, since the bar comes and goes with the width.
  useLayoutEffect(() => {
    const el = row.current;
    const box = cards.current;
    if (!el || !box) return;
    const measure = () => box.style.setProperty("--members-bar", `${el.offsetHeight - el.clientHeight}px`);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el, { box: "border-box" });
    ro.observe(box);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    if (agents.length > count.current)
      row.current?.scrollTo({ left: row.current.scrollWidth, behavior: "smooth" });
    count.current = agents.length;
  }, [agents.length]);

  return (
    <div
      className="looks-backdrop"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="looks" role="dialog" aria-label={s.title}>
        <div className="looks-head">
          <span className="looks-title">{s.title}</span>
          <div className="looks-actions">
            <button
              className="looks-add"
              onClick={() => post({ type: "command", command: "addMember" })}
            >
              <i className="codicon codicon-person-add" /> {t().header.addMember}
            </button>
            <button className="icon-button" title={s.close} onClick={onClose}>
              <i className="codicon codicon-close" />
            </button>
          </div>
        </div>
        <p className="looks-hint">{s.hint}</p>
        {/* The user's card stays put; the members scroll sideways beside it when they don't fit. */}
        <div className="looks-cards" ref={cards}>
          <LookCard owner="user" />
          <div className="looks-members" ref={row}>
            {agents.map((a) => (
              <LookCard
                key={a.id}
                owner={a.id}
                agent={a}
                pinned={prefs.models?.[a.id]}
              />
            ))}
          </div>
        </div>
        <button
          className="looks-advanced"
          onClick={() => post({ type: "command", command: "settings" })}
        >
          {s.advanced} <i className="codicon codicon-link-external" />
        </button>
      </div>
    </div>
  );
}

function problemText(problem: NameProblem | undefined): string | undefined {
  const p = t().looks.problems;
  if (!problem) return undefined;
  if (problem.kind === "chars") return p.chars;
  if (problem.kind === "titleChars") return p.titleChars;
  if (problem.kind === "long") return p.long(NAME_MAX);
  if (problem.kind === "reserved") return p.reserved(problem.title);
  if (problem.kind === "yours") return p.yours;
  return p.taken(problem.by === "all" ? "@all" : agentName(problem.by));
}

/** One card: an agent's, or the user's own (no other names, no CLI). */
function LookCard({
  owner,
  agent,
  pinned,
}: {
  owner: LookOwner;
  agent?: AgentView;
  pinned?: string;
}) {
  const s = t().looks;
  const look = lookOf(owner);
  const isUser = owner === "user";
  const savedName = look.name ?? (isUser ? "" : defaultName(owner));
  const [name, setName] = useState(savedName);
  // undefined: not adding a name right now
  const [alias, setAlias] = useState<string>();
  // The host's copy wins once it changes (a reset, or the other view).
  useEffect(() => setName(savedName), [savedName]);
  // The user's title: CEO until they pick one; empty means they cleared it and the chat uses their name.
  const savedTitle = look.title ?? USER_TAG;
  const [title, setTitle] = useState(savedTitle);
  useEffect(() => setTitle(savedTitle), [savedTitle]);

  // Emptied, the user's name may leave them a tag an agent already answers to.
  const nameError = name.trim()
    ? problemText(nameProblem(owner, name.trim()))
    : isUser && look.name
      ? problemText(tagProblem({ ...look, name: undefined }))
      : undefined;
  const aliasError = alias?.trim()
    ? problemText(nameProblem(owner, alias.trim()))
    : undefined;
  const titleError = isUser ? problemText(titleProblem(title.trim())) : undefined;
  // Only what changed: the host applies it to the latest look, so quick edits don't undo each other.
  const send = (change: LookChange) =>
    post({ type: "look", agent: owner, change });

  const saveName = () => {
    const next = name.trim();
    if (nameError) return;
    setName(next || (isUser ? "" : defaultName(owner)));
    if (next !== savedName && (next || look.name)) send({ name: next || null });
  };
  const saveTitle = () => {
    const next = title.trim();
    if (titleError) return;
    setTitle(next);
    // Typing CEO again goes back to the default rather than keeping CEO as a title of its own.
    const value = next === USER_TAG ? undefined : next;
    if (value !== look.title) send({ title: value ?? null });
  };
  const addAlias = () => {
    const next = alias?.trim();
    if (next && !aliasError) send({ addAlias: next });
    setAlias(undefined);
  };
  const onEnter =
    (save: () => void) => (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter" && !e.nativeEvent.isComposing) {
        e.preventDefault();
        save();
      }
    };

  return (
    <div className={cx("look-card", `agent-${owner}`)}>
      <div className="look-avatar-wrap">
        <button
          className="avatar look-avatar"
          title={s.picture}
          onClick={() => post({ type: "pickAvatar", agent: owner })}
        >
          <AvatarFace agent={owner} />
          <span className="look-avatar-hint">{s.picture}</span>
        </button>
        {look.avatar && (
          <button
            className="look-avatar-remove"
            title={s.removePicture}
            onClick={() =>
              post({ type: "resetLook", agent: owner, part: "avatar" })
            }
          >
            <i className="codicon codicon-close" />
          </button>
        )}
      </div>

      <label className="look-label">{isUser ? s.userName : s.name}</label>
      <input
        className={cx("look-input", nameError && "invalid")}
        value={name}
        placeholder={isUser ? "" : defaultName(owner)}
        maxLength={NAME_MAX * 2}
        onChange={(e) => setName(e.target.value)}
        onBlur={saveName}
        onKeyDown={onEnter(saveName)}
      />
      {nameError && <div className="look-error">{nameError}</div>}

      {isUser && (
        <>
          <label className="look-label">{s.userTitle}</label>
          <input
            className={cx("look-input", titleError && "invalid")}
            value={title}
            placeholder={s.userTitleEmpty}
            maxLength={NAME_MAX * 2}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={saveTitle}
            onKeyDown={onEnter(saveTitle)}
          />
          {titleError && <div className="look-error">{titleError}</div>}
        </>
      )}

      {!isUser && (
        <>
          <label className="look-label">{s.aliases}</label>
          <div className="look-chips">
            {(look.aliases ?? []).map((a) => (
              <span key={a} className="look-chip">
                {a}
                <button
                  className="look-chip-remove"
                  title={t().header.delete}
                  onClick={() => send({ removeAlias: a })}
                >
                  <i className="codicon codicon-close" />
                </button>
              </span>
            ))}
            {alias === undefined ? (
              <button
                className="look-chip add"
                title={s.addAlias}
                onClick={() => setAlias("")}
              >
                <i className="codicon codicon-add" />
              </button>
            ) : (
              <input
                className={cx("look-chip-input", aliasError && "invalid")}
                autoFocus
                value={alias}
                placeholder={s.addAlias}
                maxLength={NAME_MAX * 2}
                onChange={(e) => setAlias(e.target.value)}
                onBlur={addAlias}
                onKeyDown={(e) =>
                  e.key === "Escape"
                    ? (e.stopPropagation(), setAlias(undefined))
                    : onEnter(addAlias)(e)
                }
              />
            )}
          </div>
          {aliasError && <div className="look-error">{aliasError}</div>}
        </>
      )}

      <label className="look-label">{s.color}</label>
      <div className="look-swatches">
        {[undefined, ...(isUser ? AGENT_COLORS : []), ...PALETTE].map((c) => (
          <button
            key={c ?? "default"}
            className={cx(
              "look-swatch",
              (look.color ?? undefined) === c && "selected",
            )}
            style={{ background: c ?? `var(--c-${owner})` }}
            onClick={() => send({ color: c ?? null })}
          />
        ))}
      </div>

      <div className="look-foot">
        {agent ? (
          <span
            className="look-cli"
            title={[defaultName(owner), agent.version]
              .filter(Boolean)
              .join(" ")}
          >
            {defaultName(owner)} · {pinned ?? s.autoModel}
          </span>
        ) : (
          <span className="look-cli">{s.you}</span>
        )}
        <button
          className="look-reset"
          onClick={() => post({ type: "resetLook", agent: owner })}
        >
          {s.reset}
        </button>
      </div>
    </div>
  );
}
