import { Color, SRGBColorSpace, Vector3 } from 'three';
import { ECLIPSE_TIMING } from '../config/experienceConfig.js';

/**
 * EclipseState: the one clock and light model for the scene.
 *
 * Everything is a pure function of the normalized time `t` in [0, 1], so the
 * same `t` always gives the same picture. No value depends on frame history.
 *
 * WORLD FRAME  +Y is up. The visitor walks toward -Z. Earth hangs 18 deg to the
 *              right of -Z, so sunlight rakes across the view.
 *
 * GEOMETRY     Earth stays fixed in the lunar sky and the Sun drifts behind it.
 *              Angular sizes are true: Earth 1.98 deg, Sun 0.533 deg across.
 *              `sunFraction` is the exact visible area of the two discs.
 *
 * RADIOMETRY   All light and all sky output use scene-linear units BEFORE
 *              exposure. The output pass multiplies by `exposure` and then
 *              applies ACES. To show a sky feature at display level D,
 *              write D / exposure (see src/sky/skyContract.js).
 */

export const DURATION_SECONDS = ECLIPSE_TIMING.durationSeconds;
export const EARTH_RADIUS_DEG = 0.99;
export const SUN_RADIUS_DEG = 0.2665;
/** Right of -Z, toward +X. */
export const EARTH_AZIMUTH_DEG = 18.0;
export const EARTH_ALTITUDE_DEG = 10.5;
export const ADAPTATION_SECONDS = 14;

/** Second contact: the instant the solar disc is fully covered. */
export const CONTACT_T = 0.375;
/** Peak of the diamond ring, 1.65 s before second contact. */
export const DIAMOND_T = 0.365;
/**
 * Extra eclipse time that a point one sweep length up the relief keeps the Sun:
 * 5.9 s. src/world/lunarShading.js holds the sweep length in metres.
 */
export const UMBRA_SWEEP_SPAN_T = 0.036;

const DEG = Math.PI / 180;

// Path of the Sun relative to Earth's centre, in degrees. `along` runs down the
// eclipse axis and `IMPACT_DEG` is the constant offset beside it.
const AXIS_ANGLE = 62 * DEG; // The Sun arrives from the upper right.
const IMPACT_DEG = 0.1;
const PATH_START = 1.27; // Discs just apart at t = 0 (R + r = 1.2565 deg).
const PATH_V = 1.7233; // With PATH_A: ~10 % visible at t = 0.30, 0 % at t = 0.375.
const PATH_A = 0.66;
const PATH_JOIN_T = 0.42;
const PATH_END = -0.695; // Just inside the opposite limb: third contact is near.

const SUN_INTENSITY = 12;
// Copper light comes from the ring, low in the sky. The Moon has no air to scatter it, so the
// ambient part is only what lit ground sends back. src/world/lunarShading.js needs the same ratio.
const RING_INTENSITY = 0.0072; // 3.2 orders of magnitude below full sunlight.
const RING_AMBIENT = 0.00062;

const EXPOSURE_SUN = 2.2;
const EXPOSURE_DARK = 1123;

// How much of each light flat ground sends to the eye: the direct light grazes it,
// and the copper light falls on it from above.
const DIRECT_ON_GROUND = 0.18;
const AMBIENT_ON_GROUND = 0.75;
const groundLight = (direct, ambient) => direct * DIRECT_ON_GROUND + ambient * AMBIENT_ON_GROUND;

// Auto-exposure: a power law of the ground light through two anchors, full sunlight
// and mid-totality. The exponent stays below 1, so less light always looks darker,
// but the eye makes up most of the loss and the ground never goes black at contact.
const GROUND_SUN = groundLight(SUN_INTENSITY, 0);
const RING_MID_TOTALITY = 0.87;
const GROUND_DARK = groundLight(RING_INTENSITY * RING_MID_TOTALITY, RING_AMBIENT * RING_MID_TOTALITY);
const EXPOSURE_POWER = Math.log(EXPOSURE_DARK / EXPOSURE_SUN) / Math.log(GROUND_SUN / GROUND_DARK);

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const lerp = (a, b, k) => a + (b - a) * k;
const smoothstep = (a, b, v) => {
  const k = clamp01((v - a) / (b - a));
  return k * k * (3 - 2 * k);
};

