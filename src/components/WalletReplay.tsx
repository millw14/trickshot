"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  fetchHistory,
  fetchRelated,
  type RelatedReport,
  type Replay,
  type ReplayPoint,
  type TokenHistory,
} from "@/lib/replay";
import { usdCompact } from "@/lib/format";
import { bestContainer, record, save } from "@/lib/record";
import {
  captureTrack,
  play as playCue,
  prepare as prepareSound,
  rearm as rearmSound,
} from "@/lib/sound";
import {
  prepare as prepareMusic,
  start as startMusic,
  stop as stopMusic,
} from "@/lib/music";
import {
  Chip,
  Copy,
  cx,
  Frame,
  Label,
  Readout,
  Stat,
  useAutoPlay,
  useEffects,
  useStoredFlag,
} from "./ui";

/**
 * One wallet's trades on one token, played back on the real chart.
 *
 * Built to be screen-recorded, and every choice follows from that: the same
 * lightweight-charts renderer the token page uses, so a capture matches what
 * people already recognise; a bar width chosen from the window the wallet
 * actually traded in, so a launch that runs in ninety seconds is not two
 * frames; the wallet's own buys and sells marked on the bars as they happen;
 * and playback that LOOPS, so a recording can be trimmed anywhere without
 * hunting for the start.
 *
 * The chart is fed a growing slice of the candles rather than being scrolled,
 * which is what makes the replay read as the token forming rather than as a
 * viewport moving across finished history.
 */
let lwcChunk: Promise<typeof import("lightweight-charts")> | null = null;
function loadLwc() {
  lwcChunk ??= import("lightweight-charts");
  return lwcChunk;
}

const SPEEDS = [1, 2, 4, 8] as const;
/**
 * Bar widths offered, as multiples of the one the replay was built at.
 *
 * Only coarser. Merging bars is arithmetic on data already in the browser and
 * happens between frames; a FINER bar is a different series — they are stored
 * per mint and interval — so it would mean going back to the chain and waiting.
 */
const ZOOMS = [1, 2, 4, 8] as const;

/**
 * The two fill colours, as hex for text and as channels for a gradient.
 *
 * In one place because the same fill is painted three times — the DOM label,
 * the canvas label, and the wash behind both — and they had drifted apart:
 * the live page said acid yellow for a buy while the recorded file said green.
 * The whole value of the export is that the file matches the screen.
 */
const BUY = { hex: "#2fec2f", rgb: "47, 236, 47" } as const;
const SELL = { hex: "#f61b5c", rgb: "246, 27, 92" } as const;

/**
 * The family the canvas draws in.
 *
 * Read off the same custom property the DOM uses rather than written out, so
 * the recording cannot end up in a different face from the screen: the DOM
 * stack includes `Martian Mono Fallback` (local Arial at size-adjust 157.02%)
 * and a hand-written canvas stack that omits it draws visibly smaller. Cached,
 * because this is called four times per frame.
 */
let monoCache: string | null = null;
function mono(weight: number, px: number): string {
  monoCache ??= (() => {
    const held = getComputedStyle(document.documentElement)
      .getPropertyValue("--font-mono-ui")
      .trim();
    return `${held ? `${held}, ` : ""}ui-monospace, "SF Mono", monospace`;
  })();
  return `${weight} ${px}px ${monoCache}`;
}

/**
 * Merge every `factor` bars into one.
 *
 * The open comes from the first bar in the group and the close from the last,
 * with the extremes carried across all of them, which is what a wider bar of
 * the same trades is. The PnL curve is sampled rather than combined: each
 * point is already the wallet's running position at that bar, so the right
 * value for a merged bar is simply the last one inside it.
 */
function coarsen(d: Replay | null, factor: number): Replay | null {
  if (!d || factor <= 1 || d.candles.length === 0) return d;
  const interval = d.interval * factor;

  const candles: Replay["candles"] = [];
  const points: Replay["points"] = [];
  let bucket = -1;

  d.candles.forEach((c, i) => {
    const t = Math.floor(c.t / interval) * interval;
    const last = candles[candles.length - 1];
    if (!last || t !== bucket) {
      bucket = t;
      candles.push({ ...c, t });
      if (d.points[i]) points.push(d.points[i]);
      return;
    }
    last.h = Math.max(last.h, c.h);
    last.l = Math.min(last.l, c.l);
    last.c = c.c;
    last.v += c.v;
    // Later point in the same bucket wins: it is the more recent position.
    if (d.points[i]) points[points.length - 1] = d.points[i];
  });

  return { ...d, interval, candles, points };
}
/** Bar width for a label: 15s, 5m, 2h. */
function barLabel(sec: number): string {
  if (sec >= 3_600) return `${(sec / 3_600).toFixed(sec % 3_600 ? 1 : 0)}h`;
  if (sec >= 60) return `${Math.round(sec / 60)}m`;
  return `${Math.round(sec)}s`;
}
/** Pixels per bar. Fixed, so the replay scrolls instead of squeezing. */
const BAR_SPACING = 9;
/**
 * Real milliseconds one bar takes to form at 1x.
 *
 * Long enough that the bar visibly grows rather than blinking into place —
 * the whole point of animating it — and short enough that a token's first few
 * minutes still replay in a recordable span.
 */
const STEP_MS = 600;

type Mode = "candles" | "line";

/** One fill announcing itself over the chart. */
interface Flash {
  id: number;
  isBuy: boolean;
  usd: number;
  /** Market cap at the bar it landed on, already converted. */
  cap: number;
  /** Stacking offset, so a buy and a sell in one bar do not sit on top of
   *  each other. */
  slot: number;
  /** Which wallet, when a cluster is being replayed. */
  who?: string;
  /**
   * `enter` for one frame so the transition has somewhere to come from, then
   * `shown`, then `out` — either when its time is up or when the next fill
   * needs the space.
   */
  phase: "enter" | "shown" | "out";
  /** When it appeared, so it can retire itself. */
  bornAt: number;
  /** When it started leaving. The recorder fades from here. */
  outAt?: number;
}

let flashId = 0;
/** How long a label holds before it leaves of its own accord. */
const FLASH_MS = 1_400;

/**
 * Redenominate the candles from price to market cap.
 *
 * Done once at the boundary rather than at each draw: the chart, the crosshair,
 * the axis and the ATH line then all read the same number, and nothing
 * downstream has to know a conversion happened. A market cap is what anyone
 * watching a recording actually recognises — "it ran to four million" means
 * something, "it ran to 0.0000042" does not.
 *
 * Supply is constant over a replay, so scaling every OHLC value by it leaves
 * the shape of the chart untouched. With no supply figure the prices stand
 * as they are rather than collapsing the chart to zero.
 */
function toMarketCap(d: Replay): Replay {
  if (!(d.supply > 0)) return d;
  const s = d.supply;
  return {
    ...d,
    candles: d.candles.map((c) => ({
      ...c,
      o: c.o * s,
      h: c.h * s,
      l: c.l * s,
      c: c.c * s,
    })),
  };
}

