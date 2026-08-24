"use client";

import {
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";

export function cx(...parts: (string | false | undefined | null)[]): string {
  return parts.filter(Boolean).join(" ");
}

export type Tone = "line" | "amber" | "mint" | "signal" | "spray";
export type LabelTone =
  | "tx"
  | "tx2"
  | "tx3"
  | "amber"
  | "mint"
  | "signal"
  | "spray";

const TONE_TEXT: Record<LabelTone, string> = {
  tx: "text-tx",
  tx2: "text-tx2",
  tx3: "text-tx3",
  amber: "text-amber",
  mint: "text-mint",
  signal: "text-signal",
  spray: "text-spray",
};

const TONE_EDGE: Record<Tone, string> = {
  line: "border-line",
  amber: "border-amber/40",
  mint: "border-mint/40",
  signal: "border-signal/40",
  spray: "border-spray/40",
};

/** Feeds the `--bracket` custom property that `.brackets` reads. */
const TONE_VAR: Record<Tone, string | undefined> = {
  line: undefined,
  amber: "var(--color-amber)",
  mint: "var(--color-mint)",
  signal: "var(--color-signal)",
  spray: "var(--color-spray)",
};

function bracketVar(tone: Tone): CSSProperties | undefined {
  const held = TONE_VAR[tone];
  return held ? ({ "--bracket": held } as CSSProperties) : undefined;
}

/**
 * A section label, in the voice the rest of the page is written in.
 *
 * The transform lives HERE rather than at the call sites. Every label should
 * read `already_built`, `linked_wallets`, `made_the_most`; doing that by hand
 * means the next label somebody adds is the one that reads "Linked wallets".
 * Passing `className="lowercase"` would not have worked either — Tailwind
 * resolves competing text-transform utilities by stylesheet order, not by the
 * order they appear in the class attribute, so a hard-coded `uppercase` here
 * could still have won.
 *
 * `raw` opts out, and has to be used the moment a Label carries data — a
 * symbol, a wallet name, an address — rather than a heading.
 */
export function Label({
  children,
  className,
  marker = ">",
  tone = "tx3",
  caret = false,
  raw = false,
}: {
  children: ReactNode;
  className?: string;
  /** The chrome in front of the word. `null` for none. */
  marker?: string | null;
  tone?: LabelTone;
  /** A blinking caret after it, for a label waiting on something. */
  caret?: boolean;
  raw?: boolean;
}) {
  const text =
    !raw && typeof children === "string"
      ? children.trim().toLowerCase().replace(/\s+/g, "_")
      : children;
  return (
    <div
      className={cx(
        // 0.12em, not 0.16em: letterspaced lowercase Martian Mono at 10px is
        // already very wide.
        "font-mono text-[10px] font-medium tracking-[0.12em]",
        raw ? undefined : "lowercase",
        TONE_TEXT[tone],
        className,
      )}
    >
      {marker !== null && (
        <span aria-hidden className="mr-1 text-amber/70 select-none">
          {marker}
        </span>
      )}
      {text}
      {caret && (
        <span aria-hidden className="blink ml-0.5 inline-block">
          _
        </span>
      )}
    </div>
  );
}

/**
 * A framed surface.
 *
 * Every panel on the page is this one, so the chrome the look is built out of
 * lives here rather than being retyped per surface. `className` still lands on
 * the FRAME, which is what keeps the existing `<Panel className="p-4">` calls
 * rendering as they did; a panel with a `label` puts its padding on
 * `bodyClassName` instead, because a header bar has to reach the frame edge.
 */
export function Panel({
  children,
  className,
  bodyClassName,
  label,
  meta,
  tone = "line",
  brackets = true,
}: {
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  label?: ReactNode;
  /** Right-hand end of the header: a count, a timestamp, a small control. */
  meta?: ReactNode;
  tone?: Tone;
  brackets?: boolean;
}) {
  const header = label !== undefined;
  return (
    <div
      className={cx(
        "relative border bg-ink-800",
        TONE_EDGE[tone],
        brackets && "brackets",
        className,
      )}
      style={bracketVar(tone)}
    >
      {header && (
        <div className="relative z-[2] flex items-baseline justify-between gap-3 border-b border-line-strong px-4 py-2.5">
          <Label tone={tone === "line" ? "tx3" : tone} className="truncate">
            {label}
          </Label>
          {meta !== undefined && (
            <div className="tnum shrink-0 font-mono text-[10px] tracking-[0.1em] text-tx3 lowercase">
              {meta}
            </div>
          )}
        </div>
      )}
      {header ? <div className={bodyClassName}>{children}</div> : children}
    </div>
  );
}

/**
 * Chrome with nothing behind it.
 *
 * Panel owns a background; this owns only a border, corner brackets and a
 * caption notched into the top edge — for wrapping something that draws its
 * own ground, which on this page means the chart. `captionClassName` carries
 * the colour the notch sits on, because the notch works by covering the border
 * it interrupts and only the caller knows what is behind it.
 */
export function Frame({
  children,
  caption,
  tone = "line",
  className,
  captionClassName = "bg-ink-900",
}: {
  children: ReactNode;
  caption?: string;
  tone?: Tone;
  className?: string;
  captionClassName?: string;
}) {
  return (
    <div
      className={cx("brackets relative border", TONE_EDGE[tone], className)}
      style={bracketVar(tone)}
    >
      {caption !== undefined && (
        <span
          className={cx(
            "absolute -top-[7px] left-3 z-[2] px-1.5 font-mono text-[9px] tracking-[0.14em] text-tx3 lowercase",
            captionClassName,
          )}
        >
          {caption.trim().toLowerCase().replace(/\s+/g, "_")}
        </span>
      )}
      {children}
    </div>
  );
}

/**
 * A small square control, in the two states the page uses: lit when it is on,
 * hairline when it is not.
 *
 * This pair of class strings was retyped at six places in the replay and the
 * padding and letterspacing had already drifted apart. The brackets around a
 * lit control are the reference's own "selected", and they are always RENDERED
 * and only opacity-toggled, so pressing a toggle never changes its width and
 * never shuffles its neighbours out from under the cursor.
 *
 * `active` is the look; `pressed` is the announcement. A member of a
 * mutually-exclusive set passes both, inside a `role="group"`.
 */
export function Chip({
  children,
  onClick,
  active = false,
  pressed,
  disabled = false,
  title,
  className,
}: {
  children: ReactNode;
  onClick: () => void;
  active?: boolean;
  pressed?: boolean;
  disabled?: boolean;
  title?: string;
  className?: string;
}) {
  const bracket = cx(
    "select-none transition-opacity",
    active ? "opacity-100" : "opacity-0 group-hover:opacity-40",
  );
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-pressed={pressed}
      className={cx(
        "group inline-flex cursor-pointer items-center gap-1 border px-2 py-1.5",
        "font-mono text-[10px] tracking-[0.1em] lowercase transition-colors",
        "disabled:cursor-default disabled:border-line disabled:bg-transparent disabled:text-tx3",
        active
          ? "border-amber bg-amber/10 text-amber shadow-[inset_0_0_12px_rgba(47,236,47,0.12)]"
          : "border-line-control text-tx3 hover:bg-ink-700 hover:text-tx2",
        className,
      )}
    >
      <span aria-hidden className={bracket}>
        [
      </span>
      <span className="min-w-0">{children}</span>
      <span aria-hidden className={bracket}>
        ]
      </span>
    </button>
  );
}

