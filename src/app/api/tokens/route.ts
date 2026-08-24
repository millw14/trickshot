import { NextResponse } from "next/server";
import { replayable } from "@/server/history";
import { bugMessage } from "@/server/upstream";

/**
 * Tokens this install has already reconstructed.
 *
 * NOT a catalogue of what can be replayed — that is every mint on Solana, and
 * nothing here is indexed ahead of time. This is the far smaller and more
 * useful list: the ones already built, which redraw from cache in a couple of
 * seconds rather than reading windows across their whole life again.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json({ tokens: await replayable() });
  } catch (error) {
    /**
     * There is no upstream branch here, because this endpoint reads the store
     * and the store does not raise: an unreachable Supabase falls through to
     * disk and a cold disk answers `null`, so `builtTokens` returns an empty
     * list either way and says so in its own comment. A branch for
     * `UpstreamError` sat here claiming to tell an outage apart from an
     * install that has built nothing; it could never run, and a comment
     * describing behaviour the code does not have is worse than none.
     *
     * What still reaches this is a bug — including one `loadBlob` refuses to
     * swallow — and a bug is not a chain problem and must not be dressed up
     * as one.
     */
    return NextResponse.json({ error: bugMessage(error) }, { status: 500 });
  }
}