/** Visible fraction of the solar disc for a centre separation in degrees. */
export function visibleSunFraction(sep, R = EARTH_RADIUS_DEG, r = SUN_RADIUS_DEG) {
  if (sep >= R + r) return 1;
  if (sep <= R - r) return 0;
  const a = Math.acos((sep * sep + r * r - R * R) / (2 * sep * r));
  const b = Math.acos((sep * sep + R * R - r * r) / (2 * sep * R));
  const k = Math.sqrt((-sep + r + R) * (sep + r - R) * (sep - r + R) * (sep + r + R));
  const covered = r * r * a + R * R * b - 0.5 * k;
  return clamp01(1 - covered / (Math.PI * r * r));
}

const quadPath = (t) => PATH_START - PATH_V * t + PATH_A * t * t;

function pathAlong(t) {
  if (t <= PATH_JOIN_T) return quadPath(t);
  // Cubic Hermite: keeps the drift speed at the join and comes to rest at t = 1.
  const span = 1 - PATH_JOIN_T;
  const u = (t - PATH_JOIN_T) / span;
  const p0 = quadPath(PATH_JOIN_T);
  const m0 = (-PATH_V + 2 * PATH_A * PATH_JOIN_T) * span;
  const u2 = u * u;
  const u3 = u2 * u;
  return (2 * u3 - 3 * u2 + 1) * p0 + (u3 - 2 * u2 + u) * m0 + (-2 * u3 + 3 * u2) * PATH_END;
}

/** Sun centre in degrees right and up from Earth's centre. */
function sunOffsetAt(t) {
  const along = pathAlong(t);
  const ca = Math.cos(AXIS_ANGLE);
  const sa = Math.sin(AXIS_ANGLE);
  return [along * ca - IMPACT_DEG * sa, along * sa + IMPACT_DEG * ca];
}

/** Visible fraction of the solar disc at any eclipse time. Equals `EclipseState.sunFraction`. */
export function solarFractionAt(t) {
  return visibleSunFraction(Math.hypot(...sunOffsetAt(Number.isFinite(t) ? clamp01(t) : 0)));
}

/** Warm black-body colour (1000 K to 6000 K) in linear light, peak at 1. */
export function warmKelvin(kelvin, target = new Color()) {
  const k = kelvin / 100;
  const g = clamp01((99.4708 * Math.log(k) - 161.1196) / 255);
  const b = k <= 19 ? 0 : clamp01((138.5177 * Math.log(k - 10) - 305.0448) / 255);
  return target.setRGB(1, g, b, SRGBColorSpace);
}

// --- Pace of the clock before the diamond ring. x and z are the visitor's place in metres.

/** The visitor is out of the cleft at this z or nearer to the basin. */
export const RIM_Z = -11;
/** From here to t = 1 the eclipse always runs at true speed. */
export const TRUE_PACE_T = 0.345;
const PACE_SECONDS = 1.8;

/** The clock rate that suits the visitor's place. It may step: EclipsePacer eases it. */
function wantedPace(t, { x, z }, speed, { reachedRim, replaying }) {
  if (t >= TRUE_PACE_T) return 1;
  // A replay is for watching from the place the visitor chose, so no place slows it.
  if (!replaying) {
    // In the cleft the Sun creeps on, but a long stay cannot use up the last light.
    if (!reachedRim) return lerp(0.38, 0.15, smoothstep(0.2, 0.26, t));
    // The side path: time to look into the gorge and walk back.
    if (x > 14) return t < 0.335 ? lerp(0.62, 0.5, smoothstep(26, 30, x) * smoothstep(0.24, 0.27, t)) : 1;
  }
  // A visitor who stands and watches in the open waits a little less.
  return z < -15 && speed < 0.25 && t >= 0.08 && t < 0.32 ? 1.18 : 1;
}

