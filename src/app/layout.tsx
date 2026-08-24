import type { Metadata } from "next";
import { Martian_Mono, Rubik_Spray_Paint } from "next/font/google";
import { Analytics } from "@vercel/analytics/next";
import { Boot } from "@/components/Boot";
import { AudioDock, ScreenFrame, Ticker } from "@/components/Chrome";
import { Rail } from "@/components/ui";
import "./globals.css";

/**
 * One monospace for everything.
 *
 * Not a stylistic tic — the whole page is addresses, mints, prices and bar
 * counts, and every one of them is read character by character or compared
 * against another. Martian Mono is wide enough that a `0` and an `O` in a mint
 * are not the same shape at 10px, which is the size most of them are shown at.
 */
const mono = Martian_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "700"],
  variable: "--font-mono-ui",
  display: "swap",
});

/**
 * The spray-paint face, for the two or three words a page shouts.
 *
 * Loaded as a display font and used nowhere near a figure: it has no digits
 * worth reading and no case distinction to speak of.
 */
const graffiti = Rubik_Spray_Paint({
  subsets: ["latin"],
  weight: "400",
  variable: "--font-graffiti",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Trickshot",
  description: "Rebuild any Solana token from the chain and play back what any wallet did on it.",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="en"
      className={`${mono.variable} ${graffiti.variable}`}
      /* Boot ships an inline probe that stamps `data-boot` on this element
         during parse, before React hydrates, so a returning visitor never sees
         a frame of the gate. That is precisely an attribute the server could
         not have rendered, which is what this attribute exists to allow. */
      suppressHydrationWarning
    >
      <body>
        {/* First child on purpose: it ships an inline probe that runs during
            parse, so a returning visitor never gets a frame of the gate they
            already passed. Anything above it delays that probe. */}
        <Boot />
        {/* The texture layer.
            Fixed and inert, over the whole viewport rather than per-section, so
            the grain does not restart or change density at a section boundary —
            it is one piece of film the page sits behind. */}
        <div
          aria-hidden
          className="grain scanlines pointer-events-none fixed inset-0 z-50"
        />
        {/* The tube the page sits inside. Below the Rail so the rail ticks are
            not swallowed by the left bar, and far below the modal, which must
            never be framed — a bar over the chart lands in the recording. */}
        <ScreenFrame />
        <Rail caption="trickshot // solana replay" />
        <main className="relative mx-auto w-full max-w-[1200px] px-4 pb-24 sm:px-6">
          {children}
        </main>
        <Ticker />
        <AudioDock />
        <Analytics />
      </body>
    </html>
  );
}
