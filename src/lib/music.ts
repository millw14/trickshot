/**
 * Background music for the page and the replay.
 *
 * A sibling of `sound.ts`, and deliberately not a copy of it. The cues there
 * are dozens of short one-shots that all want their own voice; this is one
 * long loop at a time, so almost none of that machinery applies. What does
 * carry over is the shape: module-level singletons, Web Audio rather than an
 * `<audio>` element, and every failure path ending in silence rather than an
 * exception.
 *
 * ## Why this module does not own an AudioContext
 *
 * `record.ts` puts exactly one audio track into the file — the one
 * `sound.captureTrack()` hands back, which is a `MediaStreamAudioDestination`
 * fed by sound.ts's master gain. A second AudioContext here would produce a
 * second track that the recorder has no way to mix in, so the music would be
 * on the page and missing from the MP4. That is the one failure this app
 * cannot have: the whole point of the export is that the file matches the
 * screen. So music borrows sound.ts's context and hangs itself off the same
 * master, which puts it in both sinks — speakers and recording — for free.
 *
 * That borrowing needs one line in sound.ts (see `attach` below). Until that
 * line exists this module is inert: it plays nothing rather than quietly
 * opening a context of its own. A dead music toggle is a bug someone notices
 * in the first minute; music that plays on screen and vanishes from the
 * export is a bug that ships.
 */

export type Track = "bed" | "drive";

type Spec = {
  file: string;
  /**
   * Level relative to the music bus.
   *
   * The two beds are not equally busy — a dense four-on-the-floor bed reads
   * much louder than a sparse ambient one at the same peak, so the driving
   * track is trimmed down to sit at the same subjective level as the calm one
   * and a switch between them does not read as a volume change.
   */
  gain: number;
};

const TRACKS: Record<Track, Spec> = {
  /** Calm ambient, for the page sitting idle. */
  bed: { file: "/sfx/music-bed.mp3", gain: 1 },
  /** Driving techno, for a replay in flight. */
  drive: { file: "/sfx/music-drive.mp3", gain: 0.85 },
};

/**
 * Where the music bus sits relative to sound.ts's master.
 *
 * Low on purpose. A kaching landing under a bed is the whole reward loop of
 * the replay, and music that competes with it has taken away the thing people
 * are watching for. A quarter of master leaves the cues obviously on top even
 * before the duck.
 */
const LEVEL = 0.25;

/** Long enough that a start or a stop reads as a decision, not a dropout. */
const FADE_S = 0.8;

/**
 * How much of the loop point is welded (see `weld`).
 *
 * Short, because the overlap prints the same material twice: long enough to
 * cover a waveform discontinuity, short enough that a transient inside the
 * window does not audibly double.
 */
const WELD_S = 0.09;

/** Duck shape: fast down, hold under the cue, unhurried back up. */
const DUCK_IN_S = 0.08;
const DUCK_OUT_S = 0.45;

type Voice = { track: Track; source: AudioBufferSourceNode; gain: GainNode };

let audio: AudioContext | null = null;
let bus: GainNode | null = null;
let voice: Voice | null = null;
/**
 * The bed the caller has asked for, which is not the same as the bed that is
 * sounding. Decoding a minute of audio takes long enough that a toggle driven
 * off `voice` alone would sit visibly "off" after the user turned it on, and
 * a `stop()` arriving mid-decode has to be able to cancel a start that has
 * not happened yet.
 */
let wanted: Track | null = null;
/** Survives a stop, so the next start resumes whichever bed was last chosen. */
let preferred: Track = "bed";
const buffers = new Map<Track, AudioBuffer>();
const decoding = new Map<Track, Promise<AudioBuffer | null>>();
/** Context time at which the current duck begins releasing. */
let duckRelease = 0;
let warned = false;

/**
 * Adopt sound.ts's graph. Called from sound.ts's `context()`, once, with its
 * AudioContext and its master gain:
 *
 *     attachMusic(ctx, master);
 *
 * Routing through master rather than straight to `ctx.destination` is what
 * puts music in the recording, because master is what feeds the capture node.
 */
export function attach(ctx: AudioContext, into: AudioNode): void {
  if (audio === ctx && bus) return;
  try {
    // A different context means a different sample rate is possible, and
    // buffers decoded for the old one are no longer trustworthy.
    if (audio !== ctx) {
      buffers.clear();
      decoding.clear();
      voice = null;
    }
    audio = ctx;
    bus = ctx.createGain();
    bus.gain.value = LEVEL;
    bus.connect(into);
  } catch {
    audio = null;
    bus = null;
    return;
  }
  // A start that arrived before the graph existed is honoured now rather than
  // dropped, so music does not depend on which module woke up first.
  if (wanted && !voice) void start(wanted);
}

