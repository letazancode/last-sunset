import { AdditiveBlending, BufferAttribute, BufferGeometry, Matrix4, Points, ShaderMaterial, Vector3 } from 'three';
import { EARTH_RADIUS_DEG } from '../state/eclipseState.js';
import { buildStarCatalog } from './starCatalog.js';

/**
 * STARS. One draw call of points. Each is a tight core, 1 to 2 pixels wide, and the stars
 * brighter than magnitude 2.4 add a soft, weak halo. A core this small falls between pixels,
 * so the shader takes its light over the whole area of each pixel. The light of a star then
 * stays the same as the view turns: the Moon has no air, so nothing may twinkle.
 * No channel goes over PEAK_D, which is below the bloom threshold in main.js (2.4).
 */

const RADIUS = 15500;
const PEAK_D = 2.2;

const VERTEX = /* glsl */ `
  attribute vec3 aColor;
  attribute float aMag;
  uniform vec3 uEarthDir;
  uniform float uAdapt, uGlare, uRing, uScale, uExposure;
  varying vec3 vLight;
  varying float vSigma;
  varying float vHalo;
  varying float vHalf;

  // The eye finds the bright stars first. Values are dark adaptation, 0 to 1.
  float ramp(float m, vec3 low, vec3 high) {
    vec3 k = clamp((m - vec3(1.0, 2.5, 4.5)) / vec3(1.5, 2.0, 1.8), 0.0, 1.0);
    return low.x + (low.y - low.x) * k.x + (low.z - low.y) * k.y + (high.x - low.z) * k.z;
  }

  void main() {
    vec3 dir = normalize(position);
    float cosine = dot(dir, uEarthDir);
    float off = degrees(atan(length(cross(dir, uEarthDir)), cosine));

    // Light scattered in the eye: wide while the diamond burns, tight around the ring.
    float veil = uGlare * exp(-off / 14.0) + 0.42 * uRing * exp(-max(off - 1.0, 0.0) / 1.1);
    float eye = uAdapt - veil;
    float start = ramp(aMag, vec3(0.06, 0.20, 0.45), vec3(0.70));
    float full = ramp(aMag, vec3(0.22, 0.40, 0.62), vec3(1.0));
    float seen = smoothstep(start, full, eye);

    float bright = 1.0 - smoothstep(-1.0, 4.5, aMag);
    float spread = clamp(uScale, 0.85, 1.35);
    vSigma = spread * mix(0.34, 0.56, bright);
    vHalo = 0.16 * (1.0 - smoothstep(0.4, 2.4, aMag));

    // Richer colour at the same brightness. The catalogue colours have a luminance of 1. The eye sees colour best
    // in bright stars, so these get the most: sapphire O and B, amber K and M. A and F stars stay ivory.
    float warmth = smoothstep(-0.10, 0.35, aColor.r - aColor.b);
    vec3 tint = max(mix(vec3(1.0), aColor, mix(1.25, mix(2.05, 1.50, warmth), 0.35 + 0.65 * bright)), vec3(0.02));
    tint /= dot(tint, vec3(0.2126, 0.7152, 0.0722));
    float level = 3.0 * pow(10.0, -0.190 * (aMag + 1.46));
    // Lift magnitudes 2 to 4.2, the stars that draw the constellations, and hold back the faintest.
    level *= 1.0 + 0.6 * smoothstep(1.0, 3.0, aMag) * (1.0 - smoothstep(4.2, 5.4, aMag));
    level *= 1.0 - 0.30 * smoothstep(5.4, 6.3, aMag);
    // Dense screens have smaller pixels than the core follows, so the core gets the light that it lost.
    level *= pow(uScale / spread, 1.5);
    level = min(level, ${PEAK_D.toFixed(1)} / ((1.0 + vHalo) * max(tint.r, max(tint.g, tint.b))));
    vLight = tint * level * seen / uExposure;

    vHalf = ceil(vSigma * (vHalo > 0.0 ? 6.6 : 3.2) + 0.5) + 0.5;
    gl_PointSize = 2.0 * vHalf;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);

    // Earth's disc hides the star, or the eye cannot see it yet.
    if (cosine > cos(radians(${EARTH_RADIUS_DEG.toFixed(4)})) || seen <= 0.0) {
      gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
      gl_PointSize = 0.0;
    }
  }`;

const FRAGMENT = /* glsl */ `
  varying vec3 vLight;
  varying float vSigma;
  varying float vHalo;
  varying float vHalf;

  // Share of a Gaussian line below x, where x is in sigmas. A close fit to the normal distribution.
  vec2 below(vec2 x) {
    x = clamp(x, -5.0, 5.0); // tanh of a large number is not safe on every driver.
    return 0.5 + 0.5 * tanh(x * (0.7988 + 0.0353 * x * x));
  }

  void main() {
    vec2 q = (gl_PointCoord * 2.0 - 1.0) * vHalf;
    float r2 = dot(q, q);
    if (r2 > vHalf * vHalf) discard;
    vec2 inPixel = below((q + 0.5) / vSigma) - below((q - 0.5) / vSigma);
    vec2 most = 2.0 * below(vec2(0.5 / vSigma)) - 1.0; // A star in the middle of its pixel has peak 1.
    float core = inPixel.x * inPixel.y / (most.x * most.y);
    float wide = 2.2 * vSigma;
    gl_FragColor = vec4(vLight * (core + vHalo * exp(-0.5 * r2 / (wide * wide))), 1.0);
  }`;

export class StarField {
  /** @param {Matrix4} skyToWorld rotation from equatorial J2000 to the scene */
  constructor(skyToWorld) {
    this.catalog = buildStarCatalog();
    const { directions, colors, magnitudes } = this.catalog;
    const positions = new BufferAttribute(directions, 3);
    positions.applyMatrix4(new Matrix4().makeScale(RADIUS, RADIUS, RADIUS).multiply(skyToWorld));
    const geometry = new BufferGeometry()
      .setAttribute('position', positions)
      .setAttribute('aColor', new BufferAttribute(colors, 3))
      .setAttribute('aMag', new BufferAttribute(magnitudes, 1));
    this.uniforms = {
      uEarthDir: { value: new Vector3(0, 0, -1) },
      uAdapt: { value: 0 }, uGlare: { value: 0 }, uRing: { value: 0 }, uScale: { value: 1 }, uExposure: { value: 1 },
    };
    this.points = new Points(geometry, new ShaderMaterial({
      name: 'Stars', vertexShader: VERTEX, fragmentShader: FRAGMENT, uniforms: this.uniforms,
      transparent: true, blending: AdditiveBlending, depthWrite: false, depthTest: true, toneMapped: false,
    }));
    this.points.name = 'stars';
    this.points.renderOrder = -9;
    this.points.frustumCulled = false;
    this.points.visible = false;
  }

  /**
   * @param {number} height drawing buffer height in pixels
   * @param {number} dpr device pixels per CSS pixel
   */
  update(state, height, dpr) {
    const u = this.uniforms;
    this.points.visible = state.darkAdaptation > 0;
    u.uEarthDir.value.copy(state.earthDir);
    u.uAdapt.value = state.darkAdaptation;
    u.uGlare.value = Math.min(1, 1.5 * state.diamondRingIntensity + 4 * state.sunFraction);
    u.uRing.value = Math.min(1, state.copperRingIntensity);
    u.uScale.value = Math.max(1, height / 1080, 0.8 * dpr) ** 0.6;
    u.uExposure.value = state.exposure;
  }

  dispose() {
    this.points.geometry.dispose();
    this.points.material.dispose();
  }
}
