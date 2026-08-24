import { NextResponse } from "next/server";
import { isAddress } from "@/server/address";
import { readOnly } from "@/server/config";
import { relatedWallets } from "@/server/history";
import { bugMessage, describe, UpstreamError } from "@/server/upstream";
import { SolPriceUnavailable } from "@/server/solPrice";

/**
 * The other wallets a wallet appears to be operating with, on one token.
 *
 * Its own endpoint because it is optional and slow-ish: it reads a slice of
 * the subject's non-token history to find funding legs, then reads every
 * candidate it keeps. A replay never waits for this.
 *
 * The links are INFERENCE. Each one carries the evidence that produced it so
 * a reader can judge it, and nothing here is folded into anyone's PnL.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const mint = params.get("mint")?.trim() ?? "";
  const wallet = params.get("wallet")?.trim() ?? "";

  // Decoded, not counted — see `isAddress`.
  if (!isAddress(mint) || !isAddress(wallet)) {
    return NextResponse.json(
      { error: "a valid mint and wallet are required" },
      { status: 400 },
    );
  }

  try {
    /**
     * Linked wallets are chosen, not discovered on demand: the owner opens a
     * wallet and computes its graph, and every visitor then sees it. Asking
     * for one that was never computed says so rather than building it.
     */
    const report = await relatedWallets(mint, wallet, !readOnly());
    if (report === "not computed") {
      return NextResponse.json(
        { error: "linked wallets have not been worked out for this wallet" },
        { status: 404 },
      );
    }
    if (!report) {
      // Said only when the graph was actually worked out and came back empty;
      // a read that failed throws and is answered below.
      return NextResponse.json(
        { error: "this wallet has no history on this mint" },
        { status: 404 },
      );
    }
    return NextResponse.json(report);
  } catch (error) {
    /**
     * The graph reads a slice of the subject's whole history and then every
     * candidate it keeps, so a key that runs out part way through is ordinary.
     * Saying so leaves the door open to try again, where "no linked wallets"
     * would have closed the question on evidence nobody ever collected.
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
