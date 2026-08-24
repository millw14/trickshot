import { config } from "./config";
import { tradeFilter } from "./pool";
import { rpcCall } from "./upstream";

/**
 * How busy the book was, minute by minute, before anything is fetched.
 *
 * A token does not trade evenly and this one is the extreme case: MEASURED
 * across its 27 days, 7.5 swaps a second in the first hour falling to 0.08 a
 * second three weeks later — a hundredfold range. Any plan made without
 * knowing that is wrong at one end or the other. Reading a fixed number of
 * transactions per bucket wastes calls on the quiet weeks and captures a
 * rounding error of the launch.
 *
 * Signatures are the cheap way to ask. They cost TEN CREDITS FLAT however many
 * come back, so a probe that returns a thousand of them costs the same as one
 * that returns three, and each one carries a blockTime — a thousand signatures
 * spanning 134 seconds means 7.5 swaps a second, with no transaction fetched.
 *
 * MEASURED: forty probes across the whole life, run in parallel, 510ms.
 */

const PROBES = Number(process.env.HISTORY_DENSITY_PROBES ?? 40);

export interface Density {
  /** Probe points, ascending, with the local swap rate at each. */
  points: { t: number; rate: number }[];
  /** Swaps over the whole span, by integrating the rate. */
  total: number;
}

/**
 * A probe that could not be read throws, and takes the map with it.
 *
 * The tempting alternative is a rate of zero, which is what this used to do,
 * and it is the worst of the available lies. Zero does not mean "unknown" to
 * anything downstream: it means the book was idle here, so the builder reads
 * the bar with one small request instead of sampling it, declines to scale its
 * volume, and — because `expectedSwaps` is also what decides a bar is
 * suspiciously empty — never retries the hole. That is precisely the pathology
 * measured on `ApZuxdpz`: a frozen price across hours of replay, cached.
 *
 * "Assume busy" is no better. `expectedSwaps` does not only choose a strategy;
 * it multiplies a sampled bar's volume and becomes its printed trade count, so
 * a fabricated rate puts a fabricated number on the chart either way.
 *
 * Failing here is also the cheapest place to fail. The map is built once, in
 * parallel, before the hundreds of requests it plans — so a key that is being
 * rate-limited says so in 500ms instead of after the whole chart has been
 * drawn wrong.
 */
async function probe(
  pool: string,
  mint: string,
  from: number,
): Promise<{ t: number; rate: number }> {
  const res = await rpcCall<{ data?: { blockTime?: number }[] }>(
    config.rpcUrl,
    "getTransactionsForAddress",
    [
      pool,
      {
        transactionDetails: "signatures",
        sortOrder: "asc",
        limit: 1_000,
        maxSupportedTransactionVersion: 0,
        filters: { ...tradeFilter(mint), blockTime: { gte: from } },
      },
    ],
    20_000,
  );
  const data = res?.data ?? [];
  // Fewer than two signatures is a real answer: nothing traded here, or so
  // little that no span can be measured across it.
  if (data.length < 2) return { t: from, rate: 0 };
  const span = (data[data.length - 1]?.blockTime ?? 0) - (data[0]?.blockTime ?? 0);
  // A thousand signatures inside one second is a burst, not a rate anything
  // can be planned from; treat the probe's own resolution as the floor.
  return { t: from, rate: span > 0 ? data.length / span : data.length };
}