/** Eases the clock rate toward the visitor's place. The rate is never zero and never jumps. */
export class EclipsePacer {
  rate = 1;
  reachedRim = false;
  replaying = false;
  #fresh = true;
  #fixed;

  /** `fixed` holds true speed everywhere, for timing tests. */
  constructor({ fixed = false } = {}) {
    this.#fixed = fixed;
  }

  /** Call once a step, before EclipseState.update(). */
  update(dt, t, position, speed) {
    this.reachedRim ||= position.z <= RIM_Z;
    const wanted = this.#fixed ? 1 : wantedPace(t, position, speed, this);
    // A new visit starts at its own pace. After that, only the easing moves the rate.
    this.rate = this.#fresh ? wanted : wanted + (this.rate - wanted) * Math.exp(-dt / PACE_SECONDS);
    this.#fresh = false;
    return this.rate;
  }

  /** A new visit, from the cleft. */
  restart() {
    this.rate = 1;
    this.reachedRim = false;
    this.replaying = false;
    this.#fresh = true;
  }

  /** The eclipse again, for a visitor who stays in place. It lasts until restart(). */
  replay() {
    this.rate = 1;
    this.replaying = true;
    this.#fresh = false;
  }
}

// --- Time Pace: the visitor's own choice of speed, on top of the pacer.

const TIME_PACE_SECONDS = 0.35;

/** One step of the pace in use toward the pace that the visitor chose. It ends exactly on the choice. */
export function easeTimePace(now, chosen, dt) {
  const next = chosen + (now - chosen) * Math.exp(-dt / TIME_PACE_SECONDS);
  return Math.abs(next - chosen) < 0.01 ? chosen : next;
}

