/**
 * The Moon has no air, so nothing outside the suit makes a sound here. There is
 * no wind, drone, music or reverb. The only sound is what boot, bone and suit
 * carry up when a boot lands: a dull thud, the dry shear and packing of dust, the ring
 * of the stiff suit leg on rock, the fabric that flexes at knee and hip, a deeper push when
 * the suit takes a hop or a steep step, and one soft shift of suit, dust and breath when the
 * visitor first gets up. All of it is inside 40 to
 * 350 Hz. Every sound ends in a gate at exactly
 * zero, so a visitor who stands still hears digital silence.
 */

// Eight landings: thud pitch (Hz), heel-to-toe gap (s), shear centre (Hz) and Q, grain count.
const VARIANTS = [
  { thud: 62, roll: 0.088, shear: 190, q: 0.8, grains: 74 },
  { thud: 71, roll: 0.076, shear: 235, q: 0.9, grains: 92 },
  { thud: 56, roll: 0.102, shear: 165, q: 0.7, grains: 62 },
  { thud: 76, roll: 0.071, shear: 260, q: 1.0, grains: 104 },
  { thud: 67, roll: 0.083, shear: 215, q: 0.8, grains: 82 },
  { thud: 59, roll: 0.095, shear: 245, q: 1.1, grains: 68 },
  { thud: 73, roll: 0.092, shear: 180, q: 0.9, grains: 98 },
  { thud: 64, roll: 0.079, shear: 225, q: 0.7, grains: 78 },
];

export const FOOTSTEP_VARIANTS = VARIANTS.length;

// Dust gives way: a slow, soft thud under a long shear, then a lower crunch as it packs, and a softer
// thud as the sole rolls onto the toe. Rock does not: a higher, shorter heel tap that rings the
// stiff leg of the suit, with only a trace of grit between boot and stone.
const SURFACES = {
  regolith: { shear: 0.5, shearPitch: 1, pack: 0.42, thud: 0.4, thudPitch: 1, attack: 0.012, decay: 0.17, toe: 0.15, leg: 0 },
  rock: { shear: 0.16, shearPitch: 1.25, pack: 0, thud: 0.36, thudPitch: 1.45, attack: 0.005, decay: 0.09, toe: 0, leg: 1 },
};

// The leg is one structure, so it rings at the same pitches (Hz) whatever step strikes it.
const LEG_MODES = [
  { pitch: 138, level: 0.13, decay: 0.085 },
  { pitch: 217, level: 0.12, decay: 0.055 },
  { pitch: 274, level: 0.09, decay: 0.075 }, // Stone is hard enough to wake this one.
];

// Slow rubs of the same grains. Played this slowly, the noise in them ends below 180 Hz.
const PACK = { rate: 0.7, center: 125, Q: 0.9, attack: 0.03, seconds: 0.2 };
const FLEX = { rate: 0.42, center: 105, Q: 0.8, attack: 0.08, seconds: 0.23, level: 0.2 };
const FLEX_DELAY = 0.05; // The knee bends just after the boot lands.

// The end of a hop loads the whole suit: a push, and the pressure bladder's answer above it and an octave below that.
// Each boot sends its own, so the two boots of one landing sound together. A steep step sends a part of it.
const LANDING = [
  { pitch: 70, level: 0.24, attack: 0.018, decay: 0.2 },
  { pitch: 120, level: 0.09, attack: 0.012, decay: 0.12 },
  { pitch: 60, level: 0.15, attack: 0.05, decay: 0.21, stiff: true }, // Slow enough to stay above 40 Hz.
];
const STEEP_SHARE = 0.55;
const LANDING_INTENSITY = 0.85; // Above this, a step is a hop landing. No walking step reaches it.

// Getting up, in two stages: the hip leaves the dust while the suit unfolds, then the legs take the weight.
// `at` is in seconds. The last rub is also the last to end.
const WAKE_RUBS = [
  { at: 0, variant: 2, rate: 0.62, center: 170, Q: 0.7, level: 0.35, attack: 0.09, seconds: 0.44 },
  { at: 0.06, variant: 6, rate: 0.45, center: 110, Q: 0.8, level: 0.3, attack: 0.16, seconds: 0.38 },
  { at: 0.3, variant: 4, rate: 0.62, center: 170, Q: 0.7, level: 0.5, attack: 0.09, seconds: 0.44 },
  { at: 0.36, variant: 0, rate: 0.45, center: 110, Q: 0.8, level: 0.26, attack: 0.12, seconds: 0.36 },
];
const WAKE_PUSHES = [
  { at: 0.02, pitch: 60, level: 0.154, attack: 0.07, decay: 0.26 },
  { at: 0.32, pitch: 60, level: 0.22, attack: 0.07, decay: 0.26 },
  { at: 0.34, pitch: 84, level: 0.07, attack: 0.17, decay: 0.23 }, // One breath presses on the helmet seal.
];
const WAKE_SECONDS = 0.8;

