import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Candle } from "./candles";
import type { Venue } from "./pool";
import { faultFor, faultForThrow, UpstreamError } from "./upstream";

/**
 * Anything built from the chain, kept between requests.
 *
 * A token's past does not change. Rebuilding a month of it on every visit is
 * the one cost in this app that buys nothing — the bars before the last one
 * are the same bars they were an hour ago, and a wallet's trades from last
 * Tuesday will never be different. Keeping them turns a second visit from a
 * full reconstruction into a read plus whatever happened since.
 *
 * Two backends, chosen by what is configured rather than by a flag. Supabase
 * when its two environment variables are set, which is the deployed case and
 * is shared across serverless instances; otherwise a file on disk, which needs
 * no setup and is enough for `next dev` and for one long-lived server. Both
 * are caches: losing either costs time, never correctness — which is why every
 * upstream failure here is swallowed rather than raised.
 *
 * Swallowed, not unnoticed. A cache that is DOWN answers exactly like a cache
 * that is COLD, so an outage shows up only as the whole site being slow for
 * reasons nobody can name; the difference is said out loud where there is
 * somebody to hear it.
 */

const TABLE = process.env.SUPABASE_TABLE ?? "trickshot_cache";
/**
 * Where the file cache lives.
 *
 * Project-local rather than the OS temp directory. Temp is cleaned out
 * periodically by the system, and it takes the gallery of built tokens and the
 * trader boards with it — boards cost minutes to build, so losing them to a
 * housekeeping job is expensive. Deployments that mount a read-only filesystem
 * set the Supabase variables instead; the write below already fails quietly.
 */
const DIR =
  process.env.TRICKSHOT_CACHE_DIR ?? path.join(process.cwd(), ".trickshot-cache");

/**
 * The Supabase endpoint, and whichever key this instance was given.
 *
 * Deliberately not named for one key. A deployment that only serves what has
 * already been indexed wants the ANON key with a read-only policy on this one
 * table: it can read everything the site shows and cannot write, so a leak
 * costs nothing. The machine doing the indexing wants the service key. Same
 * code, different reach.
 *
 * `SUPABASE_SERVICE_ROLE_KEY` is still read as a fallback so an existing
 * setup keeps working.
 */
function supabase(): { url: string; key: string } | null {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY;
  return url && key ? { url: url.replace(/\/$/, ""), key } : null;
}

/**
 * Where an outage gets mentioned, and nowhere else.
 *
 * Development only, because that is where someone is watching and where a
 * misconfigured key is worth ten seconds of their attention. In production
 * this is still not an error — the request succeeds, slowly — and an outage
 * lasting minutes would print a line per request into a log somebody else is
 * trying to read.
 */
function warn(what: string, key: string, e: UpstreamError): void {
  if (process.env.NODE_ENV === "production") return;
  console.warn(
    `[trickshot] cache ${what} for ${key} failed (${e.fault}): ${e.message}`,
  );
}

/** Hashed, so a key may contain anything and still be a filename. */
function fileFor(key: string): string {
  return path.join(DIR, `${createHash("sha256").update(key).digest("hex")}.json`);
}

/** The `errno` of a filesystem rejection, or nothing if it is not one. */
function codeOf(e: unknown): string {
  const held = (e as { code?: unknown })?.code;
  return typeof held === "string" ? held : "";
}

/**
 * Nothing is there — which for a cache is an answer, not a failure.
 *
 * `ENOTDIR` belongs here with `ENOENT`: a component of the path is a file, so
 * there is no entry to read and never was. Every other errno is a filesystem
 * that is present and refusing, which is a different thing entirely.
 */
