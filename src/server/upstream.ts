import "server-only";

/**
 * Telling "the chain says nothing" apart from "we could not ask the chain".
 *
 * Every reader in this directory used to collapse both into `null`: a timeout,
 * a 429, a revoked key and a token nobody has ever traded all left the same
 * hole, and the page reported all four as "no trades found for this mint" — a
 * statement about the token that was frequently untrue and that sends anyone
 * debugging it to look at the wrong thing entirely.
 *
 * So a failure is now thrown and an absence is still `null`. Throwing is what
 * makes it correct without any plumbing: it is scoped to the one request that
 * caused it, where a module-level "last error" would be read by whichever
 * concurrent request happened to look next.
 *
 * The distinction the callers have to keep is the whole point of this file. A
 * reader that finds no pool for a mint returns `null` and the page truthfully
 * says the token has no book. A reader that could not reach Helius throws, and
 * the page says so. Anything OPTIONAL — a display name, a thumbnail, the
 * linked-wallet graph — catches the throw at its own call site and carries on
 * without it, because a missing name must never fail a replay.
 */

/** What went wrong, coarse enough to act on and specific enough to report. */
export type Fault =
  | "auth"
  | "rate"
  | "timeout"
  | "network"
  | "rpc"
  | "argument"
  | "upstream";

/**
 * Strip anything that could be the key out of a message.
 *
 * These messages are quoted back to the browser, and some of them are written
 * by `fetch` rather than by us: a malformed `HELIUS_RPC_URL` — which is a
 * user-settable variable, so a typo is all it takes — rejects with
 * `Failed to parse URL from https://…/?api-key=<the key>`, and that string
 * would otherwise be handed to whoever pasted the mint. MEASURED against
 * Node's fetch, not assumed.
 *
 * Done in the constructor rather than at the point of display so that no
 * future path can carry a raw message out. The literal key is redacted as
 * well as the query parameter, because the REST endpoints in `identity.ts`
 * pass it in a header where the surrounding text is not ours to predict.
 *
 * `SUPABASE_KEY` is stripped on the same terms. It travels in a header rather
 * than a URL today, so no MEASURED message carries it — but the reason this
 * function exists is that a message written by somebody else's code turned out
 * to quote its input, and there is no version of that surprise worth meeting
 * twice with one secret covered and the other not.
 */