export class EclipseState {
  #t = 0;
  #paused = false;
  #v = {};
  #sunDir = new Vector3();
  #lightDir = new Vector3();
  #earthDir = new Vector3(
    Math.sin(EARTH_AZIMUTH_DEG * DEG) * Math.cos(EARTH_ALTITUDE_DEG * DEG),
    Math.sin(EARTH_ALTITUDE_DEG * DEG),
    -Math.cos(EARTH_AZIMUTH_DEG * DEG) * Math.cos(EARTH_ALTITUDE_DEG * DEG),
  ).normalize();
  // Viewer's right and up in the plane of the sky at Earth.
  #skyRight = new Vector3();
  #skyUp = new Vector3();
  #umbraSweepNormal = new Vector3();
  #sunColor = new Color(1, 0.985, 0.955); // 5800 K under a daylight white balance.
  #limbColor = new Color(1, 0.952, 0.872); // The edge of the Sun is cooler, so the last crescent is warmer.
  #solarColor = new Color();
  #ringColor = new Color();
  #directColor = new Color();
  #ambientColor = new Color();
  #fillColor = new Color();

  constructor({ t = 0, duration = DURATION_SECONDS, paused = false } = {}) {
    this.duration = duration;
    this.#paused = paused;
    this.#skyRight.crossVectors(this.#earthDir, new Vector3(0, 1, 0)).normalize();
    this.#skyUp.crossVectors(this.#skyRight, this.#earthDir).normalize();
    this.#umbraSweepNormal
      .addScaledVector(this.#skyRight, Math.cos(AXIS_ANGLE))
      .addScaledVector(this.#skyUp, Math.sin(AXIS_ANGLE))
      .normalize();
    this.setTime(t);
  }

  /** Advance by real seconds times `rate` (EclipsePacer times the Time Pace). The clock holds at t = 1 in quiet totality. */
  update(dt, rate = 1) {
    if (!this.#paused && this.#t < 1) this.setTime(this.#t + (dt * rate) / this.duration);
  }

  setTime(t) {
    this.#t = Number.isFinite(t) ? clamp01(t) : 0;
    this.#solve();
  }

  setPaused(paused) {
    this.#paused = Boolean(paused);
  }

  #solve() {
    const t = this.#t;
    const v = this.#v;

    // --- Geometry
    const [offRight, offUp] = sunOffsetAt(t);
    const sep = Math.hypot(offRight, offUp);
    v.separation = sep;
    v.fraction = visibleSunFraction(sep);
    this.#sunDir
      .copy(this.#earthDir)
      .addScaledVector(this.#skyRight, Math.tan(offRight * DEG))
      .addScaledVector(this.#skyUp, Math.tan(offUp * DEG))
      .normalize();

    // --- Limb light
    const d = t - DIAMOND_T;
    v.diamond = Math.exp(-((d / (d < 0 ? 0.024 : 0.0065)) ** 2));
    const asymmetry = clamp01(sep / (EARTH_RADIUS_DEG - SUN_RADIUS_DEG));
    v.asymmetry = asymmetry;
    // Earth is far wider than the Sun, so mid-totality hides the inner corona.
    v.corona = smoothstep(0.335, 0.405, t) * lerp(0.42, 1, asymmetry * asymmetry);
    const dawn = smoothstep(0.9, 1, t);
    // The ring already lends copper twilight while the last sliver of Sun fades.
    const ignite = smoothstep(0.28, 0.4, t);
    v.ring = ignite * (lerp(0.8, 1, asymmetry) + 0.35 * dawn);
    v.ringAngle = Math.atan2(offUp, offRight);

    // --- Light on the ground
    const solar = SUN_INTENSITY * v.fraction ** 1.15; // Limb darkening dims the crescent.
    const ring = RING_INTENSITY * v.ring;
    const solarShare = solar / (solar + ring + 1e-9);
    v.direct = solar + ring;
    const kelvin = lerp(2110, 2500, asymmetry * 0.6 + dawn * 0.4);
    warmKelvin(kelvin, this.#ringColor);
    this.#ringColor.b = Math.max(this.#ringColor.b, 0.12); // Burnished copper, not brick red.
    this.#solarColor.lerpColors(this.#sunColor, this.#limbColor, 1 - smoothstep(0.02, 0.4, v.fraction));
    this.#directColor.lerpColors(this.#ringColor, this.#solarColor, solarShare);
    this.#lightDir.lerpVectors(this.#earthDir, this.#sunDir, solarShare).normalize();
    v.softness = 0.04 + 0.12 * smoothstep(0.14, 0.31, t) + 0.52 * smoothstep(0.31, 0.42, t);
    v.shadow = lerp(1, 0.62, smoothstep(0.345, 0.425, t));
    v.ambient = RING_AMBIENT * v.ring;
    this.#ambientColor.copy(this.#ringColor);
    this.#ambientColor.g *= 0.94;
    v.adaptation = smoothstep(0, ADAPTATION_SECONDS / DURATION_SECONDS, t - CONTACT_T);
    // Light that sunlit ground bounces into shadow, plus a trace of starlight. It turns to indigo as the eye adapts.
    const bounce = 0.0035 * solar;
    this.#fillColor.setRGB(
      bounce + lerp(0.000017, 0.000016, v.adaptation),
      bounce + lerp(0.000023, 0.000024, v.adaptation),
      bounce * 1.05 + lerp(0.000034, 0.000044, v.adaptation),
    );

    // --- Eye and camera
    // Exposure follows the light on the ground. `adaptation` drives only the sky.
    const eye = EXPOSURE_SUN * (GROUND_SUN / groundLight(v.direct, v.ambient)) ** EXPOSURE_POWER;
    const settle = 1 + 0.22 * smoothstep(0.44, 0.78, t);
    // The umbra arrives faster than the eye can follow, so the land holds its breath just after contact.
    const hush = 1 - 0.07 * Math.exp(-(((t - 0.383) / (t < 0.383 ? 0.012 : 0.022)) ** 2));
    // At the dawn hint the eye lags the returning light, so the ground visibly lifts.
    v.exposure = eye * settle * hush * (1 - 0.1 * v.diamond) * (1 + 0.15 * dawn);
  }

  // Clock
  get t() { return this.#t; }
  get paused() { return this.#paused; }
  get phaseName() {
    if (this.#t < 0.3) return 'grazing-sunlight';
    if (this.#t < 0.42) return 'diamond-ring';
    if (this.#t < 0.78) return 'copper-totality';
    return this.#t < 0.9 ? 'deep-totality' : 'dawn-hint';
  }

  // Directions (unit vectors from the visitor outward). Do not modify them.
  get sunDir() { return this.#sunDir; }
  get earthDir() { return this.#earthDir; }
  get skyRight() { return this.#skyRight; }
  get skyUp() { return this.#skyUp; }
  get directLightDir() { return this.#lightDir; }
  /**
   * Normal of Earth's advancing limb, square to `earthDir`. It points back up the
   * Sun's path. Its horizontal part is large over kilometres of ground, so a dot
   * product with a far world position is not a height.
   */
  get umbraSweepNormal() { return this.#umbraSweepNormal; }
  get umbraSweepSpanT() { return UMBRA_SWEEP_SPAN_T; }

  // Eclipse
  /** Angle between the centres of the Sun and Earth, in degrees. */
  get sunAngularOffsetDeg() { return this.#v.separation; }
  /** Visible area of the solar disc, 0 to 1. */
  get sunFraction() { return this.#v.fraction; }
  get diamondRingIntensity() { return this.#v.diamond; }
  get coronaIntensity() { return this.#v.corona; }
  /** 0 to about 1.35 (the last part is the third-contact hint). */
  get copperRingIntensity() { return this.#v.ring; }
  /** Brightest point of the ring. Radians, 0 = skyRight, +PI/2 = skyUp. */
  get copperRingPeakAngle() { return this.#v.ringAngle; }
  /** 1 = ring strongly brighter near the Sun, 0 = even all the way round. */
  get copperRingAsymmetry() { return this.#v.asymmetry; }

  // Ground light
  get directLightIntensity() { return this.#v.direct; }
  get directLightColor() { return this.#directColor; }
  get shadowSoftness() { return this.#v.softness; }
  get shadowStrength() { return this.#v.shadow; }
  get copperAmbientIntensity() { return this.#v.ambient; }
  get copperAmbientColor() { return this.#ambientColor; }
  /** Already scaled to scene units. Use it with a light of intensity 1. */
  get earthshineFillColor() { return this.#fillColor; }

  // Eye
  get exposure() { return this.#v.exposure; }
  get darkAdaptation() { return this.#v.adaptation; }

  snapshot() {
    const hex = (c) => [c.r, c.g, c.b].map((n) => +n.toPrecision(4));
    return {
      t: this.t,
      seconds: this.t * this.duration,
      paused: this.paused,
      phaseName: this.phaseName,
      sunFraction: this.sunFraction,
      sunAngularOffsetDeg: this.sunAngularOffsetDeg,
      diamondRingIntensity: this.diamondRingIntensity,
      coronaIntensity: this.coronaIntensity,
      copperRingIntensity: this.copperRingIntensity,
      copperRingPeakAngle: this.copperRingPeakAngle,
      copperRingAsymmetry: this.copperRingAsymmetry,
      directLightIntensity: this.directLightIntensity,
      directLightColor: hex(this.directLightColor),
      shadowSoftness: this.shadowSoftness,
      shadowStrength: this.shadowStrength,
      copperAmbientIntensity: this.copperAmbientIntensity,
      copperAmbientColor: hex(this.copperAmbientColor),
      earthshineFillColor: hex(this.earthshineFillColor),
      exposure: this.exposure,
      darkAdaptation: this.darkAdaptation,
      sunDir: this.sunDir.toArray(),
      earthDir: this.earthDir.toArray(),
      earthAzimuthDeg: EARTH_AZIMUTH_DEG,
      umbraSweepNormal: this.umbraSweepNormal.toArray(),
      umbraSweepSpanT: this.umbraSweepSpanT,
    };
  }
}
