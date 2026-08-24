"use client";

import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { cx } from "@/components/ui";

/* ------------------------------------------------------------------ shared */

/**
 * `useLayoutEffect` on the client, `useEffect` on the server.
 *
 * Every component in here is a client component that Next still renders on the
 * server, and React warns that `useLayoutEffect` does nothing during that pass.
 * The warning is right but the hook is still the correct one on the client:
 * `SplitText` hides its glyphs in a layout effect precisely so the hiding lands
 * before the browser paints, and a plain effect would flash the finished line
 * before the reveal every time the component mounts.
 */
const useIsoLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

const MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function subscribeToMotion(onChange: () => void) {
  const query = window.matchMedia(MOTION_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/**
 * Whether the viewer has asked for less movement.
 *
 * Through `useSyncExternalStore` for the same reason `useStoredFlag` uses it:
 * the value cannot be read during the server render, and seeding it from an
 * effect makes the first client render disagree with the server's. The server
 * snapshot is `false`, which is safe here because every device below renders
 * its finished state first and only animates once mounted — so the two renders
 * agree whatever the preference turns out to be.
 *
 * Exported because it is genuinely reusable and this file is the first place
 * that needed it; if `ui.tsx` ever grows its own, delete this one rather than
 * letting the two drift apart.
 */
export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribeToMotion,
    () => window.matchMedia(MOTION_QUERY).matches,
    () => false,
  );
}

/**
 * Whether scroll position can be watched at all.
 *
 * Both devices below are triggered by scrolling into view, so where there is no
 * observer there is no trigger, and the honest answer is to leave the finished
 * text alone rather than to hide it and wait for an event that is never coming.
 * That is the same end state `prefers-reduced-motion` asks for, which is why it
 * reads as a deliberate fallback rather than as a failure.
 *
 * Safe to call while rendering: it returns `false` on the server, and both
 * devices render their finished state on the server regardless, so the client's
 * first render agrees with it either way.
 */
function canObserve(): boolean {
  return typeof IntersectionObserver !== "undefined";
}

/**
 * Fires once, when enough of the element has been scrolled into view.
 *
 * The reference gates its typewriter blocks on `data-trigger-start="75|90|100"`
 * and this is that number, as a 0..1 ratio.
 *
 * The height check is the part that is easy to leave out and then never notice:
 * an element taller than `threshold` of the viewport can never reach that
 * intersection ratio, so a long printed paragraph on a short window would sit
 * blank for as long as the visitor cared to wait. Such a block counts as
 * arrived the moment any of it is on screen.
 *
 * Once seen it stays seen and the observer is dropped — text that re-typed
 * itself every time it scrolled past would be a different and much worse
 * device.
 */
function useInView(
  ref: RefObject<Element | null>,
  threshold: number,
  enabled: boolean,
): boolean {
  const [seen, setSeen] = useState(false);

  useEffect(() => {
    if (!enabled || seen || !canObserve()) return;
    const el = ref.current;
    if (!el) return;

    const want = Math.min(Math.max(threshold, 0), 1);
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const root = entry.rootBounds?.height ?? window.innerHeight;
          const unreachable = entry.boundingClientRect.height > root * want;
          if (
            entry.intersectionRatio >= want ||
            (unreachable && entry.isIntersecting)
          ) {
            setSeen(true);
            observer.disconnect();
            return;
          }
        }
      },
      // Both ends: `0` catches the oversized block above, `want` the normal one.
      { threshold: [0, want] },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, threshold, enabled, seen]);

  return seen;
}

/* ------------------------------------------------------------------- print */

type PrintPhase = "idle" | "measure" | "print" | "done";

/**
 * The typewriter block.
 *
 * Prints its text a character at a time when it scrolls into view, then stops
 * being anything at all — no residual wrapper, no pinned box, just the string.
 *
 * The measurement is the whole trick, and it is why this is a component rather
 * than four lines at a call site. A block that grows as it types pushes
 * everything under it down the page on every frame, which reads as a layout
 * bug that happens to spell something. So the finished text is laid out first,
 * the wrapper's own width and height are written onto it, and only then is the
 * text clipped back to nothing and typed into a box that already knows how big
 * it will end up. Nothing below it moves.
 *
 * Three consequences of that order, all deliberate:
 *
 * - The finished text is what renders on the server and before the observer
 *   fires, so the string is in the HTML, survives with no JavaScript, and the
 *   reduced-motion path is simply never leaving that state.
 * - Measuring waits for `document.fonts.ready`. The UI face loads with
 *   `display: swap`, and a box measured in the fallback face and then pinned
 *   would clip its own last line the moment Martian Mono arrived.
 * - The pinned size is released again on the last character. Holding a box at
 *   the pixel width of one viewport is only correct while something is moving
 *   inside it; afterwards it is a static block that has stopped being
 *   responsive for no reason.
 */