/**
 * One figure with its name.
 *
 * The token summary row and the six figures under the chart were two
 * components with the same shape, different chrome and different micro-sizes —
 * the drift that makes a reskin look half-applied. `value` is a node rather
 * than a number: this cell does not know what a dollar is, and both call sites
 * already format their own.
 */
export function Stat({
  label,
  value,
  tone = "tx",
  hint,
  bare = false,
  className,
}: {
  label: string;
  value: ReactNode;
  tone?: LabelTone;
  /** Title text, for a figure whose name is shorter than its meaning. */
  hint?: string;
  /** No frame — for a run that draws its own rules with `gap-px`. */
  bare?: boolean;
  className?: string;
}) {
  return (
    <div
      title={hint}
      className={cx(
        "relative min-w-0",
        !bare && "brackets border border-line bg-ink-800 px-3 py-2.5",
        className,
      )}
    >
      {/* tx2 rather than tx3: these captions are exactly what people try to
          read back off a compressed clip. */}
      <Label marker={null} tone="tx2" className="truncate tracking-[0.14em]">
        {label}
      </Label>
      <div
        className={cx(
          "tnum mt-1 truncate font-mono text-[15px] font-bold sm:text-[17px]",
          TONE_TEXT[tone],
        )}
      >
        {value}
      </div>
    </div>
  );
}

/**
 * A section rule: a label, ruler ticks to the end of the line, and whatever
 * note belongs on the right.
 *
 * For the headings that are NOT on a panel — the gallery and the trader board
 * both opened with a bare label and a right-aligned sentence, which is the
 * same information with none of the chrome the panels have.
 */