function redact(message: string): string {
  let clean = message.replace(/([?&]api-key=)[^&\s"']+/gi, "$1<redacted>");
  for (const name of ["HELIUS_API_KEY", "SUPABASE_KEY"]) {
    const secret = process.env[name];
    // Length-guarded: a secret short enough to occur by accident would redact
    // ordinary words out of the sentence and make the report unreadable.
    if (secret && secret.length > 6) clean = clean.split(secret).join("<redacted>");
  }
  return clean;
}

/**
 * The sentence for a 500, with any secret taken out of it.
 *
 * The routes answer a bug in here with its own message, which is right — a
 * fault in this code must not be dressed up as a chain problem. But that is
 * the one path out of the server that does NOT go through `UpstreamError`, so
 * until this existed the claim above ("no future path can carry a raw message
 * out") was true only of the paths that happened to be wrapped. A bug is
 * exactly the case where the message is unpredictable, which is when quoting
 * it raw is least defensible.
 *
 * A non-`Error` throw is stringified rather than read for `.message`, so
 * `throw "boom"` reports `boom` instead of the `{}` that a missing property
 * used to serialise to.
 */
export function bugMessage(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

export class UpstreamError extends Error {
  constructor(
    readonly fault: Fault,
    message: string,
    /** The method or endpoint being read, so a report can name it. */
    readonly source?: string,
  ) {
    super(redact(message));
    this.name = "UpstreamError";
  }
}

/**
 * Sentence for the page, and the status to send it under.
 *
 * Written for someone who pasted a mint and got nothing, not for a log: it
 * says which of the two possible culprits — the key or the chain — to go and
 * look at, because that is the only decision the reader has to make.
 */
export function describe(e: UpstreamError): { status: number; message: string } {
  switch (e.fault) {
    case "auth":
      return {
        status: 502,
        message:
          "Helius rejected the key. Check HELIUS_API_KEY is set and still valid — getTransactionsForAddress needs a paid plan.",
      };
    case "rate":
      return {
        status: 429,
        message:
          "Helius is rate-limiting this key. The token was not read, so this says nothing about it — wait a moment and try again.",
      };
    case "timeout":
      return {
        status: 504,
        message:
          "Helius did not answer in time. A busy token can take a couple of minutes on a first build; try again and it will resume from what was cached.",
      };
    case "network":
      return { status: 502, message: `Could not reach Helius: ${e.message}` };
    case "rpc":
      return { status: 502, message: `Helius returned an error: ${e.message}` };
    case "argument":
      /**
       * 400, because nothing upstream is wrong. The chain read the request and
       * rejected what was in it, so pointing at Helius would send the reader
       * to check a key that is fine — the same wrong turn this file exists to
       * stop. The routes decode addresses before they get here, so reaching
       * this means a parameter they do not validate; it names the value.
       */
      return {
        status: 400,
        message: `Solana rejected that request as malformed: ${e.message}`,
      };
    default:
      return { status: 502, message: `Helius failed: ${e.message}` };
  }
}

/** HTTP status to fault. 429 and the auth pair are the ones worth separating. */
export function faultFor(status: number): Fault {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate";
  return "upstream";
}

/**
 * Turn whatever `fetch` threw into a fault.
 *
 * `AbortSignal.timeout` rejects with a `TimeoutError`, which is worth keeping
 * separate: it is the one failure that a retry genuinely fixes, and on a first
 * build of a busy token it is expected rather than exceptional.
 */
export function faultForThrow(e: unknown, source: string): UpstreamError {
  if (e instanceof UpstreamError) return e;
  const name = (e as { name?: string })?.name;
  const message = e instanceof Error ? e.message : String(e);
  if (name === "TimeoutError" || name === "AbortError") {
    return new UpstreamError("timeout", "the request timed out", source);
  }
  return new UpstreamError("network", message, source);
}

/**
 * Solana's way of saying "that account is not a token".
 *
 * `getTokenLargestAccounts` and `getTokenSupply` answer a perfectly reachable
 * request about a non-token account with `-32602`, the SAME code they use for
 * a genuinely malformed argument. The code alone therefore cannot separate
 * them and the message is the only signal there is, so these three phrases are
 * matched literally — MEASURED against mainnet, an unused 32-byte address
 * returns `Invalid param: not a Token mint` from the first and `Invalid param:
 * could not find account` from the second.
 *
 * Matching on prose is worth doing here only because of which way it fails.
 * An unrecognised `-32602` throws, so a phrase Solana rewrites turns into a
 * loud 400 rather than a quiet and untrue "this token has no trades" — the
 * failure mode this whole file was written to remove.
 */
const NOT_A_TOKEN =
  /not a token (mint|account)|could not find (account|mint)/i;

/**
 * The one place a JSON-RPC response is judged.
 *
 * A JSON-RPC error arrives with HTTP 200 and an `error` member, so a reader
 * that checks `res.ok` and then reads `result` sees `undefined` and calls it
 * an empty answer. That is how a rate limit came to be reported as a token
 * with no trades: only `candles.ts` was reading the error member at all.
 *
 * The subtler half is `-32602`. It is not a failure to reach the chain — the
 * chain read the request and gave a verdict on it — so dressing it up as one
 * is the same lie as the old `null`, told in the other direction: asking about
 * an address nobody has ever minted a token at got `Helius returned an error`
 * and a 502, which blames the key for the honest answer that there is no book.
 * A verdict of "that is not a token" is an ABSENCE and returns `null`, and the
 * routes then say the true thing they already had a sentence for.
 */
export function rpcResult<T>(
  body: { result?: T; error?: { code?: number; message?: string } },
  source: string,
): T | null {
  if (body.error) {
    const code = body.error.code;
    const message = body.error.message ?? "unknown RPC error";

    // Some gateways report throttling in the RPC body rather than the status.
    if (code === -32005 || /rate.?limit|too many/i.test(message)) {
      throw new UpstreamError("rate", message, source);
    }

    if (code === -32602) {
      // The chain answered: there is no token here. Not a fault.
      if (NOT_A_TOKEN.test(message)) return null;
      // Anything else at -32602 is a parameter WE built wrong — a 400 that
      // names the value, never a report that the chain is unwell.
      throw new UpstreamError("argument", message, source);
    }

    throw new UpstreamError("rpc", message, source);
  }
  return body.result ?? null;
}

/**
 * A POST to the RPC endpoint that reports what happened.
 *
 * `params` is passed through as given: standard RPC methods take a positional
 * array and Helius's DAS methods take a single object, and wrapping a DAS
 * object in an array is rejected.
 */
export async function rpcCall<T>(
  url: string,
  method: string,
  params: unknown,
  timeoutMs = 20_000,
): Promise<T | null> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params }),
    });
  } catch (e) {
    throw faultForThrow(e, method);
  }
  if (!res.ok) {
    throw new UpstreamError(
      faultFor(res.status),
      `${res.status} ${res.statusText}`.trim(),
      method,
    );
  }
  let body: { result?: T; error?: { code?: number; message?: string } };
  try {
    body = await res.json();
  } catch (e) {
    throw faultForThrow(e, method);
  }
  return rpcResult<T>(body, method);
}

/**
 * Run something optional and swallow only an upstream failure.
 *
 * For the reads whose absence costs a label rather than the answer — a token's
 * name, its artwork, the linked-wallet graph. A genuine bug still throws,
 * which is the difference between this and a bare `catch {}`.
 */
export async function optional<T>(
  run: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof UpstreamError) return fallback;
    throw e;
  }
}