function absent(e: unknown): boolean {
  const code = codeOf(e);
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Disk faults already mentioned, so a broken cache costs one line, not one per request. */
const mentioned = new Set<string>();

/**
 * A disk fault that is NOT a miss, said once where somebody is listening.
 *
 * The bare `catch {}` these replace turned `EACCES`, `EISDIR` and a truncated
 * file into "cold cache" — the same answer as an empty directory, and a
 * permanent one, so the token was rebuilt from the chain on every single
 * request with nothing anywhere saying why. It still is not an error: the
 * request succeeds, slowly. It is just no longer invisible.
 *
 * Deduplicated because the condition that causes it usually persists, and a
 * line per request buries the first one that mattered. Development only, for
 * the reason `warn` gives.
 */
function noteDisk(what: string, key: string, e: unknown): void {
  if (process.env.NODE_ENV === "production") return;
  const code = codeOf(e) || (e instanceof Error ? e.name : "unknown");
  const once = `${what}:${key}:${code}`;
  if (mentioned.has(once)) return;
  mentioned.add(once);
  const message = e instanceof Error ? e.message : String(e);
  console.warn(`[trickshot] cache ${what} for ${key} failed (${code}): ${message}`);
}

/** Remove an entry that cannot be trusted. Its absence is the desired end state. */
async function discard(file: string, key: string): Promise<void> {
  try {
    await unlink(file);
  } catch (e) {
    if (!absent(e)) noteDisk("discard", key, e);
  }
}

export async function loadBlob<T>(key: string): Promise<T | null> {
  const remote = supabase();
  if (remote) {
    try {
      let res: Response;
      try {
        res = await fetch(
          `${remote.url}/rest/v1/${TABLE}?id=eq.${encodeURIComponent(key)}&select=payload`,
          {
            headers: { apikey: remote.key, authorization: `Bearer ${remote.key}` },
            signal: AbortSignal.timeout(10_000),
          },
        );
      } catch (e) {
        throw faultForThrow(e, "supabase read");
      }
      if (!res.ok) {
        throw new UpstreamError(
          faultFor(res.status),
          `${res.status} ${res.statusText}`.trim(),
          "supabase read",
        );
      }
      let rows: { payload?: T }[];
      try {
        rows = (await res.json()) as { payload?: T }[];
      } catch (e) {
        throw faultForThrow(e, "supabase read");
      }
      /**
       * A MISS is an answer, and the answer is no.
       *
       * Falling through to disk here looked harmless and quietly broke
       * publishing: a token already built locally answered from the file
       * cache, so the indexer returned early and never wrote it upstream.
       * It reported success and the deployment saw nothing. Disk is the
       * fallback for when Supabase is ABSENT or DOWN, never a second place
       * to look when it has already said no.
       */
      return rows[0]?.payload ?? null;
    } catch (e) {
      /**
       * Unreachable, not empty. Disk may still have it, and a cache that is
       * down is a slow request rather than an error — but only an UPSTREAM
       * failure is that. A bug in the lines above is not a cache miss and
       * must not be turned into one on its way past.
       */
      if (!(e instanceof UpstreamError)) throw e;
      warn("read", key, e);
    }
  }

  /**
   * Read and parse are separated because they fail for unrelated reasons and
   * only one of them is a cache miss. Both still answer `null` — a cache that
   * cannot be read costs time, never correctness, and failing the request over
   * one would be the opposite mistake.
   */
  const file = fileFor(key);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if (!absent(e)) noteDisk("read", key, e);
    return null;
  }

  try {
    return JSON.parse(text) as T;
  } catch (e) {
    /**
     * A file that does not parse is one a crash caught mid-write, or one
     * something else truncated. Deleted rather than left in place: kept, it
     * fails this way on every request forever, and the entry it holds is one
     * the next write reproduces from the chain anyway.
     */
    noteDisk("parse", key, e);
    await discard(file, key);
    return null;
  }
}

