"use client";

import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useStoredFlag } from "@/components/ui";

/**
 * The key the browser remembers an entry under.
 *
 * Exported because the pre-hydration probe below writes it as a string literal
 * and because a test that wants to arrive as a first-time visitor has to be
 * able to name it. `"1"` / `"0"` is the shape `useStoredFlag` reads.
 */
export const BOOT_KEY = "trickshot:entered";

/**
 * How long the loading stage runs.
 *
 * The fill is theatre. Nothing is loading behind this overlay — the gallery is
 * read on the server and was in the HTML before the first frame — so the bar is
 * a timer with a percentage drawn on it, not a measurement of anything. That is
 * also exactly why it is this short: a fake wait long enough to notice is a fake
 * wait long enough to resent.
 */
const BOOT_MS = 1_600;

/**
 * How often the counter ticks.
 *
 * Sixty milliseconds rather than a frame loop: the readout is meant to step like
 * a terminal counter rather than glide, twenty-odd renders cover the whole stage
 * instead of a hundred, and the short width transition on the bar carries the
 * gap between ticks.
 */
const STEP_MS = 60;

/**
 * Forget the entry, so the gate runs again.
 *
 * Removing the attribute is not optional. The inline probe sets it once per page
 * load and the rule it drives hides the overlay, so clearing only the stored
 * flag would remount a gate that CSS is still holding invisible — leaving the
 * page behind a barrier nobody can see to click.
 *
 * `storage` events never fire in the document that wrote the value, so a mounted
 * `Boot` is told directly, through the same event its subscription already
 * listens for.
 */
export function resetBoot(): void {
  try {
    localStorage.removeItem(BOOT_KEY);
    window.dispatchEvent(new StorageEvent("storage", { key: BOOT_KEY }));
  } catch {
    // Private windows and blocked site data throw on access.
  }
  document.documentElement.removeAttribute("data-boot");
}

/**
 * Runs during parse, before the overlay it hides has been laid out.
 *
 * This is the only thing the gate is allowed to cost a returning visitor. The
 * flag cannot be read during render without the first client render disagreeing
 * with the server's, so the server renders the gate every time and this hides it
 * a few milliseconds later — still before paint, because the browser has not
 * reached the overlay's markup yet.
 */
const PROBE = `try{if(localStorage.getItem(${JSON.stringify(
  BOOT_KEY,
)})==="1"){document.documentElement.setAttribute("data-boot","done")}}catch(e){}`;

/**
 * The rule the probe drives, plus the two decorative animations.
 *
 * Kept here rather than in globals.css because the hide rule is only correct
 * alongside the script that sets its attribute, and splitting a pair like that
 * across files is how one half gets moved and the other silently stops
 * mattering. Both animations are declared inside `no-preference`, so a
 * reduced-motion viewer gets no spin and no bob without a second rule having to
 * undo a first.
 */
const CSS = `
[data-boot="done"] .boot-gate{display:none}
@keyframes boot-spin{to{rotate:360deg}}
@keyframes boot-bob{to{translate:0 -2px}}
@media (prefers-reduced-motion: no-preference){
.boot-rings{animation:boot-spin 42s linear infinite}
.boot-sprite{animation:boot-bob 780ms steps(2,jump-none) infinite alternate}
}`;

/**
 * The sprite, as a 15x13 bitmap.
 *
 * Four candles and their wicks, in the two colours the chart paints fills in —
 * the thing being gated, drawn at the size it would have had on a machine that
 * could only afford this many pixels. A map of characters rather than a path or
 * a file: it is legible in the source, it costs no request, and anyone can
 * redraw it by typing.
 */
const SPRITE = [
  ".....s.........",
  ".a...s.........",
  ".a..sss......s.",
  "aaa.sss......s.",
  "aaa.sss..a..sss",
  "aaa.sss..a..sss",
  "aaa.sss.aaa.sss",
  "aaa..s..aaa.sss",
  "aaa..s..aaa.sss",
  ".a...s..aaa..s.",
  ".a......aaa..s.",
  "........aaa....",
  ".........a.....",
];

function Sprite() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 15 13"
      shapeRendering="crispEdges"
      className="boot-sprite h-[52px] w-[60px]"
    >
      {SPRITE.flatMap((row, y) =>
        [...row].map((cell, x) =>
          cell === "." ? null : (
            <rect
              key={`${x}-${y}`}
              x={x}
              y={y}
              width="1"
              height="1"
              fill={cell === "a" ? "var(--color-amber)" : "var(--color-signal)"}
            />
          ),
        ),
      )}
    </svg>
  );
}

