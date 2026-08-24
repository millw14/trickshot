import { NextResponse } from "next/server";
import { isAddress } from "@/server/address";
import { readOnly } from "@/server/config";
import { indexed, traderBoard } from "@/server/history";
import { bugMessage, describe, UpstreamError } from "@/server/upstream";
import { SolPriceUnavailable } from "@/server/solPrice";

/**
 * Who made and lost the most on a token.
 *
 * Its own endpoint because it is slow for a reason that will not go away:
 * every wallet it ranks has its complete history on the mint read back, which
 * is the only way to put an honest number beside an address. MEASURED on a
 * 27-day token, the chart takes about six seconds and this takes eighty.
 *
 * Asking for both in one request meant a blank page for a minute and a half to
 * see a chart that had been ready the whole time. The page now draws the chart
 * as soon as it has it and calls this after.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const mint = params.get("mint")?.trim() ?? "";
  // `update` reads every ranked wallet's transactions since the last build.
  // Without it the stored books are simply re-marked at the current price.
  // Re-reading every ranked wallet is the slow path, and the owner's to spend.
  const update = params.get("update") === "1" && !readOnly();
  // Decoded, not counted — see `isAddress`. A 44-character string that is not
  // 32 bytes is refused here rather than upstream, where it came back as a
  // report that the chain had failed.
  if (!isAddress(mint)) {
    return NextResponse.json({ error: "a valid mint is required" }, { status: 400 });
  }

  /**
   * A board for a token that is not on the site is a full build — a couple of
   * hundred wallets read in full — so it is gated the same way the chart is.
   * Without this a visitor could start one for any mint they liked simply by
   * asking for its board instead of its chart.
   */
  if (readOnly() && !(await indexed(mint))) {
    return NextResponse.json(
      { error: "that token is not on this site yet" },
      { status: 404 },
    );
  }

  try {
    const board = await traderBoard(mint, update);
    if (!board) {
      /**
       * Reached only when the chain WAS read and nobody came back: no pool
       * holding the mint, or a pool nobody has traded. A read that failed
       * throws instead and is answered below — this endpoint and the chart's
       * were the two that reported a throttled key as a token with no trades.
       */
      return NextResponse.json(
        { error: "no pool holding this mint has any trades to rank" },
        { status: 404 },
      );
    }
    return NextResponse.json(board);
  } catch (error) {
    /**
     * A board is eighty seconds of reading, so it meets a rate limit more
     * often than anything else here. Answering with the fault means the page
     * can say to wait rather than claiming the token has no traders, and the
     * 429 lets a caller that retries know to leave a gap.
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
    // A bug in here is not a chain problem and must not be dressed up as one.
    return NextResponse.json({ error: bugMessage(error) }, { status: 500 });
  }
}