const LOW_CUT = 40; // Hz
const HIGH_CUT = 280; // The slope starts here, so little is left at 350 Hz.
const SLOPE = [-5.3, 2.3]; // Q in dB. Two stages make one 24 dB per octave slope.
const SHEAR_SECONDS = 0.28;
const STEP_SECONDS = 0.34;
const BUFFER_SECONDS = 0.4; // Silence after the shear keeps its end past the gate at any drift.
const EAR_DELAY = 0.0035; // Seconds at full pan. A step reaches the far ear up to 0.56 ms late.
const MASTER_LEVEL = 0.8;
const FADE = 0.012; // Time constant of the mute fade, seconds.
const SLEEP_MS = 120; // Ten time constants: the fade is over before the context stops.

function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let r = Math.imul(s ^ (s >>> 15), 1 | s);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/** Packed dust: many tiny grain slips, dense at the heel and again at the toe. */
function shearBuffer(ctx, index) {
  const { roll, grains } = VARIANTS[index];
  const rate = ctx.sampleRate;
  const buffer = ctx.createBuffer(1, Math.ceil(BUFFER_SECONDS * rate), rate);
  const data = buffer.getChannelData(0);
  const random = seeded(7919 * (index + 1));
  for (let i = 0; i < grains; i++) {
    const toe = random() < 0.42;
    const at = (toe ? roll : 0.004) - Math.log(1 - random() * 0.97) * 0.024;
    const start = Math.floor(at * rate);
    const decay = (0.0015 + random() * 0.0045) * rate;
    const level = (0.15 + random() ** 3) * (toe ? 0.62 : 1);
    const end = Math.min(data.length, start + Math.ceil(decay * 6));
    for (let n = start; n < end; n++) data[n] += (random() * 2 - 1) * level * Math.exp(-(n - start) / decay);
  }
  // Muffle the noise before the level is set, or the filters would leave it nearly silent.
  const k = 1 - Math.exp((-2 * Math.PI * HIGH_CUT) / rate);
  let a = 0;
  let b = 0;
  let peak = 1e-6;
  const fadeIn = 0.003 * rate;
  const fadeOut = 0.04 * rate;
  const last = Math.floor(SHEAR_SECONDS * rate);
  for (let n = 0; n < data.length; n++) {
    a += (data[n] - a) * k;
    b += (a - b) * k;
    data[n] = b * Math.max(0, Math.min(1, n / fadeIn, (last - n) / fadeOut));
    peak = Math.max(peak, Math.abs(data[n]));
  }
  for (let n = 0; n < data.length; n++) data[n] /= peak;
  return buffer;
}

function filter(ctx, type, frequency, Q) {
  const node = ctx.createBiquadFilter();
  node.type = type;
  node.frequency.value = frequency;
  node.Q.value = Q;
  return node;
}

/** One struck tone that starts and ends at zero. Dust and suit give way, so it falls. A stiff part holds its pitch. */
function strike(ctx, destination, { when, pitch, level, attack, decay, stiff = false }) {
  const tone = ctx.createOscillator();
  tone.frequency.setValueAtTime(stiff ? pitch : pitch * 1.18, when);
  if (!stiff) tone.frequency.exponentialRampToValueAtTime(pitch * 0.9, when + attack + decay * 0.7);
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, when);
  gain.gain.linearRampToValueAtTime(level, when + attack);
  gain.gain.exponentialRampToValueAtTime(level * 0.004, when + attack + decay);
  gain.gain.linearRampToValueAtTime(0, when + attack + decay + 0.02);
  tone.connect(gain).connect(destination);
  tone.start(when);
  tone.stop(when + attack + decay + 0.03);
}

/** One slow rub of dust or fabric that starts and ends at zero. Returns its source. */
function rub(ctx, destination, { buffer, when, rate, center, Q, level, attack, seconds }) {
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.playbackRate.value = rate;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, when);
  gain.gain.linearRampToValueAtTime(level, when + attack);
  gain.gain.linearRampToValueAtTime(0, when + seconds);
  source.connect(filter(ctx, 'bandpass', center, Q)).connect(gain).connect(destination);
  source.start(when);
  return source;
}

/** Bone and suit conduct to both ears: a little softer and later to the ear away from the foot. */
function toEars(ctx, input, pan) {
  if (!ctx.createChannelMerger) return input;
  const ears = ctx.createChannelMerger(2);
  for (const ear of [0, 1]) {
    const side = ear === 0 ? -pan : pan; // Above 0 for the ear on the side of the foot.
    const gain = ctx.createGain();
    gain.gain.value = Math.sin(((1 + side) * Math.PI) / 4);
    let from = input;
    if (side < 0) {
      const late = ctx.createDelay(0.01);
      late.delayTime.value = -side * EAR_DELAY;
      from = input.connect(late);
    }
    from.connect(gain).connect(ears, 0, ear);
  }
  return ears;
}