export function SectionHeader({
  children,
  meta,
  tone = "tx3",
  className,
}: {
  children: ReactNode;
  meta?: ReactNode;
  tone?: LabelTone;
  className?: string;
}) {
  return (
    <div className={cx("flex flex-wrap items-center gap-3", className)}>
      <Label tone={tone} className="shrink-0">
        {children}
      </Label>
      <span aria-hidden className="ticks-h h-2.5 min-w-6 flex-1 self-end" />
      {meta !== undefined && (
        <div className="flex shrink-0 flex-wrap items-center gap-3 font-mono text-[10px] tracking-[0.1em] text-tx3 lowercase">
          {meta}
        </div>
      )}
    </div>
  );
}

/**
 * The left rail.
 *
 * Fixed to the viewport rather than placed in the layout, so it reserves no
 * column and cannot reflow anything. Gated at `xl` for that reason: the main
 * column is 1200px centred, so a 32px rail only clears it from 1264px up.
 * Decoration throughout — `aria-hidden` and inert.
 */
export function Rail({ caption }: { caption: string }) {
  return (
    <div
      aria-hidden
      className="pointer-events-none fixed top-0 left-0 z-20 hidden h-full w-8 flex-col items-center justify-between border-r border-line py-5 xl:flex"
    >
      <span className="block h-1.5 w-1.5 bg-amber" />
      <span className="ticks-v my-4 w-full flex-1" />
      <span
        className="font-mono text-[9px] tracking-[0.24em] whitespace-nowrap text-tx3 lowercase"
        style={{ writingMode: "vertical-rl", transform: "rotate(180deg)" }}
      >
        {caption.trim().toLowerCase().replace(/\s+/g, "_")}
      </span>
      <span className="mt-4 block h-1.5 w-1.5 bg-amber" />
    </div>
  );
}

/**
 * Copy an address to the clipboard.
 *
 * Rendered as a sibling of whatever it copies rather than inside it: the board
 * rows carry their own controls, and a button inside a button is invalid
 * markup that browsers resolve by dropping one of them.
 *
 * Icon-only, so it needs `aria-label` and `title` to say what it does — an
 * unlabelled glyph is unusable to a screen reader and ambiguous to everyone
 * else. The icon itself is `aria-hidden`; the label is the accessible name.
 *
 * `navigator.clipboard` needs a secure context, which localhost counts as. It
 * still rejects when the page is not focused or permission is refused, so the
 * failure is shown rather than swallowed — a copy button that silently does
 * nothing is worse than one that says it did not work.
 */
export function Copy({ value, label }: { value: string; label?: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setState("done");
    } catch {
      setState("failed");
    }
    setTimeout(() => setState("idle"), 1_200);
  }

  const title =
    state === "done"
      ? "Copied"
      : state === "failed"
        ? "Could not copy"
        : `Copy ${label ?? "address"}`;

  return (
    <button
      type="button"
      onClick={() => void copy()}
      title={title}
      aria-label={title}
      className={cx(
        "inline-flex shrink-0 cursor-pointer items-center justify-center border p-1 transition-colors",
        // Copy confirms in amber, not mint: mint now means "a file was
        // produced", and a copy fired a control. The failed border goes to
        // full signal — at /40 it was 1.6:1 on ink-800 and invisible.
        state === "done"
          ? "border-amber bg-amber/10 text-amber"
          : state === "failed"
            ? "border-signal text-signal"
            : "border-line-control text-tx3 hover:border-amber/40 hover:text-amber",
      )}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        className="h-3.5 w-3.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {state === "done" ? (
          <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
        ) : state === "failed" ? (
          <path d="M4 4l8 8M12 4l-8 8" />
        ) : (
          <>
            <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
            <path d="M10.5 5.5v-1a1.5 1.5 0 0 0-1.5-1.5H4a1.5 1.5 0 0 0-1.5 1.5V9a1.5 1.5 0 0 0 1.5 1.5h1" />
          </>
        )}
      </svg>
    </button>
  );
}

/**
 * A terminal progress readout.
 *
 * Two jobs, because the page has two waits and they are not the same kind.
 * Rebuilding a token takes about ten seconds and there is no way to know how
 * far through it is — the work is windows read across the chain, not a count —
 * so `value` is omitted and the bar sweeps to say "still going". Recording a
 * clip knows exactly which bar it is on, so it fills.
 *
 * Both are square and hard-edged; a rounded, easing progress bar belongs to a
 * different interface than this one.
 */