/** A corner of the HUD. Chrome only — it says where you are and nothing more. */
function Corner({
  children,
  className,
}: {
  children: ReactNode;
  className: string;
}) {
  return (
    <span
      aria-hidden
      className={`pointer-events-none absolute font-mono text-[9px] tracking-[0.24em] text-tx3 lowercase ${className}`}
    >
      {children}
    </span>
  );
}

type Stage = "load" | "gate";

/**
 * The way in.
 *
 * Two stages: a loading screen that is not loading anything, and a gate that
 * waits for a real click. It is charming once, which is the whole reason the
 * entry is remembered — the fourth visit in an afternoon is where a splash
 * screen stops being a flourish and becomes an obstacle between someone and the
 * chart they came to watch.
 *
 * HYDRATION. Nothing here reads `localStorage` during render, which is the one
 * move that guarantees a mismatch: the server cannot see it, so the markup it
 * produced would disagree with the first client render every time. The flag
 * arrives through `useStoredFlag`, whose server snapshot is the same `false` the
 * server rendered from, so the hydration pass matches and the stored value lands
 * on the re-render immediately after. The visible cost of that honesty — a
 * returning visitor's HTML containing a gate they already passed — is paid by
 * the probe above, which hides it during parse rather than after React boots.
 */
export function Boot({ onDone }: { onDone?: () => void }) {
  const [entered, setEntered] = useStoredFlag(BOOT_KEY, false);
  const [stage, setStage] = useState<Stage>("load");
  const [progress, setProgress] = useState(0);
  const enter = useRef<HTMLButtonElement>(null);
  const fired = useRef(false);

  /* Fired once the page belongs to the user, whether that took a click or was
     settled on an earlier visit. `onDone` is far more useful to an integrator as
     "the page is visible now" than as "a button was pressed", and the two only
     differ for someone who has already been here. */
  useEffect(() => {
    if (!entered || fired.current) return;
    fired.current = true;
    onDone?.();
  }, [entered, onDone]);

  useEffect(() => {
    if (entered || stage !== "load") return;
    const start = Date.now();
    const id = setInterval(() => {
      const done = Math.min(1, (Date.now() - start) / BOOT_MS);
      setProgress(done);
      if (done >= 1) {
        clearInterval(id);
        setStage("gate");
      }
    }, STEP_MS);
    return () => clearInterval(id);
  }, [entered, stage]);

  /* A gate you can scroll behind lifts to reveal a page already parked halfway
     down it. The previous inline value is restored rather than cleared, in case
     anything else is holding the document at the same time.
     The attribute is consulted as well as the flag: a returning visitor hydrates
     one render with `entered` still false, and locking the document for that one
     render would flicker their scrollbar for a gate they never saw. */
  useEffect(() => {
    if (entered || document.documentElement.dataset.boot === "done") return;
    const held = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden";
    return () => {
      document.documentElement.style.overflow = held;
    };
  }, [entered]);

  /* Focus lands on the way in as soon as there is one, so the gate is passable
     without a mouse and the ring is drawn on the only control that matters. */
  useEffect(() => {
    if (stage === "gate") enter.current?.focus();
  }, [stage]);

  /* The gate has exactly one destination, so Tab is answered by putting focus
     back on it. Without this, Tab walks into the page behind an opaque overlay
     and moves a focus ring nobody can see through controls nobody can reach. */
  useEffect(() => {
    if (entered) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      e.preventDefault();
      enter.current?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [entered]);

  if (entered) return null;

  const pct = Math.round(progress * 100);

  return (
    <>
      {/* Order is load-bearing: the rule, then the script that switches it on,
          then the markup both of them are about. */}
      <style dangerouslySetInnerHTML={{ __html: CSS }} />
      <script dangerouslySetInnerHTML={{ __html: PROBE }} />
      <noscript>
        {/* Nothing below can clear the gate without JavaScript, and a splash
            screen is not worth locking someone out of the page for. */}
        <style
          dangerouslySetInnerHTML={{ __html: ".boot-gate{display:none}" }}
        />
      </noscript>

      {/* The film sits over this screen exactly as it sits over the page, so
          entering reads as a curtain lifting rather than a texture switching on.
          Both texture layers are inert, so the control under them stays live. */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label="trickshot entry"
        className="boot-gate grain scanlines fixed inset-0 z-[60] flex flex-col items-center justify-center overflow-hidden bg-ink-900 px-6"
      >
        <Corner className="top-4 left-4">[ trickshot ]</Corner>
        <Corner className="top-4 right-4">
          stage_{stage === "load" ? "01" : "02"}/02
        </Corner>
        <Corner className="bottom-4 left-4">solana / replay / mp4</Corner>
        <Corner className="right-4 bottom-4">
          <span className="blink">_</span>
        </Corner>

        {stage === "load" ? (
          <div className="flex w-full max-w-[420px] flex-col items-center gap-6">
            <Sprite />
            <div className="w-full">
              <div className="flex items-baseline justify-between gap-4">
                <span className="font-mono text-[12px] font-medium tracking-[0.14em] text-amber lowercase sm:text-[13px]">
                  &gt; please_wait.../
                  <span aria-hidden className="blink ml-0.5 inline-block">
                    _
                  </span>
                </span>
                <span className="tnum font-mono text-[12px] font-bold text-amber sm:text-[13px]">
                  {String(pct).padStart(3, "0")}%
                </span>
              </div>
              {/* Deliberately not `Readout`: the same grammar — square, amber
                  hairline, 2px inset, one soft glow — at the scale of a screen
                  rather than the scale of a line inside a panel. */}
              <div
                role="progressbar"
                aria-label="please wait"
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
                className="mt-3 h-5 w-full border border-amber/60 bg-ink-900 p-[2px]"
              >
                <div
                  className="h-full bg-amber shadow-[0_0_14px_var(--color-amber)] transition-[width] duration-100 ease-linear"
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>
          </div>
        ) : (
          <>
            {/* Concentric dashed rings: one repeating radial gradient draws the
                rings, one repeating conic gradient masks them into dashes.
                Square and oversized, so the rotation never swings a corner of
                the box into view. */}
            <div
              aria-hidden
              className="boot-rings pointer-events-none absolute top-1/2 left-1/2 h-[140vmax] w-[140vmax] -translate-x-1/2 -translate-y-1/2"
              style={
                {
                  backgroundImage:
                    "repeating-radial-gradient(circle at 50% 50%, color-mix(in srgb, var(--color-amber) 50%, transparent) 0 1px, transparent 1px 26px)",
                  WebkitMaskImage:
                    "repeating-conic-gradient(from 0deg at 50% 50%, #000 0 2.2deg, transparent 2.2deg 6deg)",
                  maskImage:
                    "repeating-conic-gradient(from 0deg at 50% 50%, #000 0 2.2deg, transparent 2.2deg 6deg)",
                } as CSSProperties
              }
            />
            {/* The fade is painted, not masked. Doing it on the rings themselves
                would need a second mask layer and `mask-composite: intersect`,
                which is newer than the floor the rest of this CSS assumes; black
                over black costs nothing and cannot fail. The inner disc is what
                keeps the rings off the type. */}
            <div
              aria-hidden
              className="pointer-events-none absolute inset-0"
              style={{
                background:
                  "radial-gradient(circle at 50% 50%, var(--color-ink-900) 0 96px, transparent 260px), radial-gradient(circle at 50% 50%, transparent 38%, var(--color-ink-900) 78%)",
              }}
            />

            <div className="relative flex flex-col items-center gap-7">
              <span className="font-display text-[34px] leading-none text-spray lowercase sm:text-[44px]">
                trickshot
              </span>
              {/* The accessible name is the visible word. No `aria-label` here:
                  a cleaned-up one would no longer contain the text on the
                  control, which is the thing voice control listens for. */}
              <button
                ref={enter}
                type="button"
                onClick={() => setEntered(true)}
                className="brackets relative cursor-pointer border border-amber bg-amber/5 px-8 py-4 font-mono text-[13px] font-bold tracking-[0.2em] text-amber lowercase transition-colors hover:bg-amber/15 sm:text-[15px]"
                style={
                  {
                    "--bracket": "var(--color-amber)",
                    "--bracket-len": "16px",
                  } as CSSProperties
                }
              >
                start_replay
                <span aria-hidden className="blink ml-1 inline-block">
                  _
                </span>
              </button>
              <span className="font-mono text-[9px] tracking-[0.24em] text-tx3 lowercase">
                press_enter_or_click
              </span>
            </div>
          </>
        )}
      </div>
    </>
  );
}
