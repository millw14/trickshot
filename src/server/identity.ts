import { config } from "./config";
import {
  faultFor,
  faultForThrow,
  optional,
  rpcCall,
  UpstreamError,
} from "./upstream";

/**
 * Names for addresses, where Helius knows one.
 *
 * A board of base58 is a board nobody reads. The Wallet Identity API turns a
 * useful fraction of it into people — MEASURED on this token's board, of 22
 * addresses looked up in 1.7 seconds:
 *
 *      HDixbrzw   +$4.7M    "latentfish83215" on Pump.fun
 *      2M2vLX34   +$1.6M    "SossaDotKek" on Pump.fun
 *      498g1rVn   +$487k    Frank Degods
 *      8deJ9xeU    -$27k    Cooker @CookerFlips
 *
 * Most addresses come back unknown, which is expected and fine: an unnamed
 * wallet keeps its address. Nothing here is load-bearing — a failed lookup
 * costs a label, never a number — so every UPSTREAM failure resolves to "no
 * name". Only upstream: a bug in this file is not a wallet without a name and
 * is left to travel.
 *
 * Resolving to "no name" is right for drawing a row and wrong for writing one
 * down, so which addresses were never asked about is reported alongside the
 * names rather than left to be inferred from their absence. See
 * `IdentityReport`.
 *
 * The Wallet API is in beta and needs a paid plan; a free key answers 403.
 */

/** The documented ceiling for one batch-identity request. */
const BATCH = 100;

export interface Identity {
  /** A human name: an exchange, a protocol, a person. */
  name?: string;
  /** "Centralized Exchange", "Individual", "Key Opinion Leader". */
  category?: string;
  /** "exchange", "wallet", "program", "unknown". */
  type?: string;
}

interface IdentityRow {
  address?: string | null;
  name?: string;
  category?: string;
  type?: string;
}

/**
 * The names, and separately the addresses nobody ever got an answer about.
 *
 * A `Map`, so every existing caller reads it the way it always did. The extra
 * set is for the one thing a plain map cannot express: an address that is
 * missing because the API said it has no name, and an address that is missing
 * because the request carrying it was throttled, are not the same fact.
 *
 * The difference matters wherever the answer is REMEMBERED. `history.ts`
 * records a verdict for every address it asked about — `known[wallet] = {}`
 * for the unnamed — and never asks again, so one 429 makes a board full of
 * wallets permanently anonymous and persists that. An address in `unread` was
 * not looked up; nothing is known about it either way, and nothing about it
 * should be written down.
 */
export class IdentityReport extends Map<string, Identity> {
  readonly unread = new Set<string>();
}

/**
 * Look up many addresses at once.
 *
 * Only addresses with an actual NAME come back in the map. The API also
 * returns tags — "Pump.fun User", "Jup.ag User" — for a much larger share, and
 * those are deliberately dropped: they describe what a wallet has used, not
 * who it is, and on a pump.fun token every row would read "Pump.fun User".
 */
export async function identify(
  addresses: string[],
): Promise<IdentityReport> {
  const found = new IdentityReport();
  const unique = [...new Set(addresses)].filter(Boolean);
  if (unique.length === 0) return found;

  const batches: string[][] = [];
  for (let i = 0; i < unique.length; i += BATCH) {
    batches.push(unique.slice(i, i + BATCH));
  }

  const pages = await Promise.all(
    // Per batch rather than around the whole set, so one throttled page does
    // not cost the names on the pages that answered.
    batches.map(async (batch): Promise<IdentityRow[]> => {
      try {
        let res: Response;
        try {
          res = await fetch(
            `https://api.helius.xyz/v1/wallet/batch-identity?api-key=${config.apiKey}`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              signal: AbortSignal.timeout(15_000),
              body: JSON.stringify({ addresses: batch }),
            },
          );
        } catch (e) {
          throw faultForThrow(e, "batch-identity");
        }
        /**
         * Classified even though the answer here is always "carry on without
         * it": the 403 a free key gets is a plan that does not cover this
         * endpoint and the 429 next to it is a key that is merely busy, and
         * the two stop being the same silence the moment anyone looks.
         */
        if (!res.ok) {
          throw new UpstreamError(
            faultFor(res.status),
            `${res.status} ${res.statusText}`.trim(),
            "batch-identity",
          );
        }
        let body: unknown;
        try {
          body = await res.json();
        } catch (e) {
          throw faultForThrow(e, "batch-identity");
        }
        return Array.isArray(body) ? (body as IdentityRow[]) : [];
      } catch (e) {
        /**
         * Swallowed here rather than by `optional` so the addresses can be
         * marked unread on the way past: carrying on without the names is
         * still right, but the caller has to be able to tell that this batch
         * never answered. Only upstream, for the reason at the top of the
         * file — a bug is not a wallet without a name.
         */
        if (!(e instanceof UpstreamError)) throw e;
        for (const address of batch) found.unread.add(address);
        return [];
      }
    }),
  );

  for (const rows of pages) {
    for (const row of rows) {
      if (!row?.address || !row.name) continue;
      found.set(row.address, {
        name: row.name,
        category: row.category,
        type: row.type,
      });
    }
  }
  return found;
}

export interface TokenIdentity {
  name?: string;
  symbol?: string;
  image?: string;
}

/**
 * What a token is called, from DAS.
 *
 * The identity endpoint answers "unknown" for a mint — it names wallets and
 * programs, not tokens — so the name comes from the asset's own metadata.
 * MEASURED: `Ai66LHZG…` is Catecoin (CATE), which is a great deal more use in
 * a list than `Ai66LHZG…` is.
 */
export async function tokenIdentity(mint: string): Promise<TokenIdentity> {
  // A token that cannot be named is drawn under its mint, which is what the
  // caller would have had anyway. Never a reason to fail the chart.
  return optional<TokenIdentity>(async () => {
    const asset = await rpcCall<{
      content?: {
        metadata?: { name?: string; symbol?: string };
        links?: { image?: string };
        files?: { uri?: string; cdn_uri?: string; mime?: string }[];
      };
    }>(config.rpcUrl, "getAsset", { id: mint }, 15_000);
    const content = asset?.content;
    /**
     * The CDN copy first, the original only as a fallback.
     *
     * Token art is hosted wherever its creator put it, and plenty of those
     * hosts refuse to serve it to anyone else. MEASURED on this token: its
     * image returns 403 when a browser asks with a Referer header and 200
     * without, which is hotlink protection — so it loaded from curl and not
     * from the page. Helius mirrors the same file and serves it to anyone.
     */
    const file = content?.files?.find((f) => f.cdn_uri || f.uri);
    return {
      name: content?.metadata?.name,
      symbol: content?.metadata?.symbol,
      image: file?.cdn_uri ?? content?.links?.image ?? file?.uri,
    };
  }, {});
}
