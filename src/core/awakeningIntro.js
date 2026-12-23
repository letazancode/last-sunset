import { HalfFloatType, MathUtils, Vector2, WebGLRenderTarget } from 'three';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { EYE_HEIGHT } from '../controls/firstPersonController.js';

/**
 * The Awakening: the visitor wakes on the floor of the cleft, blinks twice, sits up,
 * stands, looks left and right, and has control.
 *
 * `sampleAwakening` is a pure function of time. `createAwakeningPass` draws the eyelids, the
 * focus of the eye and the edge of the visor. `Awakening` runs both over the controller's own pose, and
 * hands over early when the visitor moves or looks.
 */

export const AWAKENING_DURATION = 4.8; // Seconds.
export const RISE_TIME = 2.6; // The weight comes off the dust.
const HANDOVER_SECONDS = 0.35;

const DEG = Math.PI / 180;
// The head rests toward the sunlit wall. Straight up the gap is black sky, where nobody can see an eyelid move.
const LYING = { eyeHeight: 0.34, yaw: 12 * DEG, roll: 14 * DEG, pitch: 24 * DEG };
const SITTING = { eyeHeight: 0.85, roll: 5 * DEG, pitch: 14 * DEG };
const GLANCE = { left: 18 * DEG, right: -14 * DEG };
// Reduced motion: from a kneel, with one slow opening of the eyes, no blink and no glance.
const KNEELING = { eyeHeight: 1.36, roll: 3 * DEG, pitch: 3 * DEG };

const { lerp } = MathUtils;
/** 0 to 1 between two times, at rest at both ends. Sums of these have no jump in speed. */
const ease = (time, from, to) => MathUtils.smootherstep(time, from, to);
/** 0 to 1 and back to 0, at rest at both ends: a small motion that leaves the end pose alone. */
const swell = (time, from, to) => {
  const u = MathUtils.clamp((time - from) / (to - from), 0, 1);
  return 64 * (u * (1 - u)) ** 3;
};

function phaseAt(time) {
  if (time < 1.55) return 'blink_half';
  if (time < 2.05) return 'blink_close';
  // The two last beats overlap: the body starts to stand before the eyes are fully open.
  return time < 2.85 ? 'wakeup_sky' : 'standup_orient';
}

/**
 * `adapt` is how far the pupils still are from daylight, and `visor` is the light on the edge of the
 * helmet glass. Both run from 1 to exactly 0, and the visor is dark before the visitor starts to stand.
 * @param {number} timeSec
 * @param {{ yaw: number, pitch: number, reducedMotion?: boolean }} standing The view to end on, in radians.
 */
export function sampleAwakening(timeSec, { yaw = 0, pitch = 0, reducedMotion = false } = {}) {
  if (timeSec >= AWAKENING_DURATION) {
    return { eyeHeight: EYE_HEIGHT, yaw, pitch, roll: 0, open: 1, blur: 0, adapt: 0, visor: 0, phase: 'done', done: true };
  }
  const t = Math.max(0, timeSec);
  const phase = phaseAt(t);
  if (reducedMotion) {
    const up = ease(t, 1.2, 4.7);
    return {
      eyeHeight: lerp(KNEELING.eyeHeight, EYE_HEIGHT, up),
      yaw,
      pitch: pitch + KNEELING.pitch * (1 - up),
      roll: KNEELING.roll * (1 - up),
      open: ease(t, 0.1, 2.4),
      blur: 1 - ease(t, 0.3, 2.8),
      adapt: 1 - ease(t, 0.3, 2.4),
      visor: 0, // This visitor never lies down.
      phase,
      done: false,
    };
  }

  const sit = ease(t, 2.05, 3.65);
  const stand = ease(t, 2.85, 4.5);
  const lift = ease(t, 2.05, 3.45); // The head leads the body.
  const level = ease(t, 2.85, 4.55);
  const breath = swell(t, 0.25, 2.05); // One breath, flat on the back.
  const settle = swell(t, 4.25, 4.79); // The knees take the weight.
  return {
    eyeHeight: LYING.eyeHeight + (SITTING.eyeHeight - LYING.eyeHeight) * sit + (EYE_HEIGHT - SITTING.eyeHeight) * stand
      + 0.006 * breath - 0.006 * settle,
    // "Where am I?" The head turns, rests a moment on each side, and comes back.
    yaw: yaw + LYING.yaw + (GLANCE.left - LYING.yaw) * ease(t, 2.6, 3.25)
      + (GLANCE.right - GLANCE.left) * ease(t, 3.32, 4.06) - GLANCE.right * ease(t, 4.12, 4.78),
    // A body that stands up leans forward first, and its weight goes over one leg and then the other.
    pitch: LYING.pitch + (SITTING.pitch - LYING.pitch) * lift + (pitch - SITTING.pitch) * level
      + (0.3 * breath - 3 * swell(t, 2.9, 4.2) - 0.35 * settle) * DEG,
    roll: LYING.roll + (SITTING.roll - LYING.roll) * lift - SITTING.roll * level - 1.2 * swell(t, 3.3, 4.6) * DEG,
    open: 0.56 * ease(t, 0.15, 1.4) - 0.51 * ease(t, 1.55, 2.02) + 0.95 * ease(t, 2.05, 2.97),
    blur: 1 - 0.48 * ease(t, 0.2, 1.5) + 0.26 * ease(t, 1.55, 2.05) - 0.78 * ease(t, 2.1, 3.15),
    adapt: 1 - ease(t, 0.4, 2.05),
    visor: 1 - ease(t, 2.3, 2.84),
    phase,
    done: false,
  };
}