/**
 * The shared graph, building it if nobody has yet.
 *
 * `captureTrack()` is called purely for its side effect: it is sound.ts's
 * public way of forcing `context()` to run, and `context()` is where `attach`
 * fires. Imported dynamically so the two modules never form a static cycle —
 * sound.ts imports `attach` from here, and a static import back would leave a
 * bundler to pick an evaluation order.
 *
 * Safe before a user gesture. A context created without one starts suspended,
 * exactly as in sound.ts, and every entry point below asks it to resume; the
 * bed then becomes audible mid-buffer once a gesture finally lands.
 */
async function open(): Promise<{ ctx: AudioContext; out: GainNode } | null> {
  if (!bus) {
    try {
      const sound = await import("./sound");
      sound.captureTrack();
    } catch {
      // Nothing to do; music simply does not play.
    }
  }
  if (!audio || !bus) {
    if (!warned && process.env.NODE_ENV !== "production") {
      warned = true;
      console.warn(
        "music: no shared AudioContext — sound.ts must call attach(ctx, master)",
      );
    }
    return null;
  }
  if (audio.state === "suspended") void audio.resume();
  return { ctx: audio, out: bus };
}

/**
 * Crossfade the loop point into the head of the buffer.
 *
 * `loop = true` splices `loopEnd` back to `loopStart` with no fade at all, so
 * any level or phase difference across the seam is a click. There is no way
 * to fade that seam on a single looping source, so the fade is baked in once
 * at decode time instead: the last `WELD_S` of the file is mixed over the
 * first `WELD_S` with equal-power ramps and the buffer is shortened by that
 * much, which makes the end and the start of the shortened buffer the same
 * material and the wrap continuous.
 *
 * What this does NOT fix, and cannot: a generated bed is very unlikely to be
 * an exact whole number of bars, so the wrap will still land a beat early or
 * late. That is a tempo discontinuity, not a waveform one — no crossfade
 * repairs it, and pretending otherwise would just hide it behind a smear. The
 * honest fix is a bed rendered to a bar-accurate length. This removes the
 * click; the groove across the seam is the bed's job.
 */
function weld(ctx: AudioContext, buffer: AudioBuffer): AudioBuffer {
  const span = Math.min(
    Math.floor(WELD_S * buffer.sampleRate),
    Math.floor(buffer.length / 4),
  );
  // Too short to be worth folding, and short enough that the arithmetic below
  // stops being meaningful.
  if (span < 64) return buffer;
  const length = buffer.length - span;
  try {
    const out = ctx.createBuffer(
      buffer.numberOfChannels,
      length,
      buffer.sampleRate,
    );
    for (let ch = 0; ch < buffer.numberOfChannels; ch += 1) {
      const src = buffer.getChannelData(ch);
      const dst = out.getChannelData(ch);
      dst.set(src.subarray(0, length));
      for (let i = 0; i < span; i += 1) {
        const t = ((i + 0.5) / span) * (Math.PI / 2);
        // sin/cos rather than a linear pair, because two uncorrelated signals
        // summed with linear ramps dip by 3dB in the middle of the crossfade.
        dst[i] = src[i] * Math.sin(t) + src[length + i] * Math.cos(t);
      }
    }
    return out;
  } catch {
    // A buffer that cannot be rebuilt still loops, just with the seam it came
    // with, which is better than no music.
    return buffer;
  }
}

/**
 * Fetch and decode one bed, once.
 *
 * Nothing here is called until a bed is actually wanted. These files are a
 * minute each and an order of magnitude larger than any cue, so decoding them
 * the way `sound.prepare()` decodes its clips — everything, up front, on the
 * first gesture — would spend megabytes on a feature most visitors never turn
 * on. The in-flight map is what keeps a double start from fetching twice.
 */
function load(ctx: AudioContext, track: Track): Promise<AudioBuffer | null> {
  const held = buffers.get(track);
  if (held) return Promise.resolve(held);
  let job = decoding.get(track);
  if (!job) {
    job = (async () => {
      try {
        const res = await fetch(TRACKS[track].file);
        if (!res.ok) return null;
        const raw = await ctx.decodeAudioData(await res.arrayBuffer());
        const looped = weld(ctx, raw);
        buffers.set(track, looped);
        return looped;
      } catch {
        // A bed that will not load simply never plays.
        return null;
      } finally {
        decoding.delete(track);
      }
    })();
    decoding.set(track, job);
  }
  return job;
}