export function Readout({
  label,
  value,
  children,
}: {
  label: string;
  /** 0..1 when it is knowable. Omitted means indeterminate. */
  value?: number;
  /** A control that belongs on the same line, such as cancel. */
  children?: ReactNode;
}) {
  const pct = value === undefined ? null : Math.round(value * 100);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-3">
        <span className="font-mono text-[10.5px] tracking-[0.1em] text-amber">
          &gt; {label}
          <span className="blink ml-0.5 inline-block">_</span>
        </span>
        {pct !== null && (
          <span className="tnum font-mono text-[10.5px] text-amber">{pct}%</span>
        )}
      </div>
      <div className="flex items-center gap-3">
        <div
          className="relative h-3 flex-1 overflow-hidden border border-amber/60 bg-ink-900 p-[2px]"
          role="progressbar"
          aria-label={label}
          aria-valuenow={pct ?? undefined}
          aria-valuemin={pct === null ? undefined : 0}
          aria-valuemax={pct === null ? undefined : 100}
        >
          <div
            className={cx(
              "h-full bg-amber",
              // The glow is what makes it read as a lit bar rather than a
              // filled rectangle, and it is the one soft edge in the design.
              "shadow-[0_0_10px_var(--color-amber)]",
              pct === null ? "readout-sweep w-1/3" : "transition-[width] duration-150",
            )}
            style={pct === null ? undefined : { width: `${pct}%` }}
          />
        </div>
        {children}
      </div>
    </div>
  );
}

/** Play glyph for a control whose whole job is "start this replay". */
export function PlayButton({
  onClick,
  label,
}: {
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className="inline-flex shrink-0 cursor-pointer items-center justify-center border border-amber/70 bg-amber/10 p-1 text-amber transition-colors hover:bg-amber/20"
    >
      <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="currentColor">
        <path d="M5 3.5v9a.5.5 0 0 0 .77.42l7-4.5a.5.5 0 0 0 0-.84l-7-4.5A.5.5 0 0 0 5 3.5Z" />
      </svg>
    </button>
  );
}

/**
 * A boolean the browser remembers, shared by every toggle on the page.
 *
 * Through `useSyncExternalStore` rather than an effect that seeds state: React
 * flags a setState in an effect body as a cascading render, and reading
 * localStorage straight into `useState` makes the first client render disagree
 * with the server's, which cannot see it. The third argument is the server
 * snapshot, so both renders start from the same value and the stored one
 * arrives on subscription.
 *
 * `storage` events do not fire in the document that wrote them, so writers
 * notify local subscribers directly.
 */
const listeners = new Map<string, Set<() => void>>();

/**
 * What this session has decided, when the browser will not remember it.
 *
 * `localStorage` throws outright in a private window and anywhere site data is
 * blocked, and both the read and the write used to swallow that and fall back
 * to the default — so a toggle could never change: the write failed, the
 * re-read threw, and the default came straight back. For the sound and effects
 * flags that is a preference that will not stick, which is tolerable. For the
 * boot gate, whose `entered` flag is exactly this, it is a door that never
 * opens and a site nobody in a private window can use at all.
 */
const memory = new Map<string, boolean>();

function subscribeTo(key: string) {
  return (onChange: () => void) => {
    let held = listeners.get(key);
    if (!held) {
      held = new Set();
      listeners.set(key, held);
    }
    held.add(onChange);
    window.addEventListener("storage", onChange);
    return () => {
      held.delete(onChange);
      window.removeEventListener("storage", onChange);
    };
  };
}

export function useStoredFlag(
  key: string,
  fallback = true,
): [boolean, (next: boolean) => void] {
  const read = () => {
    try {
      const held = localStorage.getItem(key);
      if (held !== null) return held === "1";
    } catch {
      // Private windows and blocked site data throw outright on access; what
      // this session has decided is the next best answer.
    }
    return memory.get(key) ?? fallback;
  };

  const value = useSyncExternalStore(subscribeTo(key), read, () => fallback);

  return [
    value,
    (next: boolean) => {
      // Recorded in memory FIRST, and unconditionally. This is the line that
      // makes a toggle work at all where the browser refuses to persist it.
      memory.set(key, next);
      try {
        localStorage.setItem(key, next ? "1" : "0");
      } catch {
        // Nothing to do: it still applies for as long as this page is open.
      }
      for (const listener of listeners.get(key) ?? []) listener();
    },
  ];
}

/** Whether a replay starts playing the moment it opens. */
export function useAutoPlay() {
  return useStoredFlag("trickshot:autoplay");
}

/** Whether fills flash and float when they land. */
export function useEffects() {
  return useStoredFlag("trickshot:effects");
}