/** Market cap for an axis label: $1.2M, $940K, $8.4K. */
function capLabel(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return "$0";
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toFixed(0)}`;
}

/**
 * Market cap when we have supply, price when we do not.
 *
 * A price axis with nine decimals is unreadable at a glance and a market cap
 * axis with nine decimals is nonsense, so the format follows the units the
 * data is actually in.
 */
const capFormat = { type: "custom" as const, formatter: capLabel, minMove: 1 };
const priceFormat = { type: "price" as const, precision: 9, minMove: 1e-9 };

export function WalletReplay({
  mint,
  wallet,
  label,
  preloaded,
  canCompute = false,
  autoClip = false,
  onClose,
}: {
  mint: string;
  wallet: string;
  label?: string;
  /**
   * The history this replay needs, when the page already has it.
   *
   * Opening a replay used to refetch exactly what the page had just fetched,
   * and the wallet path is not cached by mint alone, so it ran the whole
   * reconstruction a second time.
   */
  preloaded?: TokenHistory;
  /** Linked wallets are worked out where writes are possible; read anywhere. */
  canCompute?: boolean;
  /**
   * Record and save the clip as soon as the chart can be recorded, without
   * anyone pressing anything.
   *
   * For the one-shot path, where a wallet and a mint are the whole input and
   * the answer wanted is the file. It fires ONCE per mounted replay — see
   * `autoFired` — because the recorder sets state this would otherwise watch,
   * and a second pass would start over the top of the first.
   */
  autoClip?: boolean;
  onClose: () => void;
}) {
  const [raw, setRaw] = useState<Replay | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  /**
   * What the chart actually draws. `raw` is what the server sent; every bar
   * width offered is derived from it without another request.
   */
  const data = useMemo(() => coarsen(raw, zoom), [raw, zoom]);
  const [at, setAt] = useState(0);
  /**
   * Starts false and is turned on when the data lands.
   *
   * The FIRST play always happens — a replay that opens paused on an empty
   * frame reads as broken. The toggle governs what happens when it loops.
   */
  const [playing, setPlaying] = useState(false);
  /**
   * Bumped whenever the chart is rebuilt, purely to re-run the paint effect.
   *
   * This was `setAt((i) => i)`, which sets the same value — React bails out of
   * the render, so nothing repainted into the new series. The chart is rebuilt
   * exactly when the data arrives (`asCap` flips as supply becomes known), so
   * the first paint was the one being lost, and the replay sat blank until
   * some unrelated click forced a render.
   */
  const [chartBuilt, setChartBuilt] = useState(0);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(2);
  const [mode, setMode] = useState<Mode>("candles");
  const [effectsOn, setEffectsOn] = useEffects();
  /**
   * Whether the replay LOOPS. The first play always happens; this decides
   * whether it starts over at the end or holds on the final bar, which is what
   * you want once a recording is done.
   */
  const [autoPlay, setAutoPlay] = useAutoPlay();
  const [soundOn, setSoundOn] = useStoredFlag("trickshot:sound");
  /**
   * The music bed, off unless asked for.
   *
   * The only toggle on the page that defaults OFF, for two reasons: audio that
   * starts itself the moment a modal opens is hostile, and the beds are a
   * minute of MP3 each — an order of magnitude larger than every cue in
   * `sound.ts` put together — so a visitor who never turns it on never pays
   * for it.
   */
  const [musicOn, setMusicOn] = useStoredFlag("trickshot:music", false);
  /**
   * The highest $20K step the fanfare has already sounded for.
   *
   * A high-water mark rather than the last value, so a wallet that dips and
   * recovers does not sound the same step twice — it fires on GAINING another
   * twenty thousand, not on wobbling across a line.
   */
  const tier = useRef(0);
  /**
   * The best the wallet has been worth so far, and how many $20K steps it has
   * given back from it. The mirror of `tier`, and kept separately because a
   * drawdown is measured from the high rather than from zero.
   */
  const peak = useRef(0);
  const dip = useRef(0);
  /** Whether this pass has already sounded its ending. */
  const finale = useRef(false);
  /** Null when not recording; otherwise 0..1. */
  const [clipping, setClipping] = useState<number | null>(null);
  const abortClip = useRef(false);
  /**
   * The playhead, readable from outside React's render cycle.
   *
   * The recorder runs in an async loop that closes over its starting state;
   * without this it would watch an `at` frozen at zero and never finish.
   */
  const atRef = useRef(0);
  const doneRef = useRef(false);
  /** What is floating over the chart right now, for the recorder to redraw. */
  const flashesRef = useRef<Flash[]>([]);
  /**
   * Fills currently animating over the chart.
   *
   * Held in state rather than drawn into the canvas because the chart library
   * owns that canvas — anything painted there is wiped on the next update, and
   * a fill's flash has to outlive the bar that produced it.
   */
  const [flashes, setFlashes] = useState<Flash[]>([]);
  /**
   * Wallets this one appears to be operating with. Never fetched on open —
   * it reads other wallets' histories, and a replay should not wait for that.
   */
  const [related, setRelated] = useState<RelatedReport | null>(null);
  const [findingRelated, setFindingRelated] = useState(false);
  /** Null until asked; false when this wallet has no graph to show. */
  const [hasGraph, setHasGraph] = useState<boolean | null>(null);
  const [folded, setFolded] = useState<Set<string>>(new Set());
  /** Which wallet the loaded data belongs to, so a cluster change is not
   *  mistaken for a wallet change. */
  const subject = useRef("");
  /** Whether the loaded candles are market caps. Drives the axis format, so
   *  the chart is rebuilt once when it flips on load. */
  const asCap = (data?.supply ?? 0) > 0;

  /** Sorted so the same selection in a different order is the same request. */
  const foldedKey = [...folded].sort().join(",");
  const alongside = useMemo(
    () => (foldedKey ? foldedKey.split(",") : []),
    [foldedKey],
  );

  const holder = useRef<HTMLDivElement>(null);
  const api = useRef<{
    chart: {
      remove(): void;
      timeScale(): { scrollToRealTime(): void };
      /** A composed copy of the chart exactly as drawn — axes and all. */
      takeScreenshot(): HTMLCanvasElement;
    };
    series: { setData(rows: unknown[]): void; update(row: unknown): void };
    markers: { setMarkers(m: unknown[]): void } | null;
    lwc: typeof import("lightweight-charts");
    /** Index already painted into THIS series, so a step can append instead of
     *  rebuilding. Lives on the handle because it is only meaningful for the
     *  chart currently mounted — a mode switch builds a fresh, empty one. */
    painted: number;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /**
     * The token is read back off the chain, whole, however old it is — there
     * is no live feed here to fall back to, and it turns out not to be needed:
     * a reconstruction covers the run-up as well as the present.
     */
    const shape = (h: TokenHistory | null): Replay => ({
      /**
       * The server's own bar width, not a constant.
       *
       * This was hardcoded to 15, and everything that buckets by it inherited
       * that: a trade at 12:47 on a two-hour chart was marked at 12:47:00
       * rounded to the nearest 15 seconds, which is not a time any bar sits at,
       * so the marker was dropped and the wallet's trades never appeared on the
       * candles they belonged to.
       */
      interval: h?.interval || 15,
      supply: h?.supply ?? 0,
      candles: h?.candles ?? [],
      trades: h?.trades ?? [],
      points: h?.points ?? [],
    });
    /**
     * A cluster reload is a real request, so it waits a moment: ticking three
     * wallets in a row should fetch once, not three times.
     */
    const load =
      preloaded && alongside.length === 0
        ? Promise.resolve(shape(preloaded))
        : new Promise<void>((r) => {
            timer = setTimeout(r, alongside.length > 0 ? 400 : 0);
          }).then(() => fetchHistory(mint, wallet, 300, alongside).then(shape));
    void load.then((d) => {
      if (cancelled) return;
      setRaw(toMarketCap(d));
      setAt(0);
      /**
       * A different wallet's graph is not this wallet's — but a CLUSTER change
       * is the same wallet, and clearing the selection there would undo the
       * tick that caused the reload.
       */
      if (subject.current !== `${mint}|${wallet}`) {
        subject.current = `${mint}|${wallet}`;
        setRelated(null);
        setFolded(new Set());
      }

      // Always, whatever the toggle says. See `playing`.
      setPlaying(true);
    });
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [mint, wallet, preloaded, alongside]);

  // Build the chart once per display mode. Switching mode swaps the series
  // type, which means a fresh chart rather than a mutated one.
  useEffect(() => {
    let dead = false;
    void (async () => {
      const lwc = await loadLwc();
      if (dead || !holder.current) return;
      holder.current.innerHTML = "";
      const chart = lwc.createChart(holder.current, {
        height: 340,
        layout: {
          background: { color: "transparent" },
          textColor: "#8c8c8c",
          attributionLogo: false,
        },
        grid: {
          vertLines: { color: "rgba(255,255,255,0.04)" },
          horzLines: { color: "rgba(255,255,255,0.04)" },
        },
        rightPriceScale: { borderColor: "rgba(255,255,255,0.08)" },
        timeScale: {
          borderColor: "rgba(255,255,255,0.08)",
          timeVisible: true,
          secondsVisible: true,
          /**
           * Fixed spacing with the right edge pinned — the way a live chart
           * behaves. The first version called fitContent() on every frame,
           * which rescaled the whole range each step, so bars squeezed
           * narrower as the replay ran instead of scrolling past.
           */
          barSpacing: BAR_SPACING,
          /**
           * Half the visible bars of empty space to the right, so the newest
           * bar sits mid-chart with room ahead of it. Pinning it to the right
           * edge left the action crammed against the frame with nowhere for
           * the next move to go — bad to watch and worse to record.
           */
          rightOffset: Math.round(
            (holder.current.clientWidth || 900) / BAR_SPACING / 2,
          ),
          shiftVisibleRangeOnNewBar: true,
          lockVisibleTimeRangeOnResize: true,
        },
        crosshair: { mode: 0 },
        handleScroll: false,
        handleScale: false,
      });
      const series =
        mode === "candles"
          ? chart.addSeries(lwc.CandlestickSeries, {
              upColor: "#2fec2f",
              downColor: "#f61b5c",
              borderVisible: false,
              wickUpColor: "#2fec2f",
              wickDownColor: "#f61b5c",
              priceFormat: asCap ? capFormat : priceFormat,
            })
          : chart.addSeries(lwc.LineSeries, {
              color: "#d8fa06",
              lineWidth: 2,
              priceFormat: asCap ? capFormat : priceFormat,
            });
      api.current = {
        chart: chart as never,
        series: series as never,
        markers: null,
        lwc,
        painted: -1,
      };
      setChartBuilt((n) => n + 1); // repaint into the new series
    })();
    return () => {
      dead = true;
      api.current?.chart.remove();
      api.current = null;
    };
  }, [mode, asCap, zoom]);

  /**
   * The wallet's trades, one marker per bar per side, labelled where there is room.
   *
   * Three things had to go right for this to be readable.
   *
   * TRANSFERS ARE NOT TRADES. Tokens arriving by transfer have no price, so
   * they were drawing as "BUY $0" — and there can be a great many of them:
   * one wallet on this token has 267 transfers against 73 real fills. They are
   * dropped; the chart marks what the wallet bought and sold.
   *
   * FILLS IN THE SAME BAR ARE SUMMED. A router can put a dozen fills inside
   * one bar, and a marker each stacked them into an unreadable pile.
   *
   * LABELS ARE ASSIGNED BY SIZE, NOT BY TIME. Bars are nine pixels apart and
   * "SELL $12.3K" is about seventy, so any two labels within eight bars of
   * each other overlap. Every marker keeps its dot; the TEXT goes to the
   * biggest trades first, and a smaller one inside the space an already
   * labelled trade needs stays a dot. Reading it left to right instead would
   * let a $20 fill claim the space and silently mute the $40,000 one beside it.
   */
  const marks = useMemo(() => {
    if (!data) return [];
    const iv = data.interval;

    /**
     * Grouped per wallet as well as per side once a cluster is being replayed:
     * seeing WHICH wallet bought is most of the point of replaying them
     * together, and summing them into one marker throws it away.
     */
    const grouped = new Map<
      string,
      { time: number; isBuy: boolean; usd: number; wallet?: string | null }
    >();
    for (const t of data.trades) {
      if (t.kind === "transfer" || !(t.usd > 0)) continue;
      const time = Math.floor(t.ts / iv) * iv;
      const who = alongside.length > 0 ? (t.wallet ?? "") : "";
      const key = `${time}:${t.isBuy}:${who}`;
      const at = grouped.get(key) ?? {
        time,
        isBuy: t.isBuy,
        usd: 0,
        wallet: t.wallet,
      };
      at.usd += t.usd;
      grouped.set(key, at);
    }

    const all = [...grouped.values()];
    const label = (g: { isBuy: boolean; usd: number; wallet?: string | null }) =>
      `${g.isBuy ? "BUY" : "SELL"} ${usdCompact(g.usd)}` +
      (alongside.length > 0 && g.wallet ? ` ${g.wallet.slice(0, 4)}` : "");

    /** Rough width of a marker label. The font is ~11px; this is close enough
     *  to keep neighbours apart without measuring text on a canvas. */
    const widthOf = (text: string) => text.length * 6.2 + 10;

    // Buys sit below the bar and sells above it, so the two sides are laid out
    // independently and only collide with their own kind.
    const placed: Record<"buy" | "sell", { bar: number; half: number }[]> = {
      buy: [],
      sell: [],
    };
    const labelled = new Set<string>();

    for (const g of [...all].sort((a, b) => b.usd - a.usd)) {
      const side = g.isBuy ? "buy" : "sell";
      const half = widthOf(label(g)) / 2;
      const bar = g.time / iv;
      const clear = placed[side].every(
        (other) => Math.abs(other.bar - bar) * BAR_SPACING >= other.half + half,
      );
      if (!clear) continue;
      placed[side].push({ bar, half });
      labelled.add(`${g.time}:${g.isBuy}:${g.wallet ?? ""}`);
    }

    // Ascending, because the library requires markers in time order.
    return all
      .sort((a, b) => a.time - b.time || Number(b.isBuy) - Number(a.isBuy))
      .map((g) => ({
        time: g.time,
        position: g.isBuy ? "belowBar" : "aboveBar",
        color: g.isBuy ? "#2fec2f" : "#f61b5c",
        shape: "circle",
        text: labelled.has(`${g.time}:${g.isBuy}:${g.wallet ?? ""}`)
          ? label(g)
          : "",
      }));
  }, [data, alongside]);

  /**
   * A fill lands: wash the chart, float the number.
   *
   * Keyed off the bar index rather than the clock, so scrubbing to a bar
   * replays its fills and a paused chart stays still.
   *
   * A new fill pushes the previous one OUT rather than stacking on it. At
   * eight times speed a busy wallet lands fills faster than a label can finish
   * leaving, and they piled up on top of each other; now the outgoing label
   * fades and keeps drifting from wherever it had got to, which reads as being
   * displaced rather than as two labels fighting.
   */
  useEffect(() => {
    if (!effectsOn || !data) return;
    const bar = data.candles[at];
    if (!bar) return;

    const iv = data.interval;
    const inBar = data.trades.filter(
      (t) =>
        t.kind !== "transfer" &&
        t.usd > 0 &&
        Math.floor(t.ts / iv) * iv === bar.t,
    );
    if (inBar.length === 0) return;

    // Summed per side: a router can put a dozen fills in one bar, and twelve
    // labels climbing the screen together says less than two do.
    const bySide = new Map<string, { isBuy: boolean; usd: number; who?: string }>();
    for (const t of inBar) {
      const who = alongside.length > 0 ? (t.wallet ?? undefined) : undefined;
      const key = `${t.isBuy}:${who ?? ""}`;
      const at = bySide.get(key) ?? { isBuy: t.isBuy, usd: 0, who };
      at.usd += t.usd;
      bySide.set(key, at);
    }

    const born: Flash[] = [...bySide.values()].map((v, i) => ({
      id: (flashId += 1),
      isBuy: v.isBuy,
      usd: v.usd,
      cap: bar.c,
      slot: i,
      who: v.who,
      phase: "enter",
      bornAt: 0,
    }));

    /**
     * Spawned on the next frame rather than in the effect body.
     *
     * Adding to state synchronously here is a cascading render — the effect
     * runs as part of the commit that moved the bar, so it would immediately
     * schedule another. It also gives the `enter` phase a frame to be painted
     * from, which is what the transition eases out of.
     */
    let show = 0;
    const raf = requestAnimationFrame(() => {
      const bornAt = Date.now();
      setFlashes((held) => [
        // Whatever is on screen makes way.
        ...held.map((f) => ({ ...f, phase: "out" as const, outAt: bornAt })),
        ...born.map((f) => ({ ...f, bornAt })),
      ]);
      show = requestAnimationFrame(() =>
        setFlashes((held) =>
          held.map((f) =>
            f.phase === "enter" ? { ...f, phase: "shown" as const } : f,
          ),
        ),
      );
    });

    return () => {
      cancelAnimationFrame(raf);
      cancelAnimationFrame(show);
    };
  }, [at, data, effectsOn, alongside]);

  /**
   * Labels retire themselves, on a clock of their own.
   *
   * This used to be a `setTimeout` inside the effect that spawned them, and
   * that effect's cleanup runs on every bar change — so the moment the replay
   * reached a bar with no fills, the pending timer was cancelled and the last
   * label sat there for good. Nothing was left to retire it, because the only
   * other thing that did was the NEXT fill arriving.
   *
   * Driven off each label's own birth time instead, so it leaves on schedule
   * whatever the chart is doing.
   */
  useEffect(() => {
    if (flashes.length === 0) return;
    const timer = setInterval(() => {
      const now = Date.now();
      setFlashes((held) => {
        let changed = false;
        const next = held.map((f) => {
          if (f.phase !== "shown" || now - f.bornAt < FLASH_MS) return f;
          changed = true;
          return { ...f, phase: "out" as const, outAt: now };
        });
        // Returning the same array when nothing expired keeps this from
        // re-rendering the chart every tick.
        return changed ? next : held;
      });
    }, 120);
    return () => clearInterval(timer);
  }, [flashes.length]);

  /** The recorder reads these; React state alone is invisible to it. */
  useEffect(() => {
    flashesRef.current = flashes;
  }, [flashes]);

  /**
   * Sound follows the bar, not the fills list.
   *
   * A cue for every bar that traded — one per bar rather than one per fill, or
   * a router splitting a sale across a dozen pools would fire a dozen tills at
   * once.
   */
  const FANFARE_AT = 20_000;
  useEffect(() => {
    if (!soundOn || !data || !playing) return;
    const bar = data.candles[at];
    if (!bar) return;

    /**
     * The opening bar gets the riser and nothing else; the closing bar gets
     * the ending and nothing else. Those are the two frames a clip is trimmed
     * to, and a till landing across either is what makes a recording sound
     * like it began or stopped by accident.
     */
    if (at === 0) {
      // A loop should sound like the first pass. The gap that suppresses
      // repeats is measured against the previous pass otherwise, which
      // swallows whichever cue happens to open the second one.
      rearmSound();
      const opening = data.points[0]?.total ?? 0;
      tier.current = Math.max(Math.floor(opening / FANFARE_AT), 0);
      peak.current = opening;
      dip.current = 0;
      finale.current = false;
      playCue("liftoff");
      return;
    }

    if (at >= data.candles.length - 1) {
      if (finale.current) return;
      finale.current = true;
      playCue((data.points[at]?.total ?? 0) >= 0 ? "win" : "loss");
      return;
    }

    const iv = data.interval;
    const traded = (buying: boolean) =>
      data.trades.some(
        (t) =>
          t.kind !== "transfer" &&
          t.isBuy === buying &&
          t.usd > 0 &&
          Math.floor(t.ts / iv) * iv === bar.t,
      );
    if (traded(false)) playCue("kaching");
    // Under the till on purpose: buys land on far more bars than sells do, and
    // at equal weight they are all anyone hears.
    if (traded(true)) playCue("buy");

    const total = data.points[at]?.total ?? 0;

    /**
     * Once per $20K gained. A bar that leaps several steps at once still
     * sounds once — five fanfares stacked on one frame is noise, not emphasis.
     */
    const reached = Math.floor(total / FANFARE_AT);
    if (reached > tier.current) {
      tier.current = reached;
      playCue("bandos");
    }

    /**
     * And its mirror, once per $20K handed back. Measured from the run's high
     * rather than from the previous bar, so a slide spread over twenty bars is
     * still heard — what is worth sounding is the distance from the best it
     * got, not how much any single bar fell.
     *
     * A new high resets the count, so the next slide is heard from its own
     * first step down instead of having to beat the deepest drawdown so far.
     */
    if (total > peak.current) {
      peak.current = total;
      dip.current = 0;
    } else {
      const given = Math.floor((peak.current - total) / FANFARE_AT);
      if (given > dip.current) {
        dip.current = given;
        playCue("rug");
      }
    }
  }, [at, data, playing, soundOn]);

  /**
   * The driving bed, for as long as the toggle is on.
   *
   * `drive` and never `bed`: the calm one is for the page sitting idle, and
   * this is a replay. Deliberately NOT switched to the calm bed on pause,
   * though the module would crossfade it happily — pause is a control people
   * hit repeatedly to read a bar, and each hit would swap beds, which is
   * eight hundred milliseconds of churn each way and a second minute-long MP3
   * pulled down for a modal that only ever wanted the one.
   *
   * `start` is re-entrant, so asking again for the bed already up is a no-op.
   */
  useEffect(() => {
    if (!musicOn) {
      stopMusic();
      return;
    }
    void startMusic("drive");
  }, [musicOn]);

  /**
   * And it stops when the replay is closed.
   *
   * Its own effect rather than the cleanup above, which would also run every
   * time the toggle changed and fade the bed out on the way to turning it on.
   */
  useEffect(() => () => stopMusic(), []);

  useEffect(() => {
    atRef.current = at;
    if (data && at >= data.candles.length - 1) doneRef.current = true;
  }, [at, data]);

  /**
   * Repaint the floating labels onto a recorded frame.
   *
   * They live in HTML above the canvas, so `takeScreenshot` cannot see them —
   * the chart does not know they exist. This redraws what the page is showing
   * AT THAT MOMENT, reading the same state the page renders from, rather than
   * recomputing which fills belong to which bar. Getting that second guess
   * wrong is what made the previous exporter disagree with the live view.
   *
   * Positions are in page pixels and the recording is in canvas pixels, so
   * everything scales by the ratio between them.
   */
  const drawFlashes = useCallback(
    (ctx: CanvasRenderingContext2D, width: number, height: number) => {
      const live = flashesRef.current;
      if (live.length === 0) return;
      const css = holder.current?.clientWidth ?? width;
      const k = width / Math.max(css, 1);
      const now = Date.now();

      /** Matches the CSS: 240ms in, hold, 240ms out. */
      const alphaOf = (f: Flash) => {
        if (f.phase === "enter") return 0;
        if (f.phase === "shown") return Math.min(1, (now - f.bornAt) / 240);
        return Math.max(0, 1 - (now - (f.outAt ?? now)) / 240);
      };

      /* The recording is always full-motion, including for a reduced-motion
         viewer. The CSS media query cannot reach this canvas, and the file is
         a deliverable for other people's screens rather than a rendering of
         this one. Gating it here would ship a wash-less clip to everybody. */
      for (const f of live) {
        const alpha = alphaOf(f);
        if (alpha <= 0) continue;
        const tint = f.isBuy ? BUY.rgb : SELL.rgb;
        const glow = ctx.createRadialGradient(
          width / 2,
          height / 2,
          0,
          width / 2,
          height / 2,
          Math.max(width, height) * 0.6,
        );
        glow.addColorStop(0, `rgba(${tint}, ${0.2 * alpha})`);
        glow.addColorStop(1, `rgba(${tint}, 0)`);
        ctx.fillStyle = glow;
        ctx.fillRect(0, 0, width, height);
      }

      ctx.textAlign = "center";
      live.forEach((f) => {
        const alpha = alphaOf(f);
        if (alpha <= 0) return;
        // The same drift the CSS applies as a label leaves.
        const rise = f.phase === "out" ? (1 - alpha) * 30 : (1 - alpha) * -14;
        /* The DOM label's own top edge, then its baseline. `py-1` puts 4px
           above a 26px `leading-none` line box, so the text sits 4px lower
           than the box it is in — mirrored here, or the file draws the label
           4px higher than the screen does. Both numbers come straight off the
           class string on the flash div; changing either side alone desyncs
           the two. */
        const top = (34 + f.slot * 42 - rise) * k;
        const y = top + 30 * k;

        ctx.globalAlpha = alpha;
        // Weight 700, not 800: only 400/500/700 are loaded, so an 800 request
        // was already matching 700 — and would silently change size the day
        // an 800 face was added.
        ctx.font = mono(700, 26 * k);
        const head = `${usdCompact(f.usd)} ${f.isBuy ? "BUY" : "SELL"}`;
        const tail = ` (${capLabel(f.cap)}${asCap ? " MC" : ""})`;
        const headWidth = ctx.measureText(head).width;
        ctx.font = mono(700, 17 * k);
        const tailWidth = ctx.measureText(tail).width;
        /* The cluster tag the DOM label already shows. Without it a folded
           multi-wallet replay exported a file that could not say WHICH wallet
           bought, which is the only thing that replay is for. */
        const who = f.who ? ` ${f.who.slice(0, 4)}…${f.who.slice(-4)}` : "";
        ctx.font = mono(700, 15 * k);
        const whoWidth = who ? ctx.measureText(who).width : 0;
        const left = width / 2 - (headWidth + tailWidth + whoWidth) / 2;

        /* A flat black plate. A #2fec2f label crossing a #2fec2f wick is
           unreadable at H.264 bitrates, and a glow or a text-shadow is not
           something the recorder mirrors — it would make the file disagree
           with the screen. Painted inside the alpha ramp so it fades with the
           label, and matching the DOM's `bg-black/70 px-2 py-1` exactly: 8px
           each side, a 26px line box, 4px above and below. No border on
           either side — a 1px DOM border has no cheap canvas equivalent, and
           a decorative mismatch here is worse than a missing decoration. */
        ctx.fillStyle = "rgba(0,0,0,0.70)";
        ctx.fillRect(
          left - 8 * k,
          top,
          headWidth + tailWidth + whoWidth + 16 * k,
          34 * k,
        );

        ctx.textAlign = "left";
        ctx.fillStyle = f.isBuy ? BUY.hex : SELL.hex;
        ctx.font = mono(700, 26 * k);
        ctx.fillText(head, left, y);
        ctx.fillStyle = "#b4b4b4";
        ctx.font = mono(700, 17 * k);
        ctx.fillText(tail, left + headWidth, y);
        if (who) {
          ctx.fillStyle = "#8c8c8c";
          ctx.font = mono(700, 15 * k);
          ctx.fillText(who, left + headWidth + tailWidth, y);
        }
        ctx.globalAlpha = 1;
      });
      ctx.textAlign = "left";
    },
    [asCap],
  );

  /**
   * Record the chart exactly as it is drawn.
   *
   * The replay is NOT driven by the recorder — it plays normally and each
   * frame is copied off the chart with `takeScreenshot`, one to one, at the
   * chart's own size. That is the whole design: an earlier version rebuilt the
   * frame on a canvas of its own and got it wrong in ways the live view never
   * was — markers left at whatever the viewer had scrubbed to, the colour wash
   * missing entirely. Copying cannot drift from what it copies.
   *
   * The consequence is that only the chart is in the file. The flash labels
   * float in HTML above the canvas and the chart knows nothing about them.
   */
  const exportClip = useCallback(async () => {
    const a = api.current;
    if (!a || !data || data.candles.length < 2) return;
    if (soundOn) await prepareSound();

    /**
     * The canvas has to be holding the real face before the first frame.
     *
     * `ctx.font` never triggers a font fetch and never retries, and the face
     * loads with `display: swap` — a frame composited before the woff2 lands
     * is baked into the MP4 in the fallback, and `measureText` then centres
     * the label with the wrong metrics, so it is mis-shaped AND off-centre.
     * `document.fonts.ready` alone is not enough: it resolves when no loads
     * are pending, which is trivially true if nothing ever asked for the face.
     * Load first, then wait. Raced rather than awaited outright, so a blocked
     * font host cannot silently kill `generate_video`.
     */
    await Promise.race([
      Promise.all([
        document.fonts.load(mono(700, 26)),
        document.fonts.load(mono(700, 17)),
        document.fonts.load(mono(700, 15)),
      ]).then(() => document.fonts.ready),
      new Promise((r) => setTimeout(r, 1_500)),
    ]);

    const first = a.chart.takeScreenshot();
    const width = first.width;
    const height = first.height;
    if (!width || !height) return;

    abortClip.current = false;
    doneRef.current = false;
    setClipping(0);
    // Start from the top, playing, and never loop — the recording has to end.
    setAt(0);
    atRef.current = 0;
    setPlaying(true);

    // One frame for the chart to repaint at bar zero before the first capture.
    await new Promise((r) => requestAnimationFrame(() => r(null)));

    try {
      const bars = data.candles.length;
      const result = await record({
        width,
        height,
        fps: 30,
        cancelled: () => abortClip.current,
        done: () => doneRef.current,
        audio: soundOn ? captureTrack() : null,
        onProgress: () => setClipping(atRef.current / Math.max(bars - 1, 1)),
        frame: (ctx) => {
          /**
           * Paint the ground before the chart, every frame.
           *
           * The chart is drawn on a TRANSPARENT background — the page supplies
           * the colour behind it — so a screenshot carries no ground of its
           * own. Drawn straight onto the previous frame, every bar stayed on
           * screen for the rest of the recording and the whole thing smeared.
           */
          ctx.fillStyle = "#000000";
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(a.chart.takeScreenshot(), 0, 0, width, height);
          drawFlashes(ctx, width, height);
        },
      });
      if (result && !abortClip.current) {
        const who = (label ?? wallet).replace(/[^\w.-]+/g, "-").slice(0, 40);
        save(result.blob, `trickshot-${who}.${result.ext}`);
      }
    } finally {
      setClipping(null);
      setPlaying(false);
    }
  }, [data, drawFlashes, label, soundOn, wallet]);

  /**
   * Paint and play, in one loop.
   *
   * The bar being replayed is drawn FORMING rather than appearing: its close
   * walks from the open toward the real close across the step, with the high
   * and low revealed as it goes, exactly as a live candle behaves while trades
   * land in it. Appending finished bars on a timer made the chart tick like a
   * slideshow, which is the thing that read as unnatural.
   *
   * Driven by requestAnimationFrame off the wall clock, so the motion is smooth
   * at any speed and honest about dropped frames. React state only changes on a
   * bar boundary — a re-render per frame would cost more than it drew.
   *
   * Everything behind the current bar is finished history, so it is painted
   * once per structural change (a scrub, the loop wrapping, a mode switch)
   * rather than every frame.
   */
  useEffect(() => {
    const a = api.current;
    if (!a || !data || data.candles.length === 0) return;
    const total = data.candles.length;

    const finished = (c: (typeof data.candles)[number]) =>
      mode === "candles"
        ? { time: c.t, open: c.o, high: c.h, low: c.l, close: c.c }
        : { time: c.t, value: c.c };

    // Repaint the completed history only when it is not simply one step on.
    if (a.painted !== at - 1) {
      a.series.setData(data.candles.slice(0, at).map(finished));
      a.chart.timeScale().scrollToRealTime();
    }
    a.painted = at;

    const cutoff = data.candles[at]?.t ?? 0;
    const visible = marks.filter((m) => m.time <= cutoff);
    if (a.markers) a.markers.setMarkers(visible);
    else if (visible.length > 0) {
      a.markers = a.lwc.createSeriesMarkers(
        a.series as never,
        visible as never,
      ) as unknown as { setMarkers(m: unknown[]): void };
    }

    const bar = data.candles[at];
    if (!bar) return;
    const prev = data.candles[at - 1];
    const from = prev?.c ?? bar.o;

    if (!playing) {
      a.series.update(finished(bar));
      return;
    }

    const duration = STEP_MS / speed;
    const started = performance.now();
    let raf = 0;

    const frame = (now: number) => {
      const p = Math.min((now - started) / duration, 1);
      // Ease slightly: a linear walk looks mechanical at low speeds.
      const eased = p * p * (3 - 2 * p);
      const close = mode === "candles" ? bar.o + (bar.c - bar.o) * eased : from + (bar.c - from) * eased;
      a.series.update(
        mode === "candles"
          ? {
              time: bar.t,
              open: bar.o,
              // The extremes arrive with the move rather than being there from
              // the first frame, which is what a bar filling in looks like.
              high: Math.max(bar.o, close, bar.o + (bar.h - bar.o) * eased),
              low: Math.min(bar.o, close, bar.o + (bar.l - bar.o) * eased),
              close,
            }
          : { time: bar.t, value: close },
      );
      if (p >= 1) {
        const next = at + 1;
        if (next >= total) {
          /**
           * The loop is the "subsequent play" the toggle governs.
           *
           * Off means the replay STOPS ON ITS LAST BAR. Leaving `at` where it
           * is does that: the effect re-runs with `playing` false and paints
           * the finished bar. Winding back to zero first put the chart on the
           * opening frame before it stopped, which throws away the ending —
           * the part a recording is usually made for.
           */
          if (!autoPlay || clipping !== null) {
            setPlaying(false);
            return;
          }
          setAt(0);
        } else {
          setAt(next);
        }
        return;
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [at, data, marks, mode, playing, speed, autoPlay, chartBuilt, clipping]);

  /** Decided once: what this browser can actually record. */
  const container = useMemo(() => bestContainer(), []);

  /**
   * The one-shot path: record without being asked.
   *
   * Waits on `chartBuilt` rather than on `data`, because `exportClip` reads the
   * live chart handle and the data landing is not the same moment the chart
   * exists to be screenshotted. A latch rather than a dependency guard — the
   * recorder drives `at` and `playing`, both of which this effect would
   * otherwise see change and start a second recording over the first.
   */
  const autoFired = useRef(false);
  useEffect(() => {
    if (!autoClip || autoFired.current) return;
    if (!container || !api.current || !data || data.candles.length < 2) return;
    autoFired.current = true;
    void exportClip();
  }, [autoClip, chartBuilt, container, data, exportClip]);

  /**
   * Escape, and focus that starts and ends where it should.
   *
   * The only way out used to be a click on the backdrop — which is exactly
   * where a cursor sits while someone drags out a screen-record region, so a
   * stray click ended the take. It was also unclosable from a keyboard, and
   * Tab walked straight into the page behind the scrim, where the focus ring
   * is drawn underneath it and is genuinely invisible.
   */
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "Tab" || !panel.current) return;
      const able = panel.current.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      const first = able[0];
      const last = able[able.length - 1];
      if (!first || !last) return;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      opener?.focus?.();
    };
  }, [onClose]);

  const now: ReplayPoint | undefined = data?.points[Math.min(at, (data?.points.length ?? 1) - 1)];
  const up = (now?.total ?? 0) >= 0;
  const total = data?.candles.length ?? 0;

  return (
    <div
      /* No `.scanlines` or `.grain` on the backdrop: the global film now
         covers the modal, and a second pass over the same pixels muds the
         chart. `black/92` rather than `/75` — on an already-black page a
         quarter-transparent scrim barely separates the modal from it. */
      className="fixed inset-0 z-[100] flex items-start justify-center overflow-y-auto bg-black/92 p-2 sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        ref={panel}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={`Wallet replay — ${label ?? wallet}`}
        className="brackets relative z-10 my-auto w-full max-w-[1040px] border border-line-strong bg-ink-900 p-4 outline-none sm:p-6"
        style={{ "--bracket": "var(--color-amber)" } as CSSProperties}
        onClick={(e) => e.stopPropagation()}
      >
        {/* The status bar carries the terminal voice and the blinking caret,
            which is the cheapest place to put both without going anywhere
            near the chart. It is also where the modal finally gets a visible
            way out that is not a click on the backdrop. */}
        <div className="relative z-[2] mb-3 flex items-center justify-between border-b border-line pb-2">
          <span className="font-mono text-[10px] tracking-[0.16em] text-amber lowercase">
            &gt; wallet_replay
            <span className="blink ml-0.5 inline-block">_</span>
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close replay"
            className="cursor-pointer border border-line-control px-2 py-1 font-mono text-[10px] tracking-[0.16em] text-tx2 lowercase transition-colors hover:border-signal hover:bg-signal/10 hover:text-signal"
          >
            [ esc ]
          </button>
        </div>

        <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
          <div className="min-w-0">
            {label && (
              <div className="font-mono text-[20px] font-bold tracking-[-0.01em] text-tx">
                {label}
              </div>
            )}
            {alongside.length > 0 && (
              <div className="mt-1 border border-amber/30 bg-amber/5 px-2 py-1 font-mono text-[10.5px] tracking-[0.1em] text-amber lowercase">
                replaying as one position with {alongside.length} linked wallet
                {alongside.length === 1 ? "" : "s"}
              </div>
            )}
            {/* The address stays on screen whether or not it has a name — a
                recording of a replay should say which wallet it is. */}
            <div className="mt-1 flex items-center gap-2">
              <span
                title={wallet}
                className={cx(
                  "truncate font-mono select-all",
                  // Named: the address is secondary, so it reads as a data
                  // field. Unnamed: it IS the title, and takes the size.
                  label
                    ? "border border-line bg-ink-800 px-1 py-px text-[11px] text-tx3"
                    : "text-[13px] font-bold text-tx sm:text-[15px]",
                )}
              >
                {wallet}
              </span>
              <Copy value={wallet} label="wallet address" />
            </div>
          </div>
          <div className="text-left sm:text-right">
            <div
              className={cx(
                "tnum font-mono text-[32px] leading-none font-bold sm:text-[44px]",
                // Amber, not mint: the chart under this number already paints
                // its up-candles #2fec2f and the recorder bakes buy labels in
                // the same green, so an acid-yellow positive was the modal
                // disagreeing with its own chart and with the file it makes.
                up ? "text-amber" : "text-signal",
              )}
            >
              {now ? `${up ? "+" : "−"}${usdCompact(Math.abs(now.total))}` : "—"}
            </div>
            <div className="mt-1.5 font-mono text-[10px] tracking-[0.12em] text-tx2 lowercase">
              total_pnl
            </div>
          </div>
        </div>

        {/* The explicit `bg-ink-900` is load-bearing, not decoration:
            lightweight-charts is configured with a transparent background
            above, so the chart has no ground of its own.

            HARD RULE — never put `.grain`, `.scanlines`, `.halftone` or
            `.glitch` on this element or on any ancestor that is not painted
            below it. `.grain::after` is `inset: -50%` INSIDE its own element,
            so a texture anywhere up this tree lands on the candles, shows
            through the transparent plot area, and goes into every screen
            recording — while the exported MP4 is composited on clean black
            and would not match it. */}
        <Frame caption="price_action" className="w-full bg-ink-900">
          <div ref={holder} className="w-full" style={{ height: 340 }} />

          {!data && (
            <div className="absolute inset-0 z-[3] flex flex-col items-center justify-center gap-3 bg-ink-900 px-6">
              {/* The readout the app already owns, rather than a spinner: the
                  spinner drew a round corner nothing else in the design has,
                  on a track too faint to see, and Tailwind's `animate-spin` is
                  not reduced-motion aware so it never stopped. The width cap
                  is required — Readout is full-width and would otherwise span
                  the whole chart. */}
              <div className="w-full max-w-[320px]">
                <Readout label="reading_wallet_trades" />
              </div>
              <div className="font-mono text-[10.5px] tracking-[0.1em] text-tx3">
                please_wait... / rebuilding the token over the window it traded
                in
              </div>
            </div>
          )}

          {/* Purely decorative, and never in the way of the chart or a click. */}
          <div className="pointer-events-none absolute inset-0 overflow-hidden">
            {/* Only the arriving fill washes the chart. Leaving ones would
                stack their gradients and hold the screen bright. */}
            {flashes
              .filter((f) => f.phase !== "out")
              .map((f) => (
                <div
                  key={f.id}
                  className={cx(
                    "replay-wash absolute inset-0",
                    f.isBuy
                      ? "bg-[radial-gradient(ellipse_at_center,rgba(47,236,47,0.20),transparent_70%)]"
                      : "bg-[radial-gradient(ellipse_at_center,rgba(246,27,92,0.20),transparent_70%)]",
                  )}
                />
              ))}
            {flashes.map((f) => (
              <div
                key={`t${f.id}`}
                onTransitionEnd={(e) => {
                  if (e.propertyName !== "opacity" || f.phase !== "out") return;
                  setFlashes((held) => held.filter((x) => x.id !== f.id));
                }}
                style={{
                  left: "50%",
                  /* Top of the chart: the price action is usually in the lower
                     two thirds, and a label there covered the bars it was
                     describing. Enough headroom above it for the exit to
                     travel without clipping while it is still visible. */
                  top: 34 + f.slot * 42,
                  opacity: f.phase === "shown" ? 1 : 0,
                  transform:
                    f.phase === "enter"
                      ? "translate(-50%, 14px) scale(0.94)"
                      : f.phase === "shown"
                        ? "translate(-50%, 0) scale(1)"
                        : "translate(-50%, -30px) scale(1)",
                }}
                className={cx(
                  // font-bold, not font-black: only 400/500/700 are loaded, so
                  // 900 was being synthesised. And the buy colour is `amber`,
                  // matching what the canvas bakes into the file — `mint` is
                  // acid yellow and made the live view disagree with the MP4.
                  // The plate's geometry is mirrored by hand in `drawFlashes`;
                  // changing the padding here desyncs the file from the screen.
                  "replay-flash absolute bg-black/70 px-2 py-1 font-mono text-[26px] leading-none font-bold tracking-[-0.01em] whitespace-nowrap",
                  f.isBuy ? "text-amber" : "text-signal",
                )}
              >
                {usdCompact(f.usd)} {f.isBuy ? "BUY" : "SELL"}
                <span className="ml-2 text-[17px] font-bold text-tx2">
                  ({capLabel(f.cap)}
                  {asCap ? " MC" : ""})
                </span>
                {f.who && (
                  <span className="ml-2 text-[15px] font-bold text-tx3">
                    {f.who.slice(0, 4)}…{f.who.slice(-4)}
                  </span>
                )}
              </div>
            ))}
          </div>
        </Frame>

        {data && total < 2 && (
          <p className="mt-4 border border-dashed border-line-strong bg-ink-800 py-10 text-center font-mono text-[11px] tracking-[0.12em] text-tx3 lowercase">
            no_history_yet
          </p>
        )}

        {now && (
          /* `gap-px` over a `bg-line` parent draws true 1px shared rules
             between the cells without `divide-*`, which breaks on a grid that
             wraps. */
          <div className="mt-4 grid grid-cols-3 gap-px border-y border-line-strong bg-line sm:grid-cols-6">
            {/* Bought and sold first: they are what the viewer is watching the
                wallet DO, and the PnL figures below are the consequence. Both
                are as of the current bar, not lifetime. The formatting lives
                here rather than in the cell because the shared `Stat` takes a
                node — it does not know what a dollar is. */}
            <Stat
              bare
              className="bg-ink-900 px-2.5 py-2.5"
              label="bought"
              value={usdCompact(now.boughtUsd)}
              tone="amber"
            />
            <Stat
              bare
              className="bg-ink-900 px-2.5 py-2.5"
              label="sold"
              value={usdCompact(now.soldUsd)}
              tone="signal"
            />
            <Stat
              bare
              className="bg-ink-900 px-2.5 py-2.5"
              label="realized"
              value={`${now.realized >= 0 ? "+" : "−"}${usdCompact(Math.abs(now.realized))}`}
              tone={now.realized >= 0 ? "amber" : "signal"}
            />
            <Stat
              bare
              className="bg-ink-900 px-2.5 py-2.5"
              label="unrealized"
              value={`${now.unrealized >= 0 ? "+" : "−"}${usdCompact(Math.abs(now.unrealized))}`}
              tone={now.unrealized >= 0 ? "amber" : "signal"}
            />
            <Stat
              bare
              className="bg-ink-900 px-2.5 py-2.5"
              label="holding"
              value={usdCompact(now.qty * now.price)}
            />
            <Stat
              bare
              className="bg-ink-900 px-2.5 py-2.5"
              label="trades"
              value={String(
                data
                  ? data.trades.filter(
                      (t) => t.ts <= (data.candles[at]?.t ?? 0) + data.interval,
                    ).length
                  : 0,
              )}
            />
          </div>
        )}

        {clipping !== null && (
          <div className="mt-4">
            <Readout label="recording_clip" value={clipping}>
              <button
                type="button"
                onClick={() => {
                  abortClip.current = true;
                }}
                /* The destructive control in this modal, and it used to be the
                   quietest thing on screen while sitting next to a bright
                   amber progress bar. */
                className="cursor-pointer border border-signal/50 px-2 py-1 font-mono text-[10px] tracking-[0.12em] text-signal uppercase transition-colors hover:bg-signal/10"
              >
                abort
              </button>
            </Readout>
          </div>
        )}

        {container?.ext === "webm" && clipping === null && (
          /* A spray left-rule is the annotation form used throughout, and it
             keeps spray in its type-only lane. */
          <p className="mt-3 border-l-2 border-spray/60 bg-ink-800 px-2.5 py-1.5 font-mono text-[10.5px] text-tx2">
            This browser records WebM, which X does not accept. Chrome and
            Safari save MP4 directly.
          </p>
        )}

        {/* Boxed, and the scrubber lives on its own line below.
            Fifteen loose controls at gap-3 inside 1040px already wrapped to
            two or three lines on a laptop, and when they did the `flex-1`
            range collapsed to its 140px minimum and became unusable. */}
        <div
          className="mt-5 flex flex-wrap items-center gap-2 border border-line-strong bg-ink-800 p-2"
          /**
           * One delegated handler rather than a call inside each button.
           *
           * This row gains and loses controls as a replay loads, and a per-
           * button call is exactly the thing that gets forgotten on the next
           * control added. Capture phase so it still sounds for a button whose
           * own handler stops propagation.
           */
          onClickCapture={(e) => {
            if (!soundOn) return;
            if ((e.target as HTMLElement).closest("button")) playCue("click");
          }}
        >
          {/* Play/pause and export stay bespoke buttons rather than going
              through `Chip`: they are the loudest two controls on the row and
              Chip's lit state is not loud enough, while overriding it through
              `className` is unreliable — Tailwind resolves `border-amber`
              against `border-amber/60` by stylesheet order, not by the order
              they appear in the class attribute. */}
          <button
            type="button"
            onClick={() => {
              if (soundOn) void prepareSound();
              setPlaying((p) => !p);
            }}
            className="cursor-pointer border border-amber/60 bg-amber/15 px-3 py-1.5 font-mono text-[10px] tracking-[0.12em] text-amber lowercase transition-colors hover:bg-amber/25"
          >
            {playing ? (
              "pause"
            ) : (
              <>
                play
                <span className="blink ml-0.5 inline-block">_</span>
              </>
            )}
          </button>
          {!related && hasGraph !== false && (
            <Chip
              onClick={() => {
                setFindingRelated(true);
                void fetchRelated(mint, wallet)
                  .then((r) => {
                    // A 404 means nobody has worked this wallet out yet.
                    if (r?.error && !r.linked) setHasGraph(false);
                    else setRelated(r);
                  })
                  .finally(() => setFindingRelated(false));
              }}
              disabled={findingRelated}
            >
              {findingRelated
                ? "looking…"
                : canCompute
                  ? "find_linked_wallets"
                  : "show_linked_wallets"}
            </Chip>
          )}

          <span aria-hidden className="h-4 w-px shrink-0 bg-line-strong" />
          <span
            aria-hidden
            className="px-1 font-mono text-[9px] tracking-[0.12em] text-tx3 lowercase"
          >
            spd
          </span>
          <div role="group" aria-label="Playback speed" className="flex gap-px">
            {SPEEDS.map((s) => (
              <Chip
                key={s}
                active={speed === s}
                pressed={speed === s}
                onClick={() => setSpeed(s)}
              >
                {s}x
              </Chip>
            ))}
          </div>

          <span aria-hidden className="h-4 w-px shrink-0 bg-line-strong" />
          <span
            aria-hidden
            className="px-1 font-mono text-[9px] tracking-[0.12em] text-tx3 lowercase"
          >
            bar
          </span>
          <div role="group" aria-label="Bar width" className="flex gap-px">
            {ZOOMS.map((z) => (
              <Chip
                key={z}
                active={zoom === z}
                pressed={zoom === z}
                disabled={!raw}
                title={`${barLabel((raw?.interval ?? 15) * z)} bars`}
                onClick={() => {
                  if (!raw) return;
                  /**
                   * Hold the moment, not the index. A wider bar means fewer of
                   * them, so keeping `at` would jump the replay backwards in
                   * time by however much the count shrank.
                   */
                  const now = data?.candles[at]?.t ?? 0;
                  const next = coarsen(raw, z);
                  const i = next
                    ? next.candles.findIndex((c) => c.t + next.interval > now)
                    : 0;
                  setZoom(z);
                  setAt(
                    i < 0 ? Math.max((next?.candles.length ?? 1) - 1, 0) : i,
                  );
                }}
              >
                {barLabel((raw?.interval ?? 15) * z)}
              </Chip>
            ))}
          </div>

          <span aria-hidden className="h-4 w-px shrink-0 bg-line-strong" />
          <span
            aria-hidden
            className="px-1 font-mono text-[9px] tracking-[0.12em] text-tx3 lowercase"
          >
            view
          </span>
          <div role="group" aria-label="Chart type" className="flex gap-px">
            {(["candles", "line"] as Mode[]).map((m) => (
              <Chip
                key={m}
                active={mode === m}
                pressed={mode === m}
                onClick={() => setMode(m)}
              >
                {m}
              </Chip>
            ))}
          </div>

          <span aria-hidden className="h-4 w-px shrink-0 bg-line-strong" />
          <Chip
            active={soundOn}
            pressed={soundOn}
            onClick={() => {
              const next = !soundOn;
              setSoundOn(next);
              // Decoding needs a user gesture; this click is one.
              if (next) void prepareSound();
            }}
            title="A till on a sell, a thump on a buy, a fanfare every $20K made and a drop every $20K given back"
          >
            sound
          </Chip>
          <Chip
            active={musicOn}
            pressed={musicOn}
            onClick={() => {
              const next = !musicOn;
              setMusicOn(next);
              /* Warmed from the click rather than left to the effect that
                 starts it: a context built without a gesture starts suspended,
                 and a minute of MP3 wants the head start. The effect above is
                 what actually brings the bed up. */
              if (next) void prepareMusic("drive");
            }}
            title="A music bed under the replay"
          >
            music
          </Chip>
          <Chip
            active={autoPlay}
            pressed={autoPlay}
            onClick={() => setAutoPlay(!autoPlay)}
            title="Start over at the end instead of holding on the last bar"
          >
            loop
          </Chip>
          <Chip
            active={effectsOn}
            pressed={effectsOn}
            onClick={() => {
              setEffectsOn(!effectsOn);
              if (effectsOn) setFlashes([]);
            }}
            title="Flash and float each fill as it lands"
          >
            fx
          </Chip>

          <span aria-hidden className="h-4 w-px shrink-0 bg-line-strong" />
          <button
            type="button"
            onClick={() => void exportClip()}
            disabled={!data || total < 2 || clipping !== null || !container}
            title={
              container
                ? `Play it through and save the chart as ${container.ext.toUpperCase()}`
                : "This browser cannot record video"
            }
            /* Mint, because this is the one control on the page that produces
               a file — and at full strength, because at /40 and /10 it was no
               louder than a 1x speed chip. */
            className="cursor-pointer border border-mint/60 bg-mint/15 px-2.5 py-1.5 font-mono text-[10px] tracking-[0.1em] text-mint lowercase transition-colors hover:bg-mint/25 disabled:cursor-default disabled:border-line disabled:bg-transparent disabled:text-tx3"
          >
            {clipping !== null ? (
              <>
                recording
                <span className="blink">_</span>
              </>
            ) : (
              "export_clip"
            )}
          </button>
        </div>

        <div className="mt-2 flex items-center gap-3">
          {/* Drawn square by the base layer in globals.css; `accent-amber`
              stays for the Firefox fill. */}
          <input
            type="range"
            aria-label="Scrub to bar"
            min={0}
            max={Math.max(total - 1, 0)}
            value={at}
            onChange={(e) => {
              setPlaying(false);
              setAt(Number(e.target.value));
            }}
            className="min-w-[140px] flex-1 cursor-pointer accent-amber"
          />
          <span className="tnum shrink-0 border border-line-strong bg-ink-900 px-2 py-1 font-mono text-[10px] tracking-[0.1em] text-amber">
            [ {total ? at + 1 : 0}/{total} · {barLabel(data?.interval ?? 15)} ]
          </span>
        </div>

        {now && (related || findingRelated || hasGraph === false) && (
          <div className="mt-4 border-t border-line-strong pt-4">
            {findingRelated && (
              <p className="mt-2 font-mono text-[11px] text-tx3">
                {canCompute
                  ? "Reading who this wallet moved tokens and SOL with, then reading each of them in full."
                  : "Loading."}
              </p>
            )}
            {hasGraph === false && (
              /**
               * The honest empty state. Linked wallets are worked out one
               * wallet at a time, so "none here" means nobody looked — not that
               * this wallet trades alone.
               */
              <p className="mt-2 font-mono text-[11px] text-tx3">
                Linked wallets have not been worked out for this one.
              </p>
            )}
            {related?.error && !related.linked && hasGraph !== false && (
              /* font-medium: signal is the lowest-contrast text token here and
                 drops further through the film overlay. */
              <p className="mt-2 font-mono text-[11px] font-medium text-signal">
                {related.error}
              </p>
            )}

            {related && !related.error && (
              <>
                <div className="flex flex-wrap items-baseline gap-2">
                  <Label tone="spray">Linked wallets</Label>
                  {/* A hoverable annotation rather than a control, which is
                      what keeps it inside spray's type-only lane. */}
                  <span
                    title={
                      "Wallets this one moved tokens or SOL with, judged material " +
                      "and not an exchange, a distributor or a temporary account. " +
                      "Tick one to replay both as a single position — transfers " +
                      "between them then cancel, the way they should. The link is " +
                      "inferred from funding and timing; it is not proof of common " +
                      "ownership."
                    }
                    className="cursor-help border border-spray/40 px-1.5 py-0.5 font-mono text-[9px] tracking-[0.1em] text-spray/80 lowercase"
                  >
                    [ ? ]
                  </span>
                  <span className="font-mono text-[10.5px] text-tx3">
                    tick_to_fold_into_replay
                  </span>
                </div>

                {related.linked.length === 0 && (
                  <p className="mt-2 font-mono text-[11px] text-tx3">
                    Nothing material — {related.dismissed.length} counterpart
                    {related.dismissed.length === 1 ? "y" : "ies"} looked at and
                    ruled out.
                  </p>
                )}

                {related.linked.map((r) => {
                  const on = folded.has(r.wallet);
                  return (
                    <label
                      key={r.wallet}
                      /* A ticked row used to be identical to an unticked one
                         apart from the native glyph, which is the one piece of
                         state on this list that has to be readable at a
                         glance. */
                      className={cx(
                        "mt-2 flex cursor-pointer flex-wrap items-start gap-x-3 gap-y-1 border px-3 py-2 transition-colors",
                        on
                          ? "border-amber/40 bg-amber/5"
                          : "border-line hover:border-line-control hover:bg-ink-800",
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() =>
                          setFolded((held) => {
                            const next = new Set(held);
                            if (on) next.delete(r.wallet);
                            else next.add(r.wallet);
                            return next;
                          })
                        }
                        /* Drawn rather than recoloured: `accent-amber` only
                           tints the UA's rounded box, and nothing else in this
                           design has a corner radius. The global
                           `:focus-visible` ring supplies the indicator that
                           `appearance-none` removes. */
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer appearance-none border border-line-control bg-ink-900 transition-colors checked:border-amber checked:bg-amber"
                      />
                      <span className="min-w-0 flex-1 basis-[60%]">
                        <span className="flex flex-wrap items-baseline gap-2">
                          {r.name && (
                            <span className="font-mono text-[12px] font-medium text-tx">
                              {r.name}
                            </span>
                          )}
                          <span className="truncate border border-line bg-ink-900 px-1 py-px font-mono text-[10.5px] text-tx3 select-all">
                            {r.wallet}
                          </span>
                          <span className="tnum font-mono text-[10.5px] text-tx3">
                            {r.trades} trades
                          </span>
                        </span>
                        <span className="mt-0.5 block font-mono text-[10.5px] text-tx3">
                          {r.why.join(" · ")}
                        </span>
                      </span>
                      <span
                        className={cx(
                          "tnum shrink-0 font-mono text-[13px] font-bold",
                          r.total >= 0 ? "text-amber" : "text-signal",
                        )}
                      >
                        {r.total >= 0 ? "+" : "−"}
                        {usdCompact(Math.abs(r.total))}
                      </span>
                    </label>
                  );
                })}

                {folded.size > 0 && (
                  <p className="mt-3 border border-amber/30 bg-amber/5 px-3 py-2 font-mono text-[10.5px] tracking-[0.1em] text-amber uppercase">
                    {alongside.length === folded.size
                      ? `replaying as one position — the chart, the markers and the PnL above cover all ${folded.size + 1} wallets`
                      : "reloading the replay with these wallets…"}
                  </p>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