export async function densityMap(
  pool: string,
  mint: string,
  first: number,
  last: number,
  /**
   * Probes to spend. Scaled by the caller to the work being planned: mapping a
   * token's whole life is worth forty, and deciding how to draw the six bars a
   * cached chart is missing is not — that cost 400ms of every warm request to
   * plan 800ms of fetching.
   */
  probes: number = PROBES,
): Promise<Density> {
  const span = Math.max(last - first, 1);
  const count = Math.max(1, Math.min(probes, PROBES));
  const step = span / count;
  /**
   * A probe that fails is DROPPED, not fatal — but all of them failing is.
   *
   * This is the one read on every path, cold and warm, and forty of them fan
   * out at once, so a bare `Promise.all` made a single timeout reject a whole
   * build. On a first read of a busy token a timeout is ordinary rather than
   * exceptional, which made the map the most brittle step in the chart.
   *
   * Dropping is safe in a way that inventing a rate is not: `expectedSwaps`
   * integrates from each point to the NEXT one, whatever the gap, so a missing
   * probe is simply covered by its measured neighbours. Substituting rate 0
   * would instead be read as "the book was idle here", which is what made a
   * sampled bar print a fabricated trade count and never get retried.
   *
   * Every probe failing is different: there is nothing to interpolate from, so
   * the first fault is reported rather than a map of nothing being handed on.
   */
  const settled = await Promise.allSettled(
    Array.from({ length: count }, (_, i) => probe(pool, mint, Math.floor(first + i * step))),
  );
  const points = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (points.length === 0) {
    const failed = settled.find((r) => r.status === "rejected");
    throw failed ? failed.reason : new Error("density map read nothing");
  }
  points.sort((a, b) => a.t - b.t);
  /**
   * Integrated across the gap each point actually covers rather than across a
   * fixed `step`, which is the same number when every probe lands and the
   * right one when some did not.
   */
  const total = points.reduce((sum, p, i) => {
    const end = points[i + 1]?.t ?? last;
    return sum + p.rate * Math.max(0, end - p.t);
  }, 0);
  return { points, total };
}

/**
 * Swaps expected in a window, by integrating the probed rate across it.
 *
 * An estimate, and used only where an estimate is the right tool: deciding
 * whether a window is small enough to read exactly, and scaling a sampled
 * bucket's volume. Nothing on the chart is priced from it.
 */
export function expectedSwaps(d: Density, from: number, to: number): number {
  if (d.points.length === 0 || to <= from) return 0;
  let total = 0;
  for (let i = 0; i < d.points.length; i += 1) {
    const point = d.points[i];
    if (!point) continue;
    const start = point.t;
    const end = d.points[i + 1]?.t ?? Infinity;
    const overlap = Math.min(to, end) - Math.max(from, start);
    if (overlap > 0) total += point.rate * overlap;
  }
  return total;
}

/**
 * Exactly how many swaps a window holds, up to a ceiling.
 *
 * The density map is a probe grid and a token's activity swings by two orders
 * of magnitude across its life, so its estimate for any particular window can
 * be fifty-fold wrong. That is fine for planning and not fine for deciding
 * whether a window can be read whole: guessing low meant speculatively pulling
 * four thousand full transactions — some eighty megabytes — discovering the
 * window was bigger, and throwing all of it away.
 *
 * Signatures answer it properly. They cost ten credits flat per page whatever
 * they return, and a handful of pages settles any window worth reading whole.
 */
export async function countSwaps(
  pool: string,
  mint: string,
  from: number,
  to: number,
  ceiling: number,
): Promise<{ count: number; complete: boolean }> {
  let count = 0;
  let token: string | undefined;

  for (let page = 0; page <= Math.ceil(ceiling / 1_000); page += 1) {
    const res = await rpcCall<{ data?: unknown[]; paginationToken?: string }>(
      config.rpcUrl,
      "getTransactionsForAddress",
      [
        pool,
        {
          transactionDetails: "signatures",
          sortOrder: "asc",
          limit: 1_000,
          maxSupportedTransactionVersion: 0,
          filters: { ...tradeFilter(mint), blockTime: { gte: from, lt: to } },
          ...(token ? { paginationToken: token } : {}),
        },
      ],
      20_000,
    );
    const data = res?.data ?? [];
    count += data.length;
    token = res?.paginationToken;
    if (!token || data.length === 0) return { count, complete: true };
  }
  /**
   * `complete: false` now says one thing only: out of pages before out of
   * swaps, so the window holds more than the ceiling and the caller should
   * sample it. That is a real answer about the window and it is the one the
   * builder degrades on gracefully.
   *
   * A failed read used to return this same shape, which handed the builder a
   * "too big to read exactly" verdict it had no way to doubt — so a rate limit
   * quietly turned a window that would have been exact into a sampled one, and
   * then sent several hundred more requests at the same throttled key. It now
   * throws instead.
   */
  return { count, complete: false };
}