export async function saveBlob(key: string, value: unknown): Promise<void> {
  const remote = supabase();
  if (remote) {
    try {
      let res: Response;
      try {
        res = await fetch(`${remote.url}/rest/v1/${TABLE}`, {
          method: "POST",
          headers: {
            apikey: remote.key,
            authorization: `Bearer ${remote.key}`,
            "content-type": "application/json",
            prefer: "resolution=merge-duplicates",
          },
          signal: AbortSignal.timeout(10_000),
          // `updated_at` is sent rather than left to its default so it moves on
          // an upsert too, which is when it is actually interesting.
          body: JSON.stringify({
            id: key,
            payload: value,
            updated_at: new Date().toISOString(),
          }),
        });
      } catch (e) {
        throw faultForThrow(e, "supabase write");
      }
      /**
       * The status is looked at now, where it used to be dropped on the
       * floor. A key with a read-only policy answers this write 401 every
       * time, and an indexer holding one would have gone on reporting success
       * for as long as it ran.
       */
      if (!res.ok) {
        throw new UpstreamError(
          faultFor(res.status),
          `${res.status} ${res.statusText}`.trim(),
          "supabase write",
        );
      }
    } catch (e) {
      // Best effort, as above — and, as above, only for an upstream failure.
      if (!(e instanceof UpstreamError)) throw e;
      warn("write", key, e);
    }
  }

  /**
   * Written beside the entry and renamed onto it.
   *
   * `writeFile` truncates first and then streams, so a process killed part way
   * through — a redeploy, a serverless instance reclaimed mid-request — leaves
   * a file that is present and half a JSON document. `rename` within one
   * directory is atomic, so a reader sees either the previous entry or the new
   * one and never the seam between them. The temp name carries the pid and a
   * uuid because two requests for the same mint do build at once, and sharing
   * a scratch file is how they would interleave into exactly the corruption
   * this avoids.
   */
  const file = fileFor(key);
  const temp = `${file}.${process.pid}-${randomUUID()}.tmp`;
  try {
    await mkdir(DIR, { recursive: true });
    try {
      await writeFile(temp, JSON.stringify(value));
      await rename(temp, file);
    } catch (e) {
      await discard(temp, key);
      throw e;
    }
  } catch (e) {
    /**
     * A read-only filesystem is the normal deployed case when Supabase is
     * configured, so those three errnos stay silent. Anything else is a cache
     * that could be written and was not — still not worth failing a request
     * over, and worth one line to whoever is watching.
     */
    const code = codeOf(e);
    if (code !== "EROFS" && code !== "EACCES" && code !== "EPERM") {
      noteDisk("write", key, e);
    }
  }
}

export interface Series {
  mint: string;
  interval: number;
  venue: Venue;
  /** Ascending, one per interval, gaps already filled. */
  candles: Candle[];
  /**
   * True only if every bar in here was built from every swap in its window.
   *
   * Stored rather than recomputed because a cached series outlives the request
   * that built it: a window served three-quarters from cache reported itself
   * exact on the strength of the one fresh bar, which is how a chart sampled
   * from 1.8 million swaps came back labelled "every trade".
   */
  exact: boolean;
  /** When the newest bar was built, so a live token can be topped up. */
  builtAt: number;
}

export const loadSeries = (mint: string, interval: number) =>
  loadBlob<Series>(`series:${mint}:${interval}`);

export const saveSeries = (series: Series) =>
  saveBlob(`series:${series.mint}:${series.interval}`, series);

/**
 * Which parts of a window the cache cannot answer.
 *
 * Returned as whole intervals so the caller fetches bar-aligned ranges. The
 * newest cached bar is always refetched: it was built while its own interval
 * was still open, so it is the one bar that can still change.
 */
export function missingRanges(
  series: Series | null,
  from: number,
  to: number,
  interval: number,
): { from: number; to: number }[] {
  const start = Math.floor(from / interval) * interval;
  const end = Math.ceil(to / interval) * interval;
  if (!series || series.candles.length === 0) return [{ from: start, to: end }];

  const have = new Set(series.candles.map((c) => c.t));
  const newest = series.candles[series.candles.length - 1]?.t ?? 0;
  have.delete(newest);

  const gaps: { from: number; to: number }[] = [];
  let open: { from: number; to: number } | null = null;
  for (let t = start; t < end; t += interval) {
    if (have.has(t)) {
      if (open) {
        gaps.push(open);
        open = null;
      }
      continue;
    }
    if (open) open.to = t + interval;
    else open = { from: t, to: t + interval };
  }
  if (open) gaps.push(open);
  return gaps;
}