/**
 * The suit: everything passes one steep 40 to 350 Hz band, and a gate that ends at exactly zero.
 * Returns the way in, and the gate, which the caller disconnects when its last source ends. The gate
 * comes after the ears, so the late ear is silent at the same moment.
 */
function suitBand(ctx, destination, when, seconds, pan = 0) {
  const input = filter(ctx, 'highpass', LOW_CUT, SLOPE[0]);
  const gate = ctx.createGain();
  gate.gain.setValueAtTime(1, when + seconds - 0.03);
  gate.gain.linearRampToValueAtTime(0, when + seconds);
  const band = input
    .connect(filter(ctx, 'highpass', LOW_CUT, SLOPE[1]))
    .connect(filter(ctx, 'lowpass', HIGH_CUT, SLOPE[0]))
    .connect(filter(ctx, 'lowpass', HIGH_CUT, SLOPE[1]));
  toEars(ctx, band, pan).connect(gate).connect(destination);
  return { input, gate };
}

/**
 * Schedule one landing on any audio context. Exported so an OfflineAudioContext can render it.
 * `pan` is -1 to 1, left to right. `load` is 0 to 1: how much a steep step presses on the suit.
 */
export function scheduleFootstep(ctx, destination, buffer, index, {
  when, intensity = 0.7, surface = 'regolith', pan = 0, random = Math.random, hop = intensity > LANDING_INTENSITY, load = 0,
}) {
  const v = VARIANTS[index];
  const s = SURFACES[surface] ?? SURFACES.regolith;
  const level = Math.min(1, Math.max(0, intensity));
  if (level === 0) return;
  const drift = 0.92 + random() * 0.16;

  const { input: suit, gate } = suitBand(ctx, destination, when, STEP_SECONDS, pan);

  const shear = ctx.createBufferSource();
  shear.buffer = buffer;
  shear.playbackRate.value = drift;
  const shearGain = ctx.createGain();
  shearGain.gain.value = s.shear * level;
  shear
    .connect(filter(ctx, 'bandpass', v.shear * s.shearPitch * (0.9 + 0.2 * level), v.q))
    .connect(shearGain)
    .connect(suit);
  shear.start(when + random() * 0.008);
  if (s.pack) rub(ctx, suit, { ...PACK, buffer, when: when + v.roll * 0.6, rate: PACK.rate * drift, level: s.pack * level });
  const flex = rub(ctx, suit, { ...FLEX, buffer, when: when + FLEX_DELAY, rate: FLEX.rate * drift, level: FLEX.level * level });
  // The slowest source ends last, after the gate. No node stays connected between steps.
  flex.onended = () => gate.disconnect();

  const pitch = v.thud * s.thudPitch * (0.95 + random() * 0.1);
  strike(ctx, suit, { when, pitch, level: s.thud * level, attack: s.attack, decay: s.decay });
  if (s.toe) strike(ctx, suit, { when: when + v.roll, pitch: pitch * 1.12, level: s.toe * level, attack: 0.016, decay: 0.12 });
  if (s.leg) {
    for (const mode of LEG_MODES) {
      strike(ctx, suit, { when, pitch: mode.pitch * drift, level: mode.level * s.leg * level, attack: 0.005, decay: mode.decay, stiff: true });
    }
  }
  const press = hop ? 1 : STEEP_SHARE * Math.min(1, Math.max(0, load));
  if (press > 0) {
    const late = random() * 0.012; // Two boots never land as one.
    for (const push of LANDING) {
      strike(ctx, suit, { ...push, when: when + late, pitch: push.pitch * drift, level: push.level * press * level });
    }
  }
}

/** Schedule the one shift of suit, dust and breath as the visitor gets up. Exported so an OfflineAudioContext can render it. */
export function scheduleWakeShift(ctx, destination, buffers, { when, intensity = 0.45 }) {
  const level = Math.min(1, Math.max(0, intensity));
  if (level === 0) return;
  const { input: suit, gate } = suitBand(ctx, destination, when, WAKE_SECONDS);
  let last = null;
  for (const { at, variant, ...how } of WAKE_RUBS) {
    last = rub(ctx, suit, { ...how, buffer: buffers[variant], when: when + at, level: how.level * level });
  }
  for (const { at, ...how } of WAKE_PUSHES) strike(ctx, suit, { ...how, when: when + at, level: how.level * level });
  last.onended = () => gate.disconnect(); // It ends 1.2 s after the start, so past the gate.
}