// --- Eyes

const TAPS = 19;
const FULL_BLUR = 0.0305; // Radius of the aperture at blur 1, as a part of the picture's mean side.
// A flat disc has a hard edge, and thin bright ridges come through it as wisps. These taps fade to the rim like a
// Gaussian, so a ridge melts into the wall. A second, small draw fills the gaps between the taps of the first.
const FALLOFF = 1.6;
const WIDE = 1;
const FILL = 0.4;
const FRINGE = 0.3; // Red spreads outward and blue inward, by about 2 pixels at the sides of a 1440p view at full blur.
const BREATH = 0.012; // A lens that is out of focus sees a slightly narrower view.
const WARM = [1.12, 1.02, 0.86]; // Wide pupils, before the eyes adapt. Close to the same brightness.
const VISOR = [0.06, 0.052, 0.04]; // Display light at the brightest part of the visor's edge.

const taps = Array.from({ length: TAPS }, (_, i) => {
  const r = Math.sqrt((i + 0.5) / TAPS);
  const a = i * Math.PI * (3 - Math.sqrt(5));
  return [r * Math.cos(a), r * Math.sin(a), Math.exp(-FALLOFF * r * r)];
});
const vec3 = (v) => `vec3( ${v.map((n) => n.toFixed(6)).join(', ')} )`;

