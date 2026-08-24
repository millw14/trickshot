/**
 * Sound for the replay.
 *
 * Through Web Audio rather than `<audio>` elements for two reasons. Several
 * sells can land in the same second and each needs its own voice, which one
 * element cannot give — it would cut itself off. And the recorder needs the
 * sound as a MediaStream track to put in the file, which only an audio graph
 * can hand over.
 *
 * Everything here fails quietly. A browser that refuses to decode a clip, or
 * to start audio at all, should cost the sound and nothing else.
 */

import { attach as attachMusic, duck as duckMusic } from "./music";

export type Cue =
  | "kaching"
  | "bandos"
  | "buy"
  | "rug"
  | "liftoff"
  | "win"
  | "loss"
  | "click";

type Spec = {
  file: string;
  /**
   * Level relative to the master gain.
   *
   * The clips are all mastered to the same peak, which is what makes them
   * comparable, but they are not all doing the same job — a tick that fires on
   * most bars has to sit under a fanfare that fires twice in a replay, or it
   * is the only thing anyone hears.
   */
  gain: number;
  /**
   * Repeats closer together than this are dropped.
   *
   * A bar is `STEP_MS / speed` apart, which at eight times speed is 75ms. A
   * cue driven off bars would otherwise machine-gun on a busy stretch, and
   * several voices of the same clip stacked a frame apart is not a rhythm, it
   * is a smear that also gets much louder than one voice.
   */
  minGapMs: number;
  /**
   * Random pitch spread, in cents, applied per voice.
   *
   * Only for cues that repeat. The identical sample fired forty times running
   * reads as a stuck machine; a few cents either way is enough for the ear to
   * hear separate events instead.
   */
  /**
   * How far to push the music bed down while this cue rings, 0..1.
   *
   * Only the cues that carry a moment. Ducking on a till would pump the bed
   * on every second bar, which is a compressor artefact rather than emphasis —
   * so `kaching`, `buy` and `click` deliberately have none.
   */
  duck?: number;
  vary?: number;
};

const CUES: Record<Cue, Spec> = {
  /** A till on a sell. */
  kaching: { file: "/sfx/kaching.mp3", gain: 1, minGapMs: 110, vary: 90 },
  /** The fanfare, every $20K gained. */
  bandos: { file: "/sfx/bandos.mov", gain: 0.9, minGapMs: 400, duck: 0.35 },
  /** A muted thump on a buy — the other half of the rhythm the sells carry. */
  buy: { file: "/sfx/buy.mp3", gain: 0.4, minGapMs: 90, vary: 160 },
  /** A drop, every $20K given back from a high. */
  rug: { file: "/sfx/rug.mp3", gain: 0.8, minGapMs: 500, duck: 0.45 },
  /** A riser as the replay leaves the first bar. */
  liftoff: { file: "/sfx/liftoff.mp3", gain: 0.65, minGapMs: 600, duck: 0.5 },
  /** The finale, when the wallet ends up. */
  win: { file: "/sfx/win.mp3", gain: 0.9, minGapMs: 1500, duck: 0.3 },
  /** The finale, when it does not. */
  loss: { file: "/sfx/loss.mp3", gain: 0.75, minGapMs: 1500, duck: 0.4 },
  /** A control being pressed. */
  click: { file: "/sfx/click.mp3", gain: 0.35, minGapMs: 40 },
};

/**
 * The QuickTime container is audio only, and decoded by the platform rather
 * than by a tag, which is why it works at all despite the extension.
 */

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let capture: MediaStreamAudioDestinationNode | null = null;
const buffers = new Map<Cue, AudioBuffer>();
const lastAt = new Map<Cue, number>();
let loading: Promise<void> | null = null;

function context(): AudioContext | null {
  if (ctx) return ctx;
  try {
    ctx = new AudioContext();
    master = ctx.createGain();
    master.gain.value = 0.6;
    master.connect(ctx.destination);
    // A second sink, so a recording can carry the same sound the page plays.
    capture = ctx.createMediaStreamDestination();
    master.connect(capture);
    /**
     * Hand the music bed this same graph.
     *
     * It deliberately owns no context of its own: a second one could not reach
     * `capture`, so a recording would carry the cues and not the music it was
     * played over. Imported statically here and dynamically there, so the two
     * modules never form a cycle a bundler has to pick an order for.
     */
    attachMusic(ctx, master);
    return ctx;
  } catch {
    return null;
  }
}

/**
 * Decode every clip once.
 *
 * Called on a user gesture, because a browser will not start an AudioContext
 * without one and there is no point decoding into a context that cannot run.
 */
export function prepare(): Promise<void> {
  const audio = context();
  if (!audio) return Promise.resolve();
  if (audio.state === "suspended") void audio.resume();
  loading ??= Promise.all(
    (Object.keys(CUES) as Cue[]).map(async (cue) => {
      try {
        const res = await fetch(CUES[cue].file);
        if (!res.ok) return;
        buffers.set(cue, await audio.decodeAudioData(await res.arrayBuffer()));
      } catch {
        // A clip that will not decode simply never plays.
      }
    }),
  ).then(() => undefined);
  return loading;
}

/**
 * Fire a cue. Overlapping calls each get their own voice.
 *
 * `level` scales the cue's own gain, for a caller that wants to say how hard
 * this one landed rather than just that it did.
 */
export function play(cue: Cue, level = 1): void {
  const audio = ctx;
  const spec = CUES[cue];
  const buffer = buffers.get(cue);
  if (!audio || !master || !buffer) return;
  if (audio.state === "suspended") void audio.resume();

  const now = audio.currentTime * 1000;
  const previous = lastAt.get(cue);
  if (previous !== undefined && now - previous < spec.minGapMs) return;
  lastAt.set(cue, now);

  try {
    const source = audio.createBufferSource();
    source.buffer = buffer;
    if (spec.vary) {
      // detune leaves the length alone, where playbackRate would also make a
      // repeated cue drift shorter or longer as it retunes.
      try {
        source.detune.value = (Math.random() * 2 - 1) * spec.vary;
      } catch {
        // Older engines have no detune on a buffer source; plain pitch is fine.
      }
    }
    const trim = audio.createGain();
    trim.gain.value = Math.max(0, Math.min(spec.gain * level, 1.5));
    source.connect(trim);
    trim.connect(master);
    source.start();
    /**
     * Push the bed down under the cues that carry a moment.
     *
     * Held for roughly the clip's own length, so the music comes back as the
     * cue finishes rather than while it is still ringing. A no-op when there
     * is no music playing, which is why it can be called unconditionally.
     */
    if (spec.duck) duckMusic(spec.duck, buffer.duration * 1000);
  } catch {
    // Nothing to do; the replay carries on silently.
  }
}

/**
 * Forget the throttle history.
 *
 * A replay that loops starts its cues over, and a gap measured against the
 * previous pass would swallow the first of them.
 */
export function rearm(): void {
  lastAt.clear();
}

/** The sound as a track, for the recorder to mix into the file. */
export function captureTrack(): MediaStreamTrack | null {
  context();
  return capture?.stream.getAudioTracks()[0] ?? null;
}