export const createFootstepBuffers = (ctx) => VARIANTS.map((_, i) => shearBuffer(ctx, i));

export class VacuumAudio {
  #ctx = null;
  #master = null;
  #steps = null; // Landings in the air now. Dropped whole when the context sleeps.
  #buffers = [];
  #bag = [];
  #last = -1;
  #active = false;
  #hidden = document.hidden;
  #sleep = 0;

  constructor({ muted = false } = {}) {
    this.muted = muted;
    this.stepsPlayed = 0;
    document.addEventListener('visibilitychange', () => {
      this.#hidden = document.hidden;
      this.#apply();
    });
  }

  /** Call from a user gesture. When muted, no audio context is ever made. */
  unlock() {
    if (this.muted || this.#ctx) return;
    const Context = window.AudioContext ?? window.webkitAudioContext;
    if (!Context) return;
    let ctx = null;
    try {
      ctx = new Context({ latencyHint: 'interactive' });
      this.#buffers = createFootstepBuffers(ctx);
      this.#master = ctx.createGain();
      this.#master.gain.value = 0;
      this.#master.connect(ctx.destination);
      this.#ctx = ctx;
    } catch (error) {
      // No audio device, or the browser blocks audio. The walk goes on in silence.
      console.warn('[last-sunset] Sound is off.', error);
      ctx?.close().catch(() => {});
      return;
    }
    this.#dropSteps();
    this.#apply();
  }

  /** True during play, false on the menus. */
  setActive(active) {
    this.#active = active;
    this.#apply();
  }

  setMuted(muted) {
    this.muted = muted;
    if (!muted && this.#active) this.unlock();
    this.#apply();
  }

  /**
   * @param {number} intensity 0 to 1
   * @param {'regolith'|'rock'} [surfaceType]
   * @param {'left'|'right'} [foot]
   * @param {boolean} [hop] One boot of a two-boot landing. Left out, the intensity tells.
   * @param {number} [load] 0 to 1. How much a steep step presses on the suit.
   */
  playFootstep(intensity, surfaceType = 'regolith', foot = 'left', hop = intensity > LANDING_INTENSITY, load = 0) {
    if (!this.#audible() || !this.#ctx) return;
    if (this.#ctx.state !== 'running') {
      this.#wake(); // A phone call or a device change can stop the context during play.
      return;
    }
    const index = this.#nextVariant();
    scheduleFootstep(this.#ctx, this.#steps, this.#buffers[index], index, {
      when: this.#ctx.currentTime + 0.004,
      intensity: intensity * (0.88 + Math.random() * 0.24),
      surface: surfaceType,
      hop,
      load,
      pan: (foot === 'left' ? -1 : 1) * (0.1 + Math.random() * 0.06),
    });
    this.stepsPlayed += 1;
  }

  /** Once, when the visitor gets up off the dust. */
  playWakeShift(intensity = 0.45) {
    if (!this.#audible() || this.#ctx?.state !== 'running') return;
    scheduleWakeShift(this.#ctx, this.#steps, this.#buffers, { when: this.#ctx.currentTime + 0.004, intensity });
  }

  get state() {
    return { muted: this.muted, context: this.#ctx?.state ?? 'none', stepsPlayed: this.stepsPlayed };
  }

  #audible() {
    return !this.muted && this.#active && !this.#hidden;
  }

  #apply() {
    if (!this.#ctx) return;
    const audible = this.#audible();
    clearTimeout(this.#sleep);
    this.#master.gain.setTargetAtTime(audible ? MASTER_LEVEL : 0, this.#ctx.currentTime, FADE);
    if (audible) {
      this.#wake();
      return;
    }
    // Fade first, then stop. A context that stops in mid-step clicks.
    this.#sleep = setTimeout(() => {
      this.#dropSteps(); // Or the rest of a cut step would sound on resume.
      this.#ctx.suspend().catch(() => {});
    }, SLEEP_MS);
  }

  #wake() {
    this.#ctx.resume().catch(() => {});
  }

  #dropSteps() {
    this.#steps?.disconnect();
    this.#steps = this.#ctx.createGain();
    this.#steps.connect(this.#master);
  }

  /** Shuffle bag: every variant plays before any repeats, and never one twice in a row. */
  #nextVariant() {
    if (this.#bag.length === 0) {
      this.#bag = VARIANTS.map((_, i) => i);
      for (let i = this.#bag.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [this.#bag[i], this.#bag[j]] = [this.#bag[j], this.#bag[i]];
      }
      if (this.#bag.at(-1) === this.#last) this.#bag.unshift(this.#bag.pop());
    }
    this.#last = this.#bag.pop();
    return this.#last;
  }
}