const AwakeningShader = {
  name: 'AwakeningShader',
  uniforms: {
    tDiffuse: { value: null },
    uOpen: { value: 1 },
    uBlur: { value: 0 },
    /** The part of the full aperture that this draw covers. */
    uSpread: { value: 1 },
    uBreath: { value: 0 },
    uAdapt: { value: 0 },
    uVisor: { value: 0 },
    uResolution: { value: new Vector2(1, 1) },
    uInvSize: { value: new Vector2(1, 1) },
    uAspect: { value: 1 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
    }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uOpen;
    uniform float uBlur;
    uniform float uSpread;
    uniform float uBreath;
    uniform float uAdapt;
    uniform float uVisor;
    uniform vec2 uResolution;
    uniform vec2 uInvSize;
    uniform float uAspect;
    varying vec2 vUv;

    // x and y in the aperture, and the weight.
    const vec3 APERTURE[ ${TAPS} ] = vec3[ ${TAPS} ]( ${taps.map(vec3).join(', ')} );

    // Light that passes between the lids, 0 to 1. x and y run from -1 to 1 across the view.
    float eyelids( float x, float y, float open, float aspect ) {
      // The corners of the eye lie outside the view. A tall phone gets a narrower eye, so its lids still curve.
      float corner = max( 1.6 * sqrt( aspect ), 1.15 * aspect );
      float e = x * aspect / corner;
      float arc = max( 0.0, 1.0 - e * e );
      // The lids speed up as they open, and leave the view before open is 1.
      float gape = open / ( 1.001 - open * open * open );
      // The closed lids meet low, in a line that sags. The upper lid does most of the work.
      float seam = -0.12 - 0.12 * arc;
      float upper = seam + 1.4 * gape * arc - y;
      float lower = y - seam + 0.78 * gape * arc;
      float soft = 0.2 + 0.36 * open;
      float light = smoothstep( 0.0, soft, upper ) * smoothstep( 0.0, soft, lower );
      return light * light; // The display curve lifts dark tones, so a plain ramp would look like a hard edge.
    }

    // False for NaN, for both infinities and for negative light. A half float ends at 65504.
    bool isFiniteVec3( vec3 c ) {
      return ( c.r >= 0.0 && c.r < 65000.0 )
          && ( c.g >= 0.0 && c.g < 65000.0 )
          && ( c.b >= 0.0 && c.b < 65000.0 );
    }

    // Sunlight in the rim of the helmet glass: a soft arc, brightest toward the lit wall. q is round on the screen, 1 at
    // the ends of its longer side, so the rim is a true circle. It fades out where it runs level or upright, because there it would look like a bar.
    vec3 visorRim( vec2 q ) {
      float r = length( q );
      float d = ( r - 0.94 ) / 0.04;
      float side = dot( q, vec2( -0.8, 0.6 ) ) / max( r, 1e-3 );
      float slope = smoothstep( 0.0, 0.6, 2.0 * abs( q.x * q.y ) / max( r * r, 1e-3 ) );
      return ${vec3(VISOR)} * exp( - d * d ) * ( 0.25 + 0.75 * smoothstep( -0.4, 1.0, side ) ) * slope;
    }

    void main() {
      vec2 p = vUv * 2.0 - 1.0;
      vec2 center = 0.5 + ( vUv - 0.5 ) * ( 1.0 - uBreath );
      vec2 q = p * vec2( uAspect, 1.0 ) / max( uAspect, 1.0 );
      vec2 lens = q * ${FRINGE.toFixed(2)};
      vec2 radius = uBlur * uSpread * ${FULL_BLUR} * sqrt( uResolution.x * uResolution.y ) * uInvSize;
      vec3 sum = vec3( 0.0 );
      vec3 wSum = vec3( 0.0 );
      for ( int i = 0; i < ${TAPS}; i ++ ) {
        vec3 tap = APERTURE[ i ];
        vec3 s = texture2D( tDiffuse, center + tap.xy * radius ).rgb;
        // One bad texel would spread over the whole aperture, so its neighbors fill it instead. Never multiply a bad
        // tap by 0, and never test the negated form: NaN survives the first, and a compiler may invert the second.
        if ( isFiniteVec3( s ) ) {
          vec3 w = tap.z * ( 1.0 + dot( tap.xy, lens ) * vec3( 1.0, 0.0, -1.0 ) );
          sum += s * w;
          wSum += w;
        }
      }
      vec3 color = sum / max( wSum, vec3( 1e-5 ) );
      // The warm tint must not push a very bright light past the end of a half float.
      color = min( color * mix( vec3( 1.0 ), ${vec3(WARM)}, uAdapt ) + visorRim( q ) * uVisor, vec3( 65000.0 ) );
      float edge = smoothstep( 0.3, 1.5, length( p ) );
      color *= eyelids( p.x, p.y, uOpen, uAspect ) * ( 1.0 - 0.6 * ( 1.0 - uOpen ) * edge );
      gl_FragColor = vec4( color, 1.0 );
    }`,
};

class AwakeningPass extends ShaderPass {
  /** Holds the picture between the two draws. It takes GPU memory only from the first draw to release(). */
  softTarget = new WebGLRenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false });
  #eyes = { open: 1, blur: 0, adapt: 0, visor: 0 };

  constructor() {
    super(AwakeningShader);
    // The result goes back into the scene's own buffer, so the composer's spare one never takes GPU memory.
    this.needsSwap = false;
    this.enabled = false;
  }

  /** The pass draws only while the eyes are not fully open and sharp. */
  setEyes({ open, blur, adapt, visor }) {
    this.#eyes = { open, blur, adapt, visor };
    this.enabled = open < 0.999 || blur > 0.001;
  }

  setSize(width, height) {
    this.softTarget.setSize(width, height);
    this.uniforms.uResolution.value.set(width, height);
    this.uniforms.uInvSize.value.set(1 / width, 1 / height);
    this.uniforms.uAspect.value = width / height;
  }

  render(renderer, writeBuffer, readBuffer) {
    const { open, blur, adapt, visor } = this.#eyes;
    // Only the light in the first draw. Lids or a visor there would be out of focus too.
    this.#draw(renderer, this.softTarget, readBuffer, { uOpen: 1, uBlur: blur, uSpread: WIDE, uBreath: BREATH * blur, uAdapt: 0, uVisor: 0 });
    // The output pass multiplies by the exposure, so take it out of a light that is set for the display.
    const uVisor = visor / Math.max(renderer.toneMappingExposure, 1e-3);
    this.#draw(renderer, readBuffer, this.softTarget, { uOpen: open, uBlur: blur, uSpread: FILL, uBreath: 0, uAdapt: adapt, uVisor });
  }

  #draw(renderer, to, from, values) {
    for (const [name, value] of Object.entries(values)) this.uniforms[name].value = value;
    super.render(renderer, to, from);
  }

  /** Give the GPU memory back. The next draw takes it again. */
  release() {
    this.softTarget.dispose();
  }

  dispose() {
    super.dispose();
    this.softTarget.dispose();
  }
}

/** Place it right before the output pass. */
export const createAwakeningPass = () => new AwakeningPass();

// --- Sequence

export class Awakening {
  active = false;
  #time = AWAKENING_DURATION;
  #held = false;
  #handover = -1; // Seconds since the visitor took over, or -1.
  #risen = false;
  #now = sampleAwakening(AWAKENING_DURATION);
  #o;

  /**
   * @param {object} o
   * @param {import('../controls/firstPersonController.js').FirstPersonController} o.controller
   * @param {AwakeningPass} o.pass
   * @param {() => void} [o.onRise] The body leaves the dust. Once, and never for a held moment.
   * @param {() => void} [o.onEnd]
   */
  constructor({ controller, pass, onRise = () => {}, onEnd = () => {} }) {
    this.#o = { controller, pass, onRise, onEnd };
  }

  /** From the first moment, in real time. */
  start() {
    this.#set(0, false);
    this.#o.controller.forgetInput();
  }

  /** Freeze on one moment, for stills. Time, input and sound do not touch it. */
  hold(seconds) {
    this.#set(seconds, true);
  }

  /** Call after the controller's own update, so the visitor's first look already counts. */
  update(dt) {
    if (!this.active) return;
    if (!this.#held) {
      const { controller, onRise } = this.#o;
      this.#time += dt;
      if (this.#handover >= 0) this.#handover += dt;
      else if (controller.hasPlayerInput()) this.#handover = 0;
      if (!this.#risen && (this.#time >= RISE_TIME || this.#handover >= 0)) {
        this.#risen = true;
        onRise();
      }
      if (this.#time >= AWAKENING_DURATION || this.#handover >= HANDOVER_SECONDS) {
        this.end();
        return;
      }
    }
    this.#show();
  }

  /** Stand, eyes open, at the controller's own pose. */
  end() {
    if (!this.active) return;
    const { controller, pass, onEnd } = this.#o;
    this.active = false;
    this.#time = AWAKENING_DURATION;
    this.#now = sampleAwakening(AWAKENING_DURATION);
    controller.setCameraOverride(null);
    pass.setEyes(this.#now);
    pass.release();
    onEnd();
  }

  get held() {
    return this.active && this.#held;
  }

  get state() {
    const { open, blur, phase } = this.#now;
    return { active: this.active, time: this.#time, duration: AWAKENING_DURATION, open, blur, phase };
  }

  #set(time, held) {
    this.active = true;
    this.#time = time;
    this.#held = held;
    this.#handover = -1;
    this.#risen = false;
    this.#show();
  }

  /** The visitor's own view is always the base, so a handover only fades the difference out. */
  #show() {
    const { controller, pass } = this.#o;
    const { yaw, pitch, reducedMotion } = controller;
    const s = sampleAwakening(this.#time, { yaw, pitch, reducedMotion });
    const k = ease(this.#handover, 0, HANDOVER_SECONDS);
    s.eyeHeight = lerp(s.eyeHeight, EYE_HEIGHT, k);
    s.yaw = lerp(s.yaw, yaw, k);
    s.pitch = lerp(s.pitch, pitch, k);
    s.roll *= 1 - k;
    s.open = lerp(s.open, 1, k);
    s.blur *= 1 - k;
    s.adapt *= 1 - k;
    s.visor *= 1 - k;
    this.#now = s;
    controller.setCameraOverride(s);
    pass.setEyes(s);
  }
}
