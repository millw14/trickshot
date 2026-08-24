"use client";

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { play as playCue, prepare as prepareSound } from "@/lib/sound";
import {
  isPlaying as musicPlaying,
  prepare as prepareMusic,
  start as startMusic,
  stop as stopMusic,
} from "@/lib/music";
import { cx, useStoredFlag } from "./ui";

/**
 * Page-level furniture: the tube the page sits inside, the status line along
 * its bottom edge, and the audio controls.
 *
 * All three are fixed to the viewport and mounted once from the layout rather
 * than per route, because all three are meant to persist across whatever the
 * page is doing — a frame that re-entered on navigation would read as a flash,
 * and a ticker that restarted its line would lose the only thing it is doing.
 */

/* ------------------------------------------------------------------ motion */

const MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function subscribeMotion(onChange: () => void): () => void {
  const mq = window.matchMedia(MOTION_QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

function readMotion(): boolean {
  return window.matchMedia(MOTION_QUERY).matches;
}

/**
 * Whether the visitor has asked for things to hold still.
 *
 * Through `useSyncExternalStore` for the same reason `useStoredFlag` uses it:
 * the answer only exists on the client, and reading it into `useState` makes
 * the first client render disagree with the server's. The server snapshot is
 * `true` — the STILL answer — so the markup that ships is already the reduced
 * one and a reduced-motion visitor never gets a frame of animation before the
 * subscription tells us to stop.
 */
function useStillness(): boolean {
  return useSyncExternalStore(subscribeMotion, readMotion, () => true);
}

/* ------------------------------------------------------------ screen frame */

/**
 * Bar thickness, in pixels.
 *
 * A fraction of the reference's, which runs 1rem sides against a 6.5rem top
 * because its sections reserve exactly that much padding for it. Nothing on
 * this page reserves anything, so a bar of that weight would sit on top of
 * content rather than frame it — and the chart in particular has to stay whole.
 */
const SIDE = 12;
const TOP = 14;
const BOTTOM = 14;

/**
 * The tube's corner radius, and the box each visible arc is drawn in.
 *
 * The only radius anywhere in this design, which is why it is a number here
 * rather than a `rounded-*` utility: every step of the `--radius-*` scale is
 * deliberately zeroed, so a utility would resolve to `0` and silently draw a
 * square. `ARC_BOX` only has to be at least `ARC_R` for the quarter-circle to
 * fit inside it.
 */
const TUBE_R = 48;
const ARC_R = 34;
const ARC_BOX = 38;

type EdgeSpec = {
  key: string;
  thickness: number;
  /** Positioned from a given thickness, so the sharp pass is the same call. */
  at: (t: number) => CSSProperties;
};

const EDGES: EdgeSpec[] = [
  {
    key: "top",
    thickness: TOP,
    at: (t) => ({ top: 0, left: 0, right: 0, height: t }),
  },
  {
    key: "bottom",
    thickness: BOTTOM,
    at: (t) => ({ bottom: 0, left: 0, right: 0, height: t }),
  },
  {
    key: "left",
    thickness: SIDE,
    at: (t) => ({ left: 0, top: 0, bottom: 0, width: t }),
  },
  {
    key: "right",
    thickness: SIDE,
    at: (t) => ({ right: 0, top: 0, bottom: 0, width: t }),
  },
];

/** The four quarter-arcs, each a small box with one rounded corner stroked. */
const ARCS: { key: string; style: CSSProperties }[] = [
  {
    key: "tl",
    style: {
      top: TOP,
      left: SIDE,
      borderTopWidth: 1,
      borderLeftWidth: 1,
      borderTopLeftRadius: ARC_R,
    },
  },
  {
    key: "tr",
    style: {
      top: TOP,
      right: SIDE,
      borderTopWidth: 1,
      borderRightWidth: 1,
      borderTopRightRadius: ARC_R,
    },
  },
  {
    key: "bl",
    style: {
      bottom: BOTTOM,
      left: SIDE,
      borderBottomWidth: 1,
      borderLeftWidth: 1,
      borderBottomLeftRadius: ARC_R,
    },
  },
  {
    key: "br",
    style: {
      bottom: BOTTOM,
      right: SIDE,
      borderBottomWidth: 1,
      borderRightWidth: 1,
      borderBottomRightRadius: ARC_R,
    },
  },
];

/**
 * The CRT tube the whole page sits inside.
 *
 * Four blurred black bars on the viewport edges, doubled by sharp bars at half
 * thickness, and four rounded corners — the reference's `.screen_root` at a
 * scale this layout can afford. The blurred pass is what softens anything that
 * runs to the edge; the sharp pass over it is what keeps the outer edge crisp,
 * and the pair of them is the whole of the tube illusion.
 *
 * The corner FILL is one box-shadow rather than four bitmaps: an outer shadow
 * is never painted inside its own border box, so a transparent full-viewport
 * box with a radius and a large solid spread blacks out exactly the four
 * slivers outside the curve and nothing else. The corner STROKE is four small
 * boxes with a single rounded corner each, and it is doing the real work here:
 * on a page that is already `#000`, black bars on black are invisible, so the
 * hairline is what says "tube" where the reference had full-bleed artwork for
 * its bars to bite into.
 *
 * ## z-index
 *
 * `z-15`, which is a gap in the map on purpose:
 *
 * - above page content (0–10), or the bars would mask nothing;
 * - BELOW the Rail (20), whose ruler ticks are drawn at the very left edge of
 *   its column and would otherwise be swallowed whole by the left bar;
 * - below the grain and scanlines (50), so the frame sits under the same film
 *   as everything else instead of looking like it is in front of the screen;
 * - and far below the Boot gate (60) and the replay modal (100), neither of
 *   which may be framed: the gate is its own full-bleed screen, and a bar
 *   crossing the replay would land on the chart and on the recording of it.
 *
 * Nothing here moves, so there is nothing for `prefers-reduced-motion` to turn
 * off — the frame is already the static end state.
 */
export function ScreenFrame() {
  return (
    <div
      aria-hidden
      className="pointer-events-none fixed inset-0 z-[15] select-none"
    >
      {EDGES.map((edge) => (
        <span
          key={`soft-${edge.key}`}
          className="absolute bg-ink-900 blur-[4px]"
          style={edge.at(edge.thickness)}
        />
      ))}
      {EDGES.map((edge) => (
        <span
          key={`sharp-${edge.key}`}
          className="absolute bg-ink-900"
          style={edge.at(edge.thickness / 2)}
        />
      ))}
      <span
        className="absolute inset-0"
        style={{
          borderRadius: TUBE_R,
          // 100vmax reaches past every viewport edge, so the spread is only
          // ever seen where it overlaps the page: the four corners.
          boxShadow: "0 0 0 100vmax var(--color-ink-900)",
        }}
      />
      {ARCS.map((arc) => (
        <span
          key={arc.key}
          className="absolute"
          style={{
            width: ARC_BOX,
            height: ARC_BOX,
            borderStyle: "solid",
            borderColor: "var(--color-line)",
            ...arc.style,
          }}
        />
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ ticker */

/**
 * The status line's copy.
 *
 * The reference's device exactly — an untranslated fragment typed along the
 * bottom edge with the reading of it hidden behind hover — and none of its
 * lines. Each one has to work twice: as an unreadable string that looks like
 * the machine talking to itself, and, once glossed, as something about this
 * page specifically, which is a wallet's trades replayed after the fact. The
 * gloss is where that lands, so it is written rather than translated.
 */
const LINES: { text: string; gloss: string }[] = [
  {
    text: "刻舟求剑",
    gloss:
      "he notched the hull where the sword went in. that is his cost basis.",
  },
  {
    text: "acta est fabula, plaudite.",
    gloss: "the play is over, you may applaud. last words, said near the top.",
  },
  {
    text: "μηδὲν ἄγαν",
    gloss: "nothing in excess. cut into stone at delphi, unread at twenty times.",
  },
  {
    text: "ósnotr maðr þykkisk allt vita",
    gloss:
      "the unwise man believes he knows it all. hávamál, on the third rebuy.",
  },
  {
    text: "1101000 1101111 1101100 1100100",
    gloss: "hold.",
  },
  {
    text: "覆水盆に返らず",
    gloss: "spilt water does not go back in the tray. neither does the float.",
  },
  {
    text: "reculer pour mieux sauter",
    gloss: "draw back the better to leap. he called it taking profit.",
  },
  {
    text: "тише едешь — дальше будешь",
    gloss: "the quieter you go, the further you get. size down.",
  },
  {
    text: "nemo saltat sobrius",
    gloss: "nobody dances sober. cicero, on the market as a whole.",
  },
];

/** Per character. Fast enough to be a machine, slow enough to be reading. */
const TYPE_MS = 42;
/** How long a finished line sits before the next one starts. */
const HOLD_MS = 4_200;

/**
 * The fixed status line along the bottom edge.
 *
 * Typed a character at a time in terminal green, cycling. The gloss is always
 * in the DOM and always occupies its own line — transparent until hover rather
 * than absent — because revealing it must not move the epigraph beneath it,
 * and on an element pinned to the bottom edge a reflow would push that line
 * off the page under the cursor.
 *
 * Two audiences, two copies. The typed one is `aria-hidden`: a line that
 * rewrites itself every forty milliseconds is noise to a screen reader, so the
 * same text plus its gloss is carried once, statically, in a visually hidden
 * paragraph. That copy is deliberately NOT a live region — it is there to be
 * found by someone reading the page, not announced at them.
 *
 * The reveal stays hover-only, as the reference has it, rather than being made
 * focusable: the visible element is `aria-hidden`, and a focusable element
 * hidden from assistive tech is a trap. Anyone not using a pointer gets the
 * gloss from the hidden copy, which is the same words.
 */
export function Ticker() {
  const still = useStillness();
  const [index, setIndex] = useState(0);
  const [count, setCount] = useState(0);

  const line = LINES[index];
  // Array.from rather than indexing the string: several of these lines are
  // outside ASCII, and slicing by code unit would cut a character in half.
  const glyphs = Array.from(line.text);

  useEffect(() => {
    // Under reduced motion nothing is scheduled at all — not the typing, and
    // not the cycle either, since a line that swaps itself out is movement
    // too. The render below shows the whole line and it simply stays there.
    if (still) return;
    if (count < glyphs.length) {
      const timer = setTimeout(() => setCount((c) => c + 1), TYPE_MS);
      return () => clearTimeout(timer);
    }
    const timer = setTimeout(() => {
      setIndex((i) => (i + 1) % LINES.length);
      setCount(0);
    }, HOLD_MS);
    return () => clearTimeout(timer);
  }, [count, glyphs.length, still]);

  const shown = still ? line.text : glyphs.slice(0, count).join("");

  return (
    <div
      // Clear of the Rail's 32px column at xl, and of the frame's bars below
      // it. The rail is fixed and reserves no space, so this offset is the only
      // thing that can keep the two apart.
      className="pointer-events-none fixed bottom-5 left-5 z-30 xl:left-12"
      style={{
        // Never wide enough to reach the audio dock in the other corner.
        maxWidth: "min(48ch, calc(100vw - 9rem))",
      }}
    >
      <p className="sr-only">
        {line.text} — {line.gloss}
      </p>
      <div aria-hidden className="group pointer-events-auto w-fit">
        <div
          className={cx(
            "overflow-hidden font-mono text-[10px] leading-[1.17] tracking-[0.08em] whitespace-nowrap text-tx3 lowercase",
            // .5s ease-out — the reference's single timing function.
            "opacity-0 transition-opacity duration-500 ease-out group-hover:opacity-100",
            "motion-reduce:transition-none",
          )}
        >
          {line.gloss}
        </div>
        <div
          title={line.gloss}
          className="overflow-hidden p-[2px] font-mono text-[10px] leading-[1.17] tracking-[0.08em] whitespace-nowrap text-amber lowercase"
          style={{ textShadow: "0 0 1rem var(--color-amber)" }}
        >
          {shown}
          {/* `.blink` is already stopped by the reduced-motion block in
              globals.css, so the caret holds lit rather than needing its own
              opt-out here. */}
          <span className="blink ml-0.5 inline-block">_</span>
        </div>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------- audio dock */

/**
 * How often the dock checks that the music it asked for is still running.
 *
 * See `AudioDock` for what this guards against. Long enough to be free — it
 * reads one boolean — and short enough that the bed is back before a closing
 * replay has finished getting out of the way.
 */
const WATCH_MS = 1_200;

function SoundIcon({ on }: { on: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2.5 6h2.2L8 3.2v9.6L4.7 10H2.5z" />
      {on ? (
        <>
          <path d="M10.6 6.1a2.8 2.8 0 0 1 0 3.8" />
          <path d="M12.6 4.4a5.4 5.4 0 0 1 0 7.2" />
        </>
      ) : (
        <path d="M10.8 6.2 14 9.8M14 6.2l-3.2 3.6" />
      )}
    </svg>
  );
}

function MusicIcon({ on }: { on: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6 11.2V3.6l6.2-1.3v7.6" />
      <circle cx="4.4" cy="11.6" r="1.6" />
      <circle cx="10.6" cy="10.3" r="1.6" />
      {!on && <path d="M2.6 13.4 13.4 2.6" />}
    </svg>
  );
}

/**
 * One square control, lit when it is on.
 *
 * State is carried three ways on purpose. `aria-pressed` is the announcement.
 * The lit edge is the glance. And the icon itself CHANGES — a cross, a slash —
 * while the strip along the bottom edge goes from a hairline to a lit bar, so
 * that neither reading depends on telling green from grey.
 */
function Toggle({
  on,
  onClick,
  name,
  hint,
  children,
}: {
  on: boolean;
  onClick: () => void;
  /** The accessible name. Stable, because `aria-pressed` carries the state. */
  name: string;
  /** The sighted reading of the state, and of what the control is for. */
  hint: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      aria-label={name}
      title={hint}
      className={cx(
        "relative inline-flex h-10 w-10 cursor-pointer items-center justify-center pb-1",
        // .5s ease-out is the reference's one timing function, and a control
        // this small has nothing else to soften the change of state.
        "border transition-colors duration-500 ease-out",
        on
          ? "border-amber bg-amber/10 text-amber"
          : "border-line-control bg-ink-900 text-tx3 hover:bg-ink-700 hover:text-tx2",
      )}
    >
      {children}
      <span
        aria-hidden
        className={cx(
          "absolute inset-x-1.5 bottom-1.5",
          on
            ? "h-[3px] bg-amber shadow-[0_0_8px_var(--color-amber)]"
            : "h-px bg-line-control",
        )}
      />
    </button>
  );
}

/**
 * Sound and music, at the page level.
 *
 * Both toggles already existed inside the replay modal, which meant a visitor
 * on the landing page had no way to hear anything and no way to know there was
 * anything to hear. These are not a second pair of preferences: same
 * `useStoredFlag` keys and same defaults as the modal's chips, so each toggle
 * is one preference rendered twice and moving either moves the other.
 *
 * ## Why this polls
 *
 * The replay modal stops the music when it unmounts, which is right for the
 * bed it started and wrong for the page — closing a replay would otherwise
 * leave this dock lit with nothing playing. There is no event for "that
 * component went away", so the dock re-asserts what it asked for on a slow
 * interval instead. Every path through it is idempotent: `music.start` is
 * re-entrant, and `isPlaying` reports INTENT rather than whether a source
 * happens to be running, so the check is a no-op in every case but the one it
 * exists for.
 *
 * That same guard is what keeps the two toggles from fighting. `music.start`
 * records its intent synchronously, so when music is switched on from inside
 * the replay the modal's effect has already claimed the driving bed by the
 * time this one runs, and this one stands down rather than dragging the page
 * back to the calm one.
 */
export function AudioDock() {
  const [soundOn, setSoundOn] = useStoredFlag("trickshot:sound");
  /** Off by default, matching the modal: the beds are a minute of MP3 each. */
  const [musicOn, setMusicOn] = useStoredFlag("trickshot:music", false);

  useEffect(() => {
    if (!musicOn) {
      stopMusic();
      return;
    }
    if (!musicPlaying()) void startMusic();
  }, [musicOn]);

  useEffect(() => {
    if (!musicOn) return;
    const timer = setInterval(() => {
      // "bed" rather than the module's remembered choice: the only way to
      // arrive here is a replay having closed, and the calm one is the bed
      // that belongs to a page sitting still.
      if (!musicPlaying()) void startMusic("bed");
    }, WATCH_MS);
    return () => clearInterval(timer);
  }, [musicOn]);

  /**
   * Read by the one-shot listener below, which is registered once and would
   * otherwise close over whatever the preference was at mount.
   */
  const wanted = useRef(musicOn);
  useEffect(() => {
    wanted.current = musicOn;
  }, [musicOn]);

  /**
   * Resume audio on the first gesture the page gets, wherever it lands.
   *
   * A visitor who turned music on in an earlier session has it on again the
   * moment this mounts — but a browser will not run an AudioContext until a
   * gesture, and there may never be another press on this dock to supply one.
   * `music.prepare` with no argument resumes and downloads nothing, so a
   * visitor who has music off pays for none of it.
   */
  useEffect(() => {
    const wake = () => {
      if (wanted.current) void prepareMusic();
    };
    window.addEventListener("pointerdown", wake, { once: true });
    window.addEventListener("keydown", wake, { once: true });
    return () => {
      window.removeEventListener("pointerdown", wake);
      window.removeEventListener("keydown", wake);
    };
  }, []);

  /**
   * The click cue, fired from the press that turns sound on.
   *
   * It doubles as the confirmation. Nothing on the landing page makes a sound
   * of its own, so a toggle that only affected a modal the visitor has not
   * opened yet would be indistinguishable from a dead control; this way the
   * switch answers back. Decoding needs a user gesture, and this is one.
   */
  function chirp() {
    void prepareSound().then(() => playCue("click"));
  }

  return (
    <div className="fixed right-5 bottom-5 z-40 flex flex-col items-end">
      {/* The state in words as well as in colour and shape. `aria-hidden`
          because `aria-pressed` on the buttons already says this, and a
          screen reader should not hear each state twice. */}
      <div
        aria-hidden
        className="mb-1.5 flex gap-2 font-mono text-[9px] tracking-[0.14em] lowercase"
      >
        <span className={soundOn ? "text-amber" : "text-tx3"}>
          sfx_{soundOn ? "on" : "off"}
        </span>
        <span className={musicOn ? "text-amber" : "text-tx3"}>
          mus_{musicOn ? "on" : "off"}
        </span>
      </div>
      <div className="flex gap-2">
        <Toggle
          on={soundOn}
          name="Sound effects"
          hint={
            soundOn
              ? "sound is on — a till on a sell, a thump on a buy. click to mute"
              : "sound is off — click to unmute"
          }
          onClick={() => {
            const next = !soundOn;
            setSoundOn(next);
            if (next) chirp();
          }}
        >
          <SoundIcon on={soundOn} />
        </Toggle>
        <Toggle
          on={musicOn}
          name="Background music"
          hint={
            musicOn
              ? "music is on — click to stop the bed"
              : "music is off — click for a bed under the page"
          }
          onClick={() => {
            const next = !musicOn;
            setMusicOn(next);
            if (soundOn) chirp();
            // Warmed from the click rather than left to the effect above: a
            // context built without a gesture starts suspended, and a minute
            // of MP3 wants the head start.
            if (next) void prepareMusic("bed");
          }}
        >
          <MusicIcon on={musicOn} />
        </Toggle>
      </div>
    </div>
  );
}
