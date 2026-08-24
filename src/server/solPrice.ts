import { faultFor, faultForThrow, UpstreamError } from "./upstream";

/**
 * Historical SOL/USD, by the minute.
 *
 * Every price this system computes is denominated in its quote asset — SOL for
 * nearly every pump token — so a USD figure needs the SOL price AT THAT TIME.
 * The live path uses Jupiter's current price, which is correct to the second
 * and useless for history: replaying a token from last week against today's SOL
 * would misprice every fill by however much SOL has moved since.
 *
 * Binance klines, because they are free, need no key, go back years and are
 * denominated in USDT — which is within a fraction of a percent of USD and far
 * closer than any error this replaces. No Helius credits.
 */

/**
 * The public data mirror, not api.binance.com — that host answers 451 from
 * restricted regions, which would make this silently return nothing depending
 * on where the worker runs. The mirror serves the identical payload with no key.
 */
const KLINES = "https://data-api.binance.vision/api/v3/klines";
/** Binance caps a request at 1000 candles; a minute each is ~16h per call. */
const PER_CALL = 1000;
/** One kline. Only the open time and the close price are read out of it. */
type Kline = [number, string, string, string, string];

/**
 * The SOL/USD history could not be read at all.
 *
 * Deliberately NOT an `UpstreamError`, even though it is one in spirit:
 * `describe` turns every fault in that class into a sentence naming Helius,
 * and the host that failed here is Binance. Telling someone to go and check
 * their Helius key because a public price mirror is down sends them to fix the
 * one part of the system that is working, which is the same wrong turn the
 * rest of this directory was rewritten to stop.
 */
export class SolPriceUnavailable extends Error {
  /**
   * `reason` is an `UpstreamError` when the fetch itself failed, and a plain
   * Error when enough windows answered to pass that check but the minutes the
   * trades actually fall in were not among them. Both end here because both
   * leave the same hole, and the sentence has to work for either.
   */
  constructor(reason: Error) {
    super(
      `Could not price this token in dollars: ${reason.message}. ` +
        "Every trade on it is quoted in SOL, and the SOL/USD history comes " +
        "from Binance — so this is the price feed, not Helius, and not the " +
        "token itself.",
      { cause: reason },
    );
    this.name = "SolPriceUnavailable";
  }
}

export class SolPriceHistory {
  private readonly byMinute = new Map<number, number>();
  /** Windows already fetched, so overlapping loads cost nothing. */
  private readonly loaded = new Set<number>();

  /**
   * Fetch every minute between two unix timestamps, inclusive.
   *
   * Every window at once, not one after another. Each call covers about
   * sixteen hours, so a token three weeks old needs forty of them — and walked
   * in sequence that was NINE SECONDS of a twenty-two second reconstruction,
   * spent waiting on a free endpoint for data that has not changed since the
   * day it was published. The windows do not depend on each other; only the
   * first cursor did, and that is arithmetic.
   */
  async load(fromSec: number, toSec: number): Promise<void> {
    const start = Math.floor(fromSec / 60) * 60;
    const end = Math.ceil(toSec / 60) * 60;
    const step = PER_CALL * 60;

    // Aligned to the step so the same window is always identified the same
    // way, and asked for once however many callers want it.
    const first = Math.floor(start / step) * step;
    const windows: number[] = [];
    for (let cursor = first; cursor <= end; cursor += step) {
      if (this.loaded.has(cursor)) continue;
      this.loaded.add(cursor);
      windows.push(cursor);
    }
    if (windows.length === 0) return;

    /**
     * Windows that answered, counted rather than inferred from the rows.
     *
     * A window with no candles in it is a real answer about a quiet stretch of
     * the market, so an empty array cannot stand in for "nobody replied" — the
     * distinction between the two is the whole reason this counter exists.
     */
    let answered = 0;
    const faults: UpstreamError[] = [];

    const pages = await Promise.all(
      windows.map(async (cursor) => {
        const url =
          `${KLINES}?symbol=SOLUSDT&interval=1m` +
          `&startTime=${cursor * 1000}&limit=${PER_CALL}`;
        try {
          let res: Response;
          try {
            res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
          } catch (e) {
            throw faultForThrow(e, "binance klines");
          }
          if (!res.ok) {
            throw new UpstreamError(
              faultFor(res.status),
              `${res.status} ${res.statusText}`.trim(),
              "binance klines",
            );
          }
          let rows: Kline[];
          try {
            rows = (await res.json()) as Kline[];
          } catch (e) {
            throw faultForThrow(e, "binance klines");
          }
          answered += 1;
          return rows;
        } catch (e) {
          /**
           * A window that fails costs the minutes inside it and nothing more:
           * `at()` already carries the last price it has across a gap, so the
           * result is a USD figure priced a little stale rather than a replay
           * that did not happen. Classified anyway, because "Binance timed out"
           * and "Binance answered nonsense" are not the same thing to whoever
           * is reading this in a debugger.
           */
          if (!(e instanceof UpstreamError)) throw e;
          faults.push(e);
          // A window nobody answered is not a window we hold. Dropping it from
          // `loaded` lets a later call over the same span ask again instead of
          // reading the hole back as a stretch already fetched.
          this.loaded.delete(cursor);
          return [] as Kline[];
        }
      }),
    );

    /**
     * Not one window answered, which is an outage and not a quiet market.
     *
     * Tolerating a single failure is what this loader is for and it degrades
     * honestly — one missing minute is interpolated from the minute before it.
     * Tolerating ALL of them does not degrade at all: `byMinute` stays empty,
     * `at()` returns 0, every swap on a SOL-quoted pool is dropped for want of
     * a quote price, and a token with a busy book reaches the route as one with
     * no trades to chart. That sentence would be a statement about the token,
     * made because of something that happened at an exchange.
     */
    const fault = faults[0];
    if (answered === 0 && fault) throw new SolPriceUnavailable(fault);

    for (const rows of pages) {
      for (const [openMs, , , , close] of rows) {
        this.byMinute.set(Math.floor(openMs / 1000), Number(close));
      }
    }
  }

  /**
   * The price at a moment, or the nearest earlier minute we have.
   *
   * Falling back to the previous minute rather than to zero: a gap in the
   * series is a missing candle, not a token that was briefly worthless, and a
   * zero would silently zero out every fill in that minute.
   */
  /**
   * Minutes asked about that no loaded window covered.
   *
   * A price this cannot supply makes `priceSwap` DROP the swap rather than
   * price it wrongly, which is right — but a whole window dropped that way
   * leaves a chart indistinguishable from a token that never traded, and the
   * route then says exactly that. Counting the misses is what lets the caller
   * tell "nobody traded here" from "we could not price what they traded", so
   * a partial Binance outage cannot come back wearing the original bug's
   * clothes. The all-or-nothing guard in `load` does not catch this: some
   * windows answered, so it stays quiet.
   */
  private missed = 0;

  get misses(): number {
    return this.missed;
  }

  at(tsSec: number): number {
    const minute = Math.floor(tsSec / 60) * 60;
    for (let m = minute, i = 0; i < 120; m -= 60, i += 1) {
      const price = this.byMinute.get(m);
      if (price !== undefined && price > 0) return price;
    }
    this.missed += 1;
    return 0;
  }

  get size(): number {
    return this.byMinute.size;
  }
}
