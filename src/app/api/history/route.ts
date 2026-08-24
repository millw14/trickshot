import { NextResponse } from "next/server";
import { isAddress } from "@/server/address";
import { readOnly } from "@/server/config";
import { indexed, reconstruct, replayFrom } from "@/server/history";
import { bugMessage, describe, UpstreamError } from "@/server/upstream";
import { SolPriceUnavailable } from "@/server/solPrice";

/**
 * Rebuild a token from the chain, and optionally one wallet's trades on it.
 *
 * Runs the reconstruction in-process rather than proxying to a worker: this
 * app has no stream to keep alive, so the only thing a separate process would
 * add is a second thing to deploy. A rebuild is cached per mint, so asking
 * about a second wallet on the same token costs that wallet's history alone.
 */
export const dynamic = "force-dynamic";
/** A first reconstruction reads a few hundred windows; it needs the headroom. */
export const maxDuration = 300;

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const mint = searchParams.get("mint")?.trim() ?? "";
  const wallet = searchParams.get("wallet")?.trim() || undefined;
  const lead = Number(searchParams.get("lead") ?? 300);
  /**
   * Extra wallets replayed as ONE position with the subject. Capped, because
   * each one is a full history read and the caller is waiting.
   */
  const alongside = (searchParams.get("with") ?? "")
    .split(",")
    .map((w) => w.trim())
    .filter((w) => w && isAddress(w))
    .slice(0, 8);

  /**
   * Checked before anything is fetched: these values are interpolated into
   * upstream RPC requests, and an address is the only thing that belongs
   * there. `isAddress` decodes rather than counting characters, so a string
   * the chain would reject as the wrong size is refused here — where the
   * mistake is — instead of coming back as a report that Helius is unwell.
   */
  if (!isAddress(mint)) {
    return NextResponse.json({ error: "a valid mint is required" }, { status: 400 });
  }
  if (wallet && !isAddress(wallet)) {
    return NextResponse.json({ error: "wallet is not an address" }, { status: 400 });
  }

  /**
   * Replaying is always allowed; INDEXING is not.
   *
   * A visitor who pastes an unknown mint gets told it is not on the site
   * rather than silently building it. Everything already indexed — including
   * any wallet on it — is served to everyone.
   */
  if (readOnly() && !(await indexed(mint))) {
    return NextResponse.json(
      { error: "that token is not on this site yet" },
      { status: 404 },
    );
  }

  try {
    const history = await reconstruct(mint, wallet, lead, alongside);
    if (!history) {
      /**
       * Reached only when the chain WAS read and had nothing to give: no pool
       * holding the mint, or a pool with no swap in its life. A read that
       * failed throws instead and is answered below, and that separation is
       * the only reason this sentence can be trusted — it used to be what a
       * rate-limited key said too.
       */
      return NextResponse.json(
        { error: "no pool holding this mint has any trades to chart" },
        { status: 404 },
      );
    }
    if (!wallet) return NextResponse.json(history);

    // The wallet's own window replaces the token-wide one, so the replay opens
    // on its trades rather than on the token's whole life.
    const replay = replayFrom(mint, wallet, history.candles, lead, alongside);
    return NextResponse.json({
      ...history,
      wallet,
      candles: replay?.candles ?? history.candles,
      trades: replay?.trades ?? [],
      points: replay?.points ?? [],
    });
  } catch (error) {
    /**
     * Say which of the three things to go and do.
     *
     * Someone who pasted a mint and got nothing can only fix their key, wait
     * and retry, or accept that the token has no book — so the answer names
     * one of those rather than making them open devtools to guess. `describe`
     * carries the status with the sentence: 429 for a throttled key, so a
     * caller retrying on a timer is told to back off rather than told the
     * token does not exist.
     */
    if (error instanceof UpstreamError) {
      const { status, message } = describe(error);
      return NextResponse.json({ error: message }, { status });
    }
    /**
     * The price feed is a second upstream, and not Helius. Its own message
     * says so; sending it through the 500 path below would file it as a bug
     * in here and hide the one fact that makes it actionable.
     */
    if (error instanceof SolPriceUnavailable) {
      return NextResponse.json({ error: error.message }, { status: 502 });
    }
    /**
     * Everything else is a bug in here, and stays a 500 with its own message.
     * Relabelling it as a chain problem would send the reader to check a key
     * that is fine, which is the mistake this whole change exists to undo.
     */
    return NextResponse.json(
      { error: bugMessage(error) },
      { status: 500 },
    );
  }
}
