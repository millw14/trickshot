"use client";

import bs58 from "bs58";
import { useCallback, useState } from "react";
import {
  fetchBoard,
  fetchBuiltTokens,
  fetchHistory,
  type BuiltToken,
  type HistoryTrader,
  type TokenHistory,
  type TraderBoard,
} from "@/lib/replay";
import { usdCompact } from "@/lib/format";
import { WalletReplay } from "./WalletReplay";
import { Binary, Fence, Graffiti, Print } from "./Type";
import {
  Copy,
  cx,
  Panel,
  PlayButton,
  Readout,
  SectionHeader,
  Stat,
} from "./ui";

/**
 * Replay for any token, reconstructed on demand.
 *
 * Two steps rather than one form: a mint alone rebuilds the token and shows who
 * made and lost the most, because the useful question is usually "who won
 * here?" before "show me this wallet". Naming a wallet skips straight to it.
 *
 * The chart and the board are fetched SEPARATELY and drawn as they arrive.
 * They cost an order of magnitude apart — the chart is windows read across the
 * token's life, the board is a couple of hundred wallets read in full — and
 * waiting for the second to show the first meant a blank page for minutes on a
 * token that had been drawable in seconds.
 */
export function HistoryReplay({
  /** Rendered on the server so the gallery is there on first paint. */
  initialTokens = [],
  /** True when this deployment serves a curated set and builds nothing new. */
  readOnly = false,
}: {
  initialTokens?: BuiltToken[];
  readOnly?: boolean;
}) {
  const [mint, setMint] = useState("");
  const [wallet, setWallet] = useState("");
  const [loading, setLoading] = useState(false);
  const [history, setHistory] = useState<TokenHistory | null>(null);
  const [board, setBoard] = useState<TraderBoard | null>(null);
  const [ranking, setRanking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [query, setQuery] = useState("");
  const [playing, setPlaying] = useState<{
    wallet: string;
    label?: string;
    /** Record and save as soon as the chart is ready, with nothing pressed. */
    auto?: boolean;
  } | null>(null);
  const [built, setBuilt] = useState<BuiltToken[]>(initialTokens);

  /**
   * `auto` rides on the open replay rather than on its own piece of state.
   *
   * Anything else that opens a replay — a row on the trader board, a linked
   * wallet — calls `setPlaying` without it and therefore cannot start a
   * recording by accident. A separate flag would have stayed on across those.
   */
  const load = useCallback(async function load(override?: string, auto = false) {
    const target = (override ?? mint).trim();
    if (!target) return;
    if (override) setMint(override);
    setLoading(true);
    setHistory(null);
    setBoard(null);
    setPlaying(null);
    try {
      const h = await fetchHistory(target, wallet.trim() || undefined);
      setHistory(h);
      if (h && !h.error) {
        if (wallet.trim()) {
          setPlaying({ wallet: wallet.trim(), label: h.walletName, auto });
        }
        // Deliberately not awaited: the board arrives into the page it belongs
        // to rather than holding up the chart that is already drawn.
        setRanking(true);
        void fetchBoard(target)
          .then(setBoard)
          .finally(() => setRanking(false));
      }
    } finally {
      setLoading(false);
      void fetchBuiltTokens().then(setBuilt);
    }
  }, [mint, wallet]);

  /**
   * Rows the filter keeps. Matched against the address and the name, so both
   * "HDix" and "latentfish" find the same wallet.
   */
  const q = query.trim().toLowerCase();
  const keep = (r: HistoryTrader) =>
    !q ||
    r.wallet.toLowerCase().includes(q) ||
    (r.name ?? "").toLowerCase().includes(q);
  const top = (board?.top ?? []).filter(keep);
  const bottom = (board?.bottom ?? []).filter(keep);
  const found = top.length + bottom.length;

  /**
   * Back to the gallery. State rather than a navigation, so the overview
   * comes back instantly and the tokens it already has are not refetched.
   */
  function back() {
    setHistory(null);
    setBoard(null);
    setPlaying(null);
    setQuery("");
    setWallet("");
  }

  return (
    <>
      {/*
        The header lives here rather than in the page so the wordmark can clear
        the open token. A link to `/` cannot: it is the same route, so the state
        holding the token survives the navigation.
      */}
      <header className="relative isolate mb-7 pt-10 pb-2">
        {/*
          The backdrop. Concentric rings behind the wordmark, masked to fade
          before they reach the edge so nothing has to line up with the layout
          at any width — it is a texture, not a graphic, and the type sits on
          top of it rather than inside it.
        */}
        <div
          aria-hidden
          className="halftone pointer-events-none absolute -top-6 left-1/2 -z-10 h-[320px] w-[820px] max-w-full -translate-x-1/2 opacity-[0.18]"
          style={{
            backgroundImage:
              "repeating-radial-gradient(circle at 50% 45%, rgba(255,255,255,0.55) 0 1px, transparent 1px 13px)",
            backgroundSize: "auto",
          }}
        />
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={back}
            title="Back to all tokens"
            className="group relative cursor-pointer pr-12 leading-none sm:pr-16"
          >
            {/*
              The wordmark is set in the same mono as everything else and then
              defaced, which is the whole joke of the look: the interface is a
              readout, and the branding is sprayed over the top of it.

              Through `Graffiti` rather than the hand-placed overlay this used
              to be. The rotation, the size of the spray against the word under
              it and the nudge off centre are the same set of numbers wherever
              a word gets sprayed, and two copies of them drift apart the first
              time either one is tuned. The component keeps the arrangement
              this call site established — it still reads as "trickshot" to
              anything that is not looking at it, because the mono word carries
              the text and the spray is `aria-hidden` decoration on top of it.

              Wrapped around `shot` alone rather than the whole button, so the
              spray is anchored to the word it is defacing instead of to a box
              whose width the padding happens to decide.
            */}
            <h1 className="font-mono text-[30px] font-bold tracking-[-0.04em] text-tx transition-colors group-hover:text-tx2 sm:text-[38px]">
              trick<span className="text-tx3">_</span>
              <Graffiti word="SHOT">shot</Graffiti>
            </h1>
          </button>
          <a
            href="https://github.com/nathanliow/trickshot"
            target="_blank"
            rel="noreferrer"
            aria-label="Trickshot on GitHub"
            title="Source on GitHub"
            className="text-tx3 transition-colors hover:text-tx"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 16 16"
              className="h-[19px] w-[19px]"
              fill="currentColor"
            >
              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
            </svg>
          </a>
        </div>
        {/*
          Terminal line rather than a sentence: the same voice the controls are
          written in, and the caret says the page is waiting on you.

          Typed in by `Print`, which measures the finished line and pins the box
          before it starts, so nothing under the header moves while it prints —
          on this page that would be the whole form sliding down the screen. The
          string is what renders on the server and under `prefers-reduced-motion`,
          so the sentence is in the HTML either way and the caret it carries is
          the same blinking one that was here before.

          The prompt marker stays OUTSIDE the printer. A terminal shows its
          prompt and then produces output; a `>` that types itself in would be
          the machine writing its own prompt, and it also leaves the line with
          nothing on it at all for the first frame. `<div>` rather than `<p>`,
          because `Print` renders a block and a div inside a paragraph is markup
          the browser fixes by closing the paragraph early.

          `items-start`, not `items-baseline`: `Print` clips its text against a
          measured box, and a block with hidden overflow has no baseline to
          share — the browser synthesises one from its bottom edge, which would
          drop the marker below the line it is marking. Both items inherit the
          same size and leading, so aligning their tops aligns their baselines.
        */}
        <div className="mt-3 flex items-start gap-1.5 font-mono text-[11px] leading-relaxed tracking-[0.02em] text-amber">
          <span aria-hidden className="glow-text shrink-0 select-none">
            &gt;
          </span>
          <Print
            className="glow-text min-w-0"
            text={
              readOnly
                ? "solana_tokens_rebuilt_from_chain — pick one, play back any wallet"
                : "rebuild_any_solana_token_from_chain — then replay what a wallet did"
            }
          />
        </div>
        {/*
          The dead-corner filler, and it is not lorem: the `title` says what it
          spells, so hovering it is a small reward rather than a puzzle.
          Absolutely placed and `aria-hidden` inside the component, because
          decoration that can push the wordmark or the terminal line around has
          stopped being decoration. Held back until `md`, below which the header
          has no empty corner for it to fill.
        */}
        <Binary
          text="chain remembers"
          className="absolute top-10 right-0 hidden md:block"
        />
      </header>

      {playing && history && (
        <WalletReplay
          mint={mint.trim()}
          wallet={playing.wallet}
          label={playing.label}
          /** The wallet typed into the form was already fetched with the chart;
           *  opening its replay should not fetch the same thing again. */
          preloaded={history.wallet === playing.wallet ? history : undefined}
          canCompute={!readOnly}
          autoClip={playing.auto}
          onClose={() => setPlaying(null)}
        />
      )}

      {/*
        The form only exists where it can do something. On a curated
        deployment a visitor has the gallery and the boards, and a mint box
        would only ever answer "that token is not on this site yet".
      */}
      {!readOnly && (
      <Panel className="p-4 sm:p-5">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void load();
          }}
          className="flex flex-col gap-4"
        >
          <div className="flex flex-col gap-4 sm:flex-row">
            <label className="flex min-w-0 flex-1 flex-col gap-1.5">
              <span className="font-mono text-[9.5px] tracking-[0.14em] text-tx3">
                &gt; token_mint
              </span>
              <input
                value={mint}
                onChange={(e) => setMint(e.target.value)}
                placeholder={
                  readOnly ? "a mint that is on this site" : "paste a mint address"
                }
                spellCheck={false}
                autoComplete="off"
                className="min-w-0 border border-line-control bg-ink-900 px-3 py-2.5 font-mono text-[12px] text-tx placeholder:text-tx3 focus:border-amber"
              />
            </label>
            <label className="flex min-w-0 flex-1 flex-col gap-1.5">
              <span className="flex items-baseline gap-2 font-mono text-[9.5px] tracking-[0.14em] text-tx3">
                &gt; wallet_address
                {/* Optional for `build`, required for the one-shot — said here
                    rather than only in a disabled button nobody can hover. */}
                <span className="text-tx3">required_for_video</span>
              </span>
              <input
                value={wallet}
                onChange={(e) => setWallet(e.target.value)}
                placeholder="whose trades to replay"
                spellCheck={false}
                autoComplete="off"
                className="min-w-0 border border-line-control bg-ink-900 px-3 py-2.5 font-mono text-[12px] text-tx placeholder:text-tx3 focus:border-amber"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/*
              The one-shot is the loud button because it is the whole point of
              the page: two fields in, a file out, nothing pressed in between.
              `build` stays because it answers the other question — who won on
              this token — which needs no wallet and produces no file.
            */}
            <button
              type="button"
              onClick={() => void load(undefined, true)}
              disabled={loading || !mint.trim() || !wallet.trim()}
              title="Rebuild the token, replay this wallet on it, and save the clip — all of it without stopping"
              className="cursor-pointer border border-mint bg-mint/15 px-5 py-2.5 font-mono text-[10px] tracking-[0.12em] text-mint uppercase transition-colors hover:bg-mint/25 disabled:cursor-default disabled:border-mint/25 disabled:bg-transparent disabled:text-mint/40"
            >
              {loading ? "working…" : "generate_video"}
            </button>
            <button
              type="submit"
              disabled={loading || !mint.trim()}
              className="cursor-pointer border border-line-control px-5 py-2.5 font-mono text-[10px] tracking-[0.12em] text-tx2 uppercase transition-colors hover:border-amber hover:text-amber disabled:cursor-default disabled:border-line disabled:bg-transparent disabled:text-tx3"
            >
              {loading ? "loading…" : readOnly ? "open" : "build_only"}
            </button>
            <span className="font-mono text-[10px] text-tx3">
              {wallet.trim()
                ? "video: builds, plays, records, downloads"
                : "add a wallet to get a video"}
            </span>
          </div>
        </form>

        {loading && (
          <div className="mt-4 border-t border-line pt-4">
            <Readout label="reading_chain" />
            <p className="mt-2.5 font-mono text-[10.5px] text-tx3">
              Finding the busiest pool, then reading windows across the
              token&rsquo;s whole life. About ten seconds the first time, then
              it&rsquo;s cached.
            </p>
          </div>
        )}
        {/* `font-medium` throughout: signal is the lowest-contrast text token
            on the page and drops further through the film overlay, and every
            error on the site is set the same way. */}
        {history?.error && (
          <p className="mt-4 max-w-[76ch] border-t border-line border-l-2 border-l-signal pt-3 pl-3 font-mono text-[11px] leading-relaxed font-medium text-signal">
            error: {history.error}
          </p>
        )}
      </Panel>
      )}

      {readOnly && (loading || history?.error) && (
        <Panel label="status" bodyClassName="p-4">
          {loading && <Readout label="reading_chain" />}
          {history?.error && (
            <p className="max-w-[76ch] border-l-2 border-signal pl-3 font-mono text-[11px] leading-relaxed font-medium text-signal">
              error: {history.error}
            </p>
          )}
        </Panel>
      )}

      {built.length > 0 && !history && (
        <section className="mt-8">
          <SectionHeader
            className="mb-3"
            meta={
              <>
                <span className="tnum">{built.length}</span>
                <span>redraws_from_cache ~2s</span>
              </>
            }
          >
            Already built
          </SectionHeader>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {built.map((t) => (
              <button
                key={t.mint}
                type="button"
                onClick={() => void load(t.mint)}
                title={t.mint}
                /* The 2px left rail is the hover state the card lacked: a
                   #232323 border going to #3a3a3a under a 0.22 grain is close
                   to invisible, and a lit edge is not. */
                className="group relative flex cursor-pointer items-center gap-3 border border-line bg-ink-800 p-3 pl-4 text-left transition-colors before:absolute before:inset-y-2 before:left-0 before:w-[2px] before:bg-line-strong hover:border-amber/50 hover:bg-ink-700 hover:before:bg-amber focus-visible:border-amber"
              >
                <span
                  aria-hidden
                  className="pointer-events-none absolute top-2 right-2 font-mono text-[8.5px] tracking-[0.14em] text-amber opacity-0 transition-opacity group-hover:opacity-100"
                >
                  open_
                </span>
                <TokenMark image={t.image} symbol={t.symbol ?? t.name} />
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="flex min-w-0 items-baseline gap-2">
                    <span className="truncate font-mono text-[13px] font-bold tracking-[-0.01em] text-tx">
                      {t.name ?? t.symbol ?? "Unnamed"}
                    </span>
                    {t.symbol && t.name && (
                      <span className="shrink-0 border border-line px-1 py-px font-mono text-[9px] tracking-[0.1em] text-tx3 uppercase">
                        {t.symbol}
                      </span>
                    )}
                  </span>
                  {/* Numbers a trader actually scans: how much happened, over
                      how long, at what resolution it was drawn. Fixed columns
                      rather than a wrapping row, so the figures line up down
                      the gallery instead of only within a card. */}
                  <span className="tnum mt-1 grid grid-cols-3 gap-x-2 font-mono text-[10px]">
                    <span className="truncate">
                      <span className="text-tx2">{compact(t.swaps)}</span>
                      <span className="text-tx3"> swaps</span>
                    </span>
                    <span className="truncate">
                      <span className="text-tx2">
                        {duration(t.lastTs - t.firstTs)}
                      </span>
                      <span className="text-tx3"> span</span>
                    </span>
                    <span className="truncate">
                      <span className="text-tx2">{duration(t.interval)}</span>
                      <span className="text-tx3"> bars</span>
                    </span>
                  </span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {history && !history.error && (
        <>
          {/*
            The identity bar. It used to render only for a token that had a
            name, which took the only way back with it, and it dropped the
            artwork the gallery had just used to identify the same token. The
            mint, the pool and how the bars were drawn all belong here rather
            than in a figure tile: they say WHAT is on screen, not how much of
            it there is.
          */}
          <div className="mt-6 flex flex-wrap items-center gap-3 border-b border-line-strong pb-3">
            <button
              type="button"
              onClick={back}
              aria-label="Back to all tokens"
              title="Back to all tokens"
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 border border-line-control px-2 py-1.5 font-mono text-[9.5px] tracking-[0.12em] text-tx3 lowercase transition-colors hover:border-amber hover:text-amber"
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                className="h-3 w-3"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M10 3 5 8l5 5" />
              </svg>
              all_tokens
            </button>
            <TokenMark
              image={history.image}
              symbol={history.symbol ?? history.name}
            />
            <span className="flex min-w-0 flex-col gap-1">
              <span className="flex min-w-0 items-center gap-2">
                <span className="truncate font-mono text-[17px] font-bold tracking-[-0.02em] text-tx">
                  {history.name ?? history.symbol ?? "Unnamed"}
                </span>
                {history.name && history.symbol && (
                  <span className="shrink-0 border border-line-strong px-1.5 py-0.5 font-mono text-[9.5px] tracking-[0.1em] text-tx2 uppercase">
                    {history.symbol}
                  </span>
                )}
              </span>
              <span className="flex min-w-0 items-center gap-2 font-mono text-[9.5px] tracking-[0.06em] text-tx3">
                {/* The full mint where there is room for it, ends only where
                    there is not. Copy is what people actually use to take it. */}
                {/* `min-w-0` is what lets it clip at all: a flex item defaults
                    to `min-width: auto` and refuses to shrink below the width
                    of a 44-character address. */}
                <span className="hidden min-w-0 truncate select-all sm:inline">
                  {mint.trim()}
                </span>
                <span className="sm:hidden">
                  {mint.trim().slice(0, 6)}…{mint.trim().slice(-6)}
                </span>
                <Copy value={mint.trim()} label="mint" />
                {history.venue && (
                  <span className="shrink-0">pool:{history.venue}</span>
                )}
                <span
                  className={cx(
                    "shrink-0 border px-1 py-px tracking-[0.1em] uppercase",
                    history.exact
                      ? "border-amber/40 text-amber"
                      : "border-line-strong text-tx3",
                  )}
                >
                  {history.exact ? "exact" : "sampled"}
                </span>
              </span>
            </span>
          </div>

          {/* `gap-px` over a `bg-line` parent draws true shared 1px rules and
              survives wrapping, which `divide-*` does not. */}
          <div className="mt-4 grid grid-cols-2 gap-px border border-line bg-line sm:grid-cols-4">
            <Stat
              bare
              className="bg-ink-800 px-3 py-2.5"
              label="swaps"
              value={compact(history.swaps ?? 0)}
            />
            <Stat
              bare
              className="bg-ink-800 px-3 py-2.5"
              label="candles"
              value={compact(history.candles.length)}
            />
            <Stat
              bare
              className="bg-ink-800 px-3 py-2.5"
              label="bar_width"
              value={duration(history.interval)}
            />
            <Stat
              bare
              className="bg-ink-800 px-3 py-2.5"
              label="span"
              value={duration(history.lastTs - history.firstTs)}
            />
          </div>

          {/*
            How many wallets were read and what the open positions are marked
            at are the two questions a stats table has to answer before anyone
            trusts a figure in it, and both were already on the board's type
            and shown nowhere.
          */}
          <SectionHeader
            className="mt-6"
            meta={
              <>
                <span className="tnum">
                  {board
                    ? `${board.wallets} wallets_read`
                    : ranking
                      ? "reading"
                      : "not_read"}
                  {ranking && (
                    <span className="blink ml-0.5 inline-block text-amber">
                      _
                    </span>
                  )}
                </span>
                {board?.builtAt && (
                  <span className="tnum">updated_{ago(board.builtAt)}_ago</span>
                )}
                {board?.price !== undefined && (
                  <span className="tnum">mark {usdCompact(board.price)}</span>
                )}
                {!readOnly && (
                  <button
                    type="button"
                    onClick={() => {
                      setUpdating(true);
                      void fetchBoard(mint.trim(), true)
                        .then(setBoard)
                        .finally(() => setUpdating(false));
                    }}
                    disabled={updating || ranking}
                    className="cursor-pointer border border-line-control px-2.5 py-1 font-mono text-[10px] tracking-[0.12em] text-tx2 uppercase transition-colors hover:border-amber hover:text-amber disabled:cursor-default disabled:border-line disabled:bg-transparent disabled:text-tx3"
                  >
                    {updating ? "updating…" : "update"}
                  </button>
                )}
              </>
            }
          >
            Traders
          </SectionHeader>
          {/* A minute-long wait gets the readout that was built for it, not a
              grey sentence beside the control that started it. */}
          {updating && (
            <div className="mt-2 w-full max-w-[420px]">
              <Readout label="reading_ranked_wallets" />
            </div>
          )}

          <div className="mt-3">
            {/*
              The marker and the count are positioned against the INPUT, not
              against this block: the empty-search note below is a sibling, and
              centring them on a box that grows when it appears would slide the
              count down over it.
            */}
            <div className="relative">
              {/* The prompt marker says the box is a command line, and the
                  count on the right is `found` — already computed, and until
                  now only looked at when it was zero. Lit, like the header's
                  prompt: the two are the same character doing the same job,
                  and only one of them glowing read as an oversight. */}
              <span
                aria-hidden
                className="glow-text pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 font-mono text-[12px] leading-none text-amber"
              >
                &gt;
              </span>
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="filter_by_address_or_name"
                spellCheck={false}
                className="w-full border border-line-control bg-ink-900 py-2 pr-20 pl-7 font-mono text-[12px] text-tx placeholder:text-tx3 focus:border-amber"
              />
              {q && (
                <span className="tnum pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 font-mono text-[10px] text-tx3">
                  {found} match{found === 1 ? "" : "es"}
                </span>
              )}
            </div>
            {query.trim() && found === 0 && (
              /**
               * A wallet absent from the board is not a wallet without a
               * history — the board is a shortlist, and plenty of real traders
               * never make it onto one. Replaying works for any address, so an
               * empty search offers that rather than a dead end.
               *
               * Dashed, because dashed means absence and solid means data —
               * bordered the same way as a board row, it read as one.
               */
              <div className="mt-2 flex flex-wrap items-center gap-3 border border-dashed border-line-strong bg-ink-900 px-3 py-2">
                <span className="font-mono text-[11px] text-tx3">
                  {isAddress(query.trim())
                    ? "not_on_this_board — it may not have been among the wallets read"
                    : "no_match_on_this_board"}
                </span>
                {isAddress(query.trim()) && (
                  <button
                    type="button"
                    onClick={() => setPlaying({ wallet: query.trim() })}
                    className="cursor-pointer border border-amber/40 bg-amber/10 px-2.5 py-1 font-mono text-[10px] tracking-[0.12em] text-amber uppercase transition-colors hover:bg-amber/20"
                  >
                    replay it anyway
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="mt-3 grid gap-4 lg:grid-cols-2">
            <Board
              title="made_the_most"
              rows={top}
              loading={ranking}
              tone="amber"
              onPlay={(w, n) => setPlaying({ wallet: w, label: n })}
            />
            <Board
              title="lost_the_most"
              rows={bottom}
              loading={ranking}
              tone="signal"
              onPlay={(w, n) => setPlaying({ wallet: w, label: n })}
            />
          </div>
          {/*
            A failed board fetch used to fall through to the empty state and
            claim "no wallets with a known cost basis" — which is not a missing
            style, it is the page stating something untrue about the token.
          */}
          {board?.error && (
            <p className="mt-3 max-w-[76ch] border-l-2 border-signal bg-signal/5 px-3 py-2 font-mono text-[11px] leading-relaxed font-medium text-signal">
              board_failed: {board.error}
            </p>
          )}
          {/*
            Spray, not amber and not signal. Amber means "this control is on"
            and signal sits directly under a column of red loss figures, where
            it would read as one more number; spray is defined as type only and
            is never a control, which is exactly what a caveat banner is.
          */}
          {board?.truncated && (
            <p className="mt-3 flex flex-wrap items-baseline gap-2 border-l-2 border-spray bg-spray/5 px-3 py-2 font-mono text-[10px] tracking-[0.06em] text-tx2">
              <span className="shrink-0 tracking-[0.14em] text-spray">
                [ demo_data ]
              </span>
              top and bottom traders may be inaccurate — demo purposes only
            </p>
          )}
        </>
      )}

      {/*
        The credit, in the comment fence the reference signs everything with —
        the page talking about itself in the margin of its own source.

        Outside the `history` branch on purpose: this belongs to the site, not
        to whichever token happens to be open, so it is the last thing in the
        document under the gallery and under a replay alike. Two lines rather
        than one, because they answer different questions — where this came
        from, and what the chart is actually made of. The second is worth
        stating plainly: a candle chart of a memecoin is exactly the kind of
        thing a visitor is right to assume was drawn from a price feed.
      */}
      <footer className="mt-10 flex flex-col gap-2 border-t border-line pt-4">
        <Fence>
          source{" "}
          <a
            href="https://github.com/nathanliow/trickshot"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2 hover:no-underline"
          >
            github.com/nathanliow/trickshot
          </a>
        </Fence>
        <Fence>
          every candle here was built from the pool&rsquo;s own swaps, read off
          the chain — not from a price feed
        </Fence>
      </footer>
    </>
  );
}

/** Helius mirrors token art here; the original is embedded in the path. */
const CDN = "https://cdn.helius-rpc.com/cdn-cgi/image//";

/**
 * A gateway that will actually serve the file.
 *
 * Most Solana token art lives on IPFS and most of it is addressed through
 * `ipfs.io`, which rate-limits hard. MEASURED across the tokens on this site:
 * every image that failed to load was an `ipfs.io` URL answering 403, and
 * every one that loaded was hosted somewhere else. `dweb.link` is the same
 * operator and fails with it; Cloudflare's gateway is gone. Pinata and
 * Filebase both serve the same CIDs.
 */
const IPFS_FALLBACK = "https://gateway.pinata.cloud/ipfs/";

/** Rewrite an IPFS URL onto a gateway that answers. */
function viaGateway(url: string): string | null {
  const cid = url.match(/\/ipfs\/([A-Za-z0-9]+)/)?.[1];
  return cid ? IPFS_FALLBACK + cid : null;
}

/**
 * The token's own artwork, which is how anyone actually recognises one.
 *
 * Two sources are tried, because one is not reliable enough. Helius mirrors
 * the file, which is what makes hotlink-protected hosts work at all; but the
 * mirror has to fetch from wherever the creator put it — often an IPFS gateway
 * — and that can fail or time out. The original is embedded in the mirror's
 * own path, so the fallback needs nothing stored alongside it.
 *
 * `referrerPolicy="no-referrer"` matters more than it looks: at least one host
 * here serves the image to a bare request and answers 403 when a browser sends
 * a Referer, so sending none is what makes the direct URL usable at all.
 *
 * A plain `img` rather than `next/image`: these come from whatever host the
 * creator used, and `next/image` would need every one declared up front.
 */
function TokenMark({ image, symbol }: { image?: string; symbol?: string }) {
  const [attempt, setAttempt] = useState(0);
  const initials = (symbol ?? "?").replace(/[^A-Za-z0-9]/g, "").slice(0, 3);

  /**
   * The mirror, then a working IPFS gateway, then the original.
   *
   * In that order deliberately: the mirror handles hosts that refuse to serve
   * anyone else, the gateway handles the mirror failing to reach a rate-limited
   * `ipfs.io`, and the original covers whatever neither anticipated.
   */
  const origin = image?.startsWith(CDN) ? image.slice(CDN.length) : image;
  const sources = [image, origin ? viaGateway(origin) : null, origin]
    .filter((u): u is string => Boolean(u))
    .filter((u, i, all) => all.indexOf(u) === i);
  const src = sources[attempt];

  if (!src) {
    return (
      /* The offset outline is the reference's double-ring HUD frame in one
         utility, with no second element to keep in sync. */
      <span className="flex h-11 w-11 shrink-0 items-center justify-center border border-line-strong bg-ink-900 font-mono text-[11px] font-bold tracking-[0.04em] text-tx3 uppercase outline outline-1 outline-offset-[3px] outline-line">
        {initials || "?"}
      </span>
    );
  }
  return (
    /* eslint-disable-next-line @next/next/no-img-element --
       remote hosts are unknowable at build time; see TokenMark. */
    <img
      key={src}
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setAttempt((n) => n + 1)}
      className="h-11 w-11 shrink-0 border border-line-strong bg-ink-900 object-cover outline outline-1 outline-offset-[3px] outline-line transition group-hover:outline-amber/40"
    />
  );
}

/**
 * Base58 that decodes to 32 bytes — the same test the API applies.
 *
 * Counting characters instead accepts strings the API then refuses, so the box
 * offers to look up a mint that cannot exist and the answer is a 400. Kept in
 * step with `isAddress` in `src/server/address.ts`, which is the authority;
 * this one only decides whether to offer the lookup.
 */
function isAddress(value: string): boolean {
  try {
    return bs58.decode(value).length === 32;
  } catch {
    return false;
  }
}

/** 1.8M, 12.4K — a swap count nobody wants to read digit by digit. */
function compact(v: number): string {
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

/** "4h", "12m" — how long ago a unix timestamp was. */
function ago(at: number): string {
  return duration(Math.max(Math.floor(Date.now() / 1000) - at, 0));
}

function duration(sec: number): string {
  if (sec >= 86_400) return `${(sec / 86_400).toFixed(1)}d`;
  if (sec >= 3_600) return `${(sec / 3_600).toFixed(sec % 3_600 ? 1 : 0)}h`;
  if (sec >= 60) return `${Math.round(sec / 60)}m`;
  return `${Math.round(sec)}s`;
}

/**
 * One side of the leaderboard.
 *
 * Six real columns from `sm` up rather than a row of `shrink-0` flex items:
 * "held 12m", "held 4h" and "—" are three different widths, so every figure
 * after them landed at a different x on every row and the thing that is
 * supposed to be a stats table read as a list of sentences.
 */
function Board({
  title,
  rows,
  loading,
  tone,
  onPlay,
}: {
  title: string;
  rows: HistoryTrader[];
  loading: boolean;
  /** Amber for the winners, signal for the losers — the candle colours. */
  tone: "amber" | "signal";
  onPlay: (wallet: string, name?: string) => void;
}) {
  /* Shared by the column header and every row, because they are separate
     elements: the header sits ABOVE the scroller rather than sticky inside it,
     since a sticky row would need an opaque background over scrolling content
     and would force `display: contents` onto the list, which drops its
     semantics in several screen readers. */
  const columns =
    "sm:grid-cols-[2.5rem_minmax(0,1fr)_3.75rem_3.5rem_6rem_1.75rem]";

  return (
    <Panel
      label={title}
      tone={tone}
      meta={rows.length > 0 ? `${rows.length} wallets` : undefined}
      className="overflow-hidden"
    >
      {/* Loading and empty used to be set identically, so a board still being
          read looked like a board that had come back with nothing. */}
      {loading && rows.length === 0 && (
        <div className="px-4 py-5">
          <Readout label="reading_candidate_wallets" />
        </div>
      )}
      {!loading && rows.length === 0 && (
        <div className="flex items-center gap-2 px-4 py-6 font-mono text-[10.5px] text-tx3">
          <span
            aria-hidden
            className="hatch border border-dashed border-line-strong px-1.5 py-px text-[9px]"
          >
            00
          </span>
          no_wallets_with_a_known_cost_basis
        </div>
      )}

      {rows.length > 0 && (
        <div
          className={cx(
            "hidden border-b border-line-strong px-4 py-1.5 font-mono text-[9px] tracking-[0.14em] text-tx3 sm:grid sm:items-center sm:gap-x-3",
            columns,
          )}
        >
          <span className="text-right">#</span>
          <span>wallet</span>
          <span className="text-right">held</span>
          <span className="text-right">trades</span>
          <span className="text-right">pnl_usd</span>
          <span aria-hidden />
        </div>
      )}

      {/* An ordered list, not a stack of anonymous divs: this is a ranking,
          and the position and the count are the two things it is for. */}
      <ol className="max-h-[420px] overflow-y-auto">
        {rows.map((r, i) => (
          /* A row, not a button: the address needs to be selectable and to
             carry its own copy control, and a button inside a button is
             invalid markup the browser resolves by dropping one of them. The
             lit left edge is what a hovered or keyboard-focused row gets
             instead, since the row itself cannot take focus. */
          <li
            key={r.wallet}
            /* Two lines on a phone, one grid from `sm` up. Seven things
               competing for one row left nothing for the address, which is the
               only part that identifies the wallet. */
            className={cx(
              "group flex w-full flex-col gap-1.5 border-b border-line px-4 py-2.5 transition-colors last:border-b-0",
              "hover:bg-ink-700 hover:shadow-[inset_2px_0_0_var(--color-amber)]",
              "focus-within:bg-ink-700 focus-within:shadow-[inset_2px_0_0_var(--color-amber)]",
              "sm:grid sm:items-center sm:gap-x-3 sm:gap-y-0",
              columns,
            )}
          >
            {/* `sm:contents` promotes the two halves' children to grid cells,
                so the phone layout keeps its two lines and the desktop layout
                gets six tracks out of the same markup. */}
            <span className="flex min-w-0 items-center gap-2 sm:contents">
              <span className="tnum w-6 shrink-0 font-mono text-[10px] text-tx3 sm:w-auto sm:text-right">
                {"#" + String(i + 1).padStart(2, "0")}
              </span>
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <span className="flex min-w-0 flex-1 flex-col">
                  {r.name && (
                    <span
                      title={r.category ?? r.name}
                      className="truncate font-mono text-[11.5px] font-medium text-tx"
                    >
                      {r.name}
                    </span>
                  )}
                  {/*
                    The clipping lives on this BLOCK, not on the address inside
                    it. `truncate` needs a box with a width to clip against, and
                    an inline element has neither — so the full address rendered
                    at its natural width and ran straight through the copy
                    button and the figures beside it.
                  */}
                  <span
                    title={r.wallet}
                    className={cx(
                      "block min-w-0 truncate font-mono",
                      r.name ? "text-[10px] text-tx3" : "text-[11.5px] text-tx2",
                    )}
                  >
                    {/* Ends only where there is no room for the middle. The
                        copy button is what people actually use to take it. */}
                    <span className="sm:hidden">
                      {r.wallet.slice(0, 6)}…{r.wallet.slice(-6)}
                    </span>
                    <span className="hidden select-all sm:inline">
                      {r.wallet}
                    </span>
                  </span>
                </span>
                <Copy value={r.wallet} label="wallet address" />
              </span>
            </span>

            <span className="flex items-center gap-3 pl-7 sm:contents">
              {/* The unit words stay in the phone branch: the column header is
                  `hidden sm:grid`, so dropping them there would leave a phone
                  with a run of unlabelled numbers. */}
              <span
                title="First trade to last — or to now, if still holding"
                className="tnum shrink-0 font-mono text-[10.5px] text-tx3 sm:text-right"
              >
                <span className="sm:hidden">
                  {r.heldSec ? `held ${duration(r.heldSec)}` : "—"}
                </span>
                <span className="hidden sm:inline">
                  {r.heldSec ? duration(r.heldSec) : "—"}
                </span>
              </span>
              <span className="tnum shrink-0 font-mono text-[10.5px] text-tx3 sm:text-right">
                <span className="sm:hidden">{r.trades} trades</span>
                <span className="hidden sm:inline">{r.trades}</span>
              </span>
              <span
                className={cx(
                  "tnum ml-auto shrink-0 text-right font-mono text-[12.5px] font-bold sm:ml-0",
                  tone === "amber" ? "text-amber" : "text-signal",
                )}
              >
                {r.total >= 0 ? "+" : "−"}
                {usdCompact(Math.abs(r.total))}
              </span>
              <PlayButton
                onClick={() => onPlay(r.wallet, r.name)}
                label={`Replay ${r.name ?? r.wallet}`}
              />
            </span>
          </li>
        ))}
      </ol>
    </Panel>
  );
}