export function Print({
  text,
  speed = 14,
  trigger = 0.6,
  caret = true,
  raw = false,
  onDone,
  className,
}: {
  /** A string rather than a node: this device works by slicing it. */
  text: string;
  /**
   * Milliseconds per character — the reference's `data-speed`, whose authored
   * values run 3 (a burst) to 20 (a considered line). Smaller is faster.
   */
  speed?: number;
  /** How much of the block must be on screen before it starts, 0..1. */
  trigger?: number;
  /** A terminal caret parked at the end of the line. */
  caret?: boolean;
  /** Opt out of the house lowercase, for a line carrying a mint or a symbol. */
  raw?: boolean;
  /** Called once, on the last character — for chaining one line into the next. */
  onDone?: () => void;
  className?: string;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const reduced = usePrefersReducedMotion();
  const inView = useInView(wrapRef, trigger, !reduced);

  const [phase, setPhase] = useState<PrintPhase>("idle");
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [shown, setShown] = useState(0);

  // A new string starts a new print. Derived during render rather than in an
  // effect because the alternative renders the old text's tail for a frame
  // first, and this component's entire job is that nothing flickers. The
  // rotating status ticker changes `text` on a timer, so this is the normal
  // path, not an edge case.
  const [source, setSource] = useState(text);
  if (source !== text) {
    setSource(text);
    setPhase("idle");
    setSize(null);
    setShown(0);
  }

  // Held in a ref so that a caller passing an inline arrow — which is every
  // caller — does not restart the printer on each of its own renders.
  const doneRef = useRef(onDone);
  useEffect(() => {
    doneRef.current = onDone;
  });

  useEffect(() => {
    if (reduced || !inView || phase !== "idle") return;
    let alive = true;
    const begin = () => {
      if (alive) setPhase("measure");
    };
    const fonts = typeof document === "undefined" ? undefined : document.fonts;
    // The rejection handler is the same call: a font that failed to load is
    // still a font that is not going to change the box later.
    if (fonts && fonts.status !== "loaded") void fonts.ready.then(begin, begin);
    else begin();
    return () => {
      alive = false;
    };
  }, [inView, reduced, phase]);

  useEffect(() => {
    if (phase !== "measure") return;
    const el = wrapRef.current;
    if (!el) return;
    // Rounded up rather than to the nearest: a box a third of a pixel short of
    // its own contents clips the descenders off the last line, and a pixel of
    // slack cannot change where the text wraps.
    const box = el.getBoundingClientRect();
    setSize({ w: Math.ceil(box.width), h: Math.ceil(box.height) });
    setShown(0);
    setPhase("print");
  }, [phase]);

  // Code points rather than UTF-16 units, so a slice can never land in the
  // middle of a surrogate pair and print half a character.
  const glyphs = useMemo(() => [...text], [text]);

  useEffect(() => {
    if (phase !== "print") return;
    // Recounted here rather than closing over `glyphs`: a memo is a cache, not
    // a guarantee, and a fresh array identity in the dependency list would
    // restart the line from its first character mid-print.
    const total = [...text].length;
    const started = performance.now();
    const step = Math.max(speed, 1);
    let frame = 0;
    let last = -1;

    // The character count is computed from elapsed time rather than
    // incremented per frame, so the line takes the same wall-clock time on a
    // machine that drops frames — which matters here, because the recorder is
    // capturing this at a fixed rate and the MP4 has to match what the page
    // did.
    const tick = (now: number) => {
      const n = Math.min(total, Math.floor((now - started) / step));
      if (n !== last) {
        last = n;
        setShown(n);
      }
      if (n >= total) {
        setPhase("done");
        setSize(null);
        doneRef.current?.();
        return;
      }
      frame = requestAnimationFrame(tick);
    };

    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [phase, text, speed]);

  const printing = phase === "print";

  return (
    <div
      ref={wrapRef}
      className={cx("relative", raw ? undefined : "lowercase", className)}
      style={size ? { width: `${size.w}px`, height: `${size.h}px` } : undefined}
    >
      {/* While the visible text is a fragment of a word, the whole string is
          offered to a screen reader instead — a caption read out one letter
          per frame is noise. This copy is positioned out of flow, so it cannot
          affect the box that was just measured. */}
      {printing && <span className="sr-only">{text}</span>}
      {/* `h-full` is what makes the `overflow-hidden` mean anything: the
          pinned size is on the wrapper, so without it this element sizes to
          its own contents and clips nothing. The box is measured around the
          finished text and cannot normally be exceeded — this is the guard for
          the frame where a browser wraps a prefix one line deeper than it
          wraps the whole string. Against an auto-height wrapper, in every
          phase where nothing is pinned, a percentage height resolves to auto
          and this is inert. */}
      <span
        aria-hidden={printing || undefined}
        className="block h-full overflow-hidden"
      >
        {printing ? glyphs.slice(0, shown).join("") : text}
        {/* Rendered in every phase, including the measured one. The caret is a
            character wide, so one that appeared only while typing could push
            the last word onto a line the measured box has no room for. */}
        {caret && (
          <span aria-hidden className="blink ml-px inline-block select-none">
            _
          </span>
        )}
      </span>
    </div>
  );
}

/* --------------------------------------------------------------- splittext */

/**
 * Per-character reveal.
 *
 * The string is rewritten into a span per word and a span per glyph, both
 * `inline-block` so each one can carry its own opacity and offset, and each
 * glyph's transition is delayed by its position — the stagger that makes a
 * line read as arriving rather than appearing.
 *
 * Two things a naive split breaks and this one does not:
 *
 * - Selection and copy. The spaces between words are rendered as real text
 *   nodes between the word spans rather than implied by a margin, so selecting
 *   the line and copying it gives back the sentence with its spaces in it.
 * - Screen readers. A hundred one-character spans is a hundred announcements,
 *   so the glyphs are `aria-hidden` and the wrapper carries the whole string as
 *   its `aria-label`.
 *
 * Under reduced motion nothing is ever hidden, which is also what renders on
 * the server: the glyphs start visible and are hidden in a layout effect, so
 * the line is readable in the HTML and with no JavaScript at all.
 */
export function SplitText({
  text,
  stagger = 18,
  duration,
  trigger = 0.4,
  raw = false,
  className,
}: {
  text: string;
  /** Milliseconds between one glyph starting and the next. */
  stagger?: number;
  /**
   * How long one glyph takes. Left unset it reads the house pop duration, so
   * this device retimes with the rest of the app rather than on its own.
   */
  duration?: number;
  /** How much of the line must be on screen before it reveals, 0..1. */
  trigger?: number;
  raw?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const reduced = usePrefersReducedMotion();
  const inView = useInView(ref, trigger, !reduced);
  const [armed, setArmed] = useState(false);

  // Arming is what hides the glyphs, so it is conditional on there being
  // something that can later unhide them.
  useIsoLayoutEffect(() => {
    if (!reduced && canObserve()) setArmed(true);
  }, [reduced]);

  const on = reduced || !armed || inView;

  // The stagger index has to run across the whole string rather than restart
  // at each word, or every word would begin at once and the line would arrive
  // in chunks. The space between two words counts as a character, so the gap
  // in the timing matches the gap on the page.
  const words = useMemo(() => {
    const built: { chars: string[]; from: number }[] = [];
    let from = 0;
    for (const word of text.split(" ")) {
      // Spread rather than `split("")`, so an emoji or an accented glyph is
      // one span and one step of the stagger instead of two halves of a
      // surrogate pair fading in separately.
      const chars = [...word];
      built.push({ chars, from });
      from += chars.length + 1;
    }
    return built;
  }, [text]);

  const shownStyle: CSSProperties = {
    transition:
      "opacity var(--d) var(--ease-out-ref, ease-out), transform var(--d) var(--ease-out-ref, ease-out)",
  };
  // No transition on the way out. Arming happens in a layout effect, one tick
  // after the finished line has rendered, and a transition here would play
  // that as a fade-out of the whole line before the reveal.
  const hiddenStyle: CSSProperties = {
    opacity: 0,
    transform: "translateY(0.18em)",
  };

  return (
    <span
      ref={ref}
      aria-label={text}
      className={cx("inline-block", raw ? undefined : "lowercase", className)}
      style={
        {
          "--d":
            duration === undefined
              ? "var(--transition-duration-ref-pop, 200ms)"
              : `${duration}ms`,
        } as CSSProperties
      }
    >
      {words.map((word, index) => (
        <Fragment key={`${index}-${word.chars.length}`}>
          {index > 0 ? " " : null}
          <span aria-hidden className="inline-block">
            {word.chars.map((char, offset) => (
              <span
                key={offset}
                className="inline-block"
                style={
                  on
                    ? {
                        ...shownStyle,
                        transitionDelay: `${(word.from + offset) * stagger}ms`,
                      }
                    : hiddenStyle
                }
              >
                {char}
              </span>
            ))}
          </span>
        </Fragment>
      ))}
    </span>
  );
}

/* ---------------------------------------------------------------- graffiti */

/**
 * A word with the same word sprayed over it.
 *
 * The reference's whole headline emphasis system: no bold, no colour change on
 * the type itself, just a sticker slapped over one word. It was already here,
 * hand-placed over the `trick_shot` wordmark, and it is exactly the kind of
 * thing that gets copied to a second heading with slightly different numbers
 * and then drifts. This is that placement with the numbers as props.
 *
 * The word underneath stays the real, selectable, announced text; the spray
 * copy is `aria-hidden` decoration on top of it. `spray` is a type colour and
 * this is type, which is the one place it is allowed.
 */
export function Graffiti({
  children,
  word,
  rotate = -6,
  dx = 0,
  dy = -0.04,
  scale = 1.25,
  edge = false,
  className,
}: {
  /** The heading word itself. This is what gets read and copied. */
  children: ReactNode;
  /** The sprayed copy, when it should differ in case — "SHOT" over "shot". */
  word?: string;
  /** Degrees. Negative leans left, which is where most of them sit. */
  rotate?: number;
  /** Nudge, in ems of the sprayed word, from dead centre. */
  dx?: number;
  dy?: number;
  /** Size of the spray relative to the word under it. */
  scale?: number;
  /**
   * The reference's misregistered print: a yellow hairline around the pink and
   * a red copy knocked down and to the right. Off by default because it is
   * loud, and at small sizes the stroke closes up the counters.
   */
  edge?: boolean;
  className?: string;
}) {
  const over = word ?? (typeof children === "string" ? children : undefined);
  return (
    <span className={cx("relative inline-block", className)}>
      {children}
      {over !== undefined && (
        <span
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-1/2 font-display leading-none whitespace-nowrap text-spray select-none"
          style={{
            fontSize: `${scale}em`,
            // Read right to left: rotate about the word's own centre, nudge it,
            // then pull it back by half its size so it sits over the word
            // rather than starting at the word's midpoint.
            transform: `translate(-50%, -50%) translate(${dx}em, ${dy}em) rotate(${rotate}deg)`,
            ...(edge
              ? {
                  WebkitTextStrokeWidth: "0.25px",
                  WebkitTextStrokeColor: "var(--color-mint)",
                  textShadow: "1px 3px 0 var(--color-signal)",
                }
              : null),
          }}
        >
          {over}
        </span>
      )}
    </span>
  );
}

/* ------------------------------------------------------------------ binary */

/**
 * A string of text, printed as the bits of its characters.
 *
 * Decoration that happens to be true — the reference fills its dead corners
 * with `1110111 1100101 ...` and it says "we are blurr" if anyone bothers.
 * Hover gives the plaintext, so it is a small reward rather than a puzzle.
 *
 * The groups are deliberately not zero-padded. The reference's own string
 * renders a space as `100000`, six digits, because it is a plain radix-2
 * conversion and everything below `?` comes out short; padding them all to
 * seven would be tidier and would no longer be the thing being copied.
 *
 * `aria-hidden`, because there is no reading of this out that is worth a
 * listener's time.
 */
export function Binary({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const bits = useMemo(
    () => [...text].map((char) => (char.codePointAt(0) ?? 0).toString(2)).join(" "),
    [text],
  );

  return (
    <div
      aria-hidden
      title={text}
      className={cx(
        // Justified inside a 26ch column, which is what turns a run of digits
        // into a block with an edge on both sides. The spaces between groups
        // are the only break opportunities, so the groups stay whole — no
        // `break-all` here, it would split a character in half.
        "glow-text max-w-[26ch] p-0.5 text-justify font-mono text-[10px] leading-[1.2] text-amber",
        className,
      )}
    >
      {bits}
    </div>
  );
}

/* ------------------------------------------------------------------- fence */

/**
 * A credit chip inside a comment fence.
 *
 * `<:// developed by ... ://>`, at nine pixels, in green. Four characters of
 * punctuation, and one of the reference's signatures — the page talking about
 * itself in the margin of its own source. Stack two or three in a `gap-2`
 * column, which is how they are always used.
 *
 * The fences are `aria-hidden` so the credit is announced as the sentence it
 * is rather than as punctuation.
 */
export function Fence({
  children,
  raw = false,
  className,
}: {
  children: ReactNode;
  raw?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cx(
        "font-mono text-[9px] leading-[1.2] tracking-[0.08em] text-amber",
        raw ? undefined : "lowercase",
        className,
      )}
    >
      <span aria-hidden className="select-none">
        {"<:// "}
      </span>
      {children}
      <span aria-hidden className="select-none">
        {" ://>"}
      </span>
    </div>
  );
}