/** Ramp a voice out and let go of it. */
function retire(ctx: AudioContext, v: Voice): void {
  const now = ctx.currentTime;
  try {
    const p = v.gain.gain;
    p.cancelScheduledValues(now);
    // Pinning the current value first matters: cancelling alone leaves the
    // param wherever the last ramp put it, and the new ramp would otherwise
    // start from the target rather than from what is being heard.
    p.setValueAtTime(p.value, now);
    p.linearRampToValueAtTime(0, now + FADE_S);
    // A little past the ramp, so the stop cannot clip the tail of the fade.
    v.source.stop(now + FADE_S + 0.05);
    v.source.onended = () => {
      try {
        v.source.disconnect();
        v.gain.disconnect();
      } catch {
        // Already torn down.
      }
    };
  } catch {
    // Nothing to do; the old voice ends when the page does.
  }
}

/** Bring a bed up, taking whatever was playing down across the same 800ms. */
function swap(ctx: AudioContext, out: GainNode, track: Track, buffer: AudioBuffer): void {
  const now = ctx.currentTime;
  const old = voice;
  voice = null;
  try {
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(TRACKS[track].gain, now + FADE_S);
    gain.connect(out);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(gain);
    source.start();
    voice = { track, source, gain };
  } catch {
    // Nothing to do; the page carries on silently.
  }
  // After the new voice is up, so the two overlap and the change of bed is a
  // crossfade rather than a gap.
  if (old) retire(ctx, old);
}

/**
 * Wake the shared context, and optionally warm one bed.
 *
 * Called with no argument this only resumes audio — it deliberately downloads
 * nothing, so a generic "the user clicked something" gesture does not pull
 * two minutes of music down behind their back. Pass the track the caller is
 * about to play to have it ready before it is asked for.
 */
export async function prepare(track?: Track): Promise<void> {
  const g = await open();
  if (!g || !track) return;
  await load(g.ctx, track);
}

/**
 * Start a bed, fading it in.
 *
 * Re-entrant: calling it with the bed that is already up is a no-op rather
 * than a restart, so a component that calls this from an effect on every
 * render does not stutter the music.
 */
export async function start(track: Track = preferred): Promise<void> {
  preferred = track;
  if (voice?.track === track && wanted === track) return;
  wanted = track;
  const g = await open();
  // Both awaits are long enough for the user to have changed their mind, and
  // a decode that resolves after a stop must not start anything.
  if (!g || wanted !== track) return;
  const buffer = await load(g.ctx, track);
  if (!buffer || wanted !== track) return;
  if (voice?.track === track) return;
  swap(g.ctx, g.out, track, buffer);
}

/** Fade the music out. The decoded beds are kept, so a restart is instant. */
export function stop(): void {
  wanted = null;
  const v = voice;
  voice = null;
  if (!v || !audio) return;
  retire(audio, v);
}

/**
 * Choose the bed.
 *
 * Changes it under the listener if music is on, and is only remembered if it
 * is off — so the replay can say "the driving one now" without that doubling
 * as permission to start playing.
 */
export function setTrack(track: Track): void {
  preferred = track;
  if (wanted !== null || voice) void start(track);
}

/**
 * Whether music is on.
 *
 * Reports intent rather than whether a source is currently running, so a
 * toggle bound to this does not flick back off for the second or two a bed
 * spends decoding.
 */
export function isPlaying(): boolean {
  return wanted !== null || voice !== null;
}

/**
 * Drop the music under a cue that is about to land.
 *
 * On the bus rather than on the voice gain, so a duck during a fade-in or a
 * bed change does not fight the ramp already scheduled there — two ramps on
 * one param means the last one written wins and the fade is lost.
 *
 * `depth` is a fraction of the normal level and `holdMs` is how long to stay
 * down before releasing. A duck already scheduled to release later is left
 * alone, so a burst of cues does not have each one cutting the previous one's
 * hold short and pumping the bed.
 */
export function duck(depth = 0.45, holdMs = 260): void {
  if (!audio || !bus || !voice) return;
  const now = audio.currentTime;
  const release = now + DUCK_IN_S + Math.max(0, holdMs) / 1000;
  if (release < duckRelease) return;
  duckRelease = release;
  const floor = LEVEL * Math.max(0, Math.min(depth, 1));
  try {
    const p = bus.gain;
    p.cancelScheduledValues(now);
    p.setValueAtTime(p.value, now);
    p.linearRampToValueAtTime(floor, now + DUCK_IN_S);
    p.setValueAtTime(floor, release);
    p.linearRampToValueAtTime(LEVEL, release + DUCK_OUT_S);
  } catch {
    // Nothing to do; the music just stays where it is.
  }
}