/** Newly built bars over cached ones, ascending, one per interval. */
export function mergeCandles(existing: Candle[], fresh: Candle[]): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const c of existing) byTime.set(c.t, c);
  for (const c of fresh) byTime.set(c.t, c);
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

/**
 * What has already been built, for the page to offer back.
 *
 * There is no list of "tokens you can replay" — it is any Solana mint, and
 * nothing is indexed ahead of time. What there IS is a list of tokens this
 * install has already reconstructed, and those are worth surfacing because
 * they load in a couple of seconds instead of ten.
 *
 * Kept as its own small blob rather than by scanning the cache: the file
 * backend names its files by hash, and the Supabase one would need a query per
 * key. One index, rewritten on each build, answers it either way.
 */
export interface BuiltToken {
  mint: string;
  name?: string;
  symbol?: string;
  image?: string;
  /** Bar width the token was last drawn at. */
  interval: number;
  bars: number;
  firstTs: number;
  lastTs: number;
  /** Swaps on the charted book over its life. */
  swaps: number;
  builtAt: number;
}

const INDEX_KEY = "index:tokens";
const INDEX_MAX = Number(process.env.TRICKSHOT_INDEX_MAX ?? 60);

/**
 * An empty list here means the store had nothing to give, and deliberately
 * does not say whether that is a cold cache or an outage.
 *
 * The distinction is real and is NOT hidden — `warn` says it out loud where
 * there is someone to hear it — but it is not raised, because unlike every
 * other reader in `src/server` this one makes no claim about a token. A short
 * gallery costs a reader the shortcut of clicking a mint they can still paste,
 * where raising would take down the page that holds the box they paste it in:
 * `src/app/page.tsx` reads this list to render the front door. Cache down and
 * cache cold both mean the same thing to the reader — nothing to click — so
 * they are answered the same way.
 */
export async function builtTokens(): Promise<BuiltToken[]> {
  return (await loadBlob<BuiltToken[]>(INDEX_KEY)) ?? [];
}

/**
 * Newest first, one row per mint, MERGED with whatever is already there.
 *
 * Merged rather than replaced because the three paths that build a chart know
 * different things about the token: the mint-only rebuild has its name and its
 * lifetime swap count, a wallet replay has the name but only its own window,
 * and the trader board has neither. Overwriting from whichever ran last is how
 * a token that was fully rebuilt an hour ago loses its name.
 */
export async function rememberToken(
  token: Partial<BuiltToken> & { mint: string },
): Promise<void> {
  const held = await builtTokens();
  const existing = held.find((t) => t.mint === token.mint);

  const merged: BuiltToken = {
    mint: token.mint,
    name: token.name ?? existing?.name,
    symbol: token.symbol ?? existing?.symbol,
    image: token.image ?? existing?.image,
    interval: token.interval ?? existing?.interval ?? 0,
    bars: Math.max(token.bars ?? 0, existing?.bars ?? 0),
    firstTs: Math.min(
      token.firstTs || Infinity,
      existing?.firstTs || Infinity,
    ),
    lastTs: Math.max(token.lastTs ?? 0, existing?.lastTs ?? 0),
    swaps: Math.max(token.swaps ?? 0, existing?.swaps ?? 0),
    builtAt: token.builtAt ?? existing?.builtAt ?? 0,
  };
  if (!Number.isFinite(merged.firstTs)) merged.firstTs = 0;

  const next = [merged, ...held.filter((t) => t.mint !== token.mint)].slice(
    0,
    INDEX_MAX,
  );
  await saveBlob(INDEX_KEY, next);
}
