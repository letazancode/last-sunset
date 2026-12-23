import { AdditiveBlending, BufferGeometry, Float32BufferAttribute, Group, Mesh, PlaneGeometry, Points, PointsMaterial, ShaderMaterial, Vector3 } from 'three';

/**
 * SKY CONTRACT. Implement in `src/sky/eclipseSystem.js`:
 *
 *   export class EclipseSky { constructor(ctx) { ... } }
 *
 * `ctx` is the SceneContext in src/world/terrainContract.js. main.js finds that
 * file by itself. While it does not exist, FallbackSky below is used. A file
 * without an `EclipseSky` export is an error.
 *
 * @typedef {object} EclipseSkyContract
 * @property {() => Promise<void>} [init] Awaited once before the entry button opens.
 * @property {(dt:number, elapsed:number, state:EclipseState, camera:Camera) => void} update
 * @property {() => void} [dispose]
 *
 * PLACE      Centre the sky on `camera.position` each update, so walking gives no
 *            parallax. Keep it between 0.08 m and 12000 m from the camera (near and
 *            far planes). Use depthWrite: false. Terrain must cover the sky, so keep
 *            depthTest on or draw first with a negative renderOrder.
 * DIRECTION  state.earthDir, state.sunDir. For the plane of the sky at Earth use
 *            state.skyRight and state.skyUp. copperRingPeakAngle is radians in that
 *            plane: 0 = skyRight, +PI/2 = skyUp.
 * SIZE       Earth radius 0.99 deg (1.98 deg diameter, lunar perigee), Sun radius
 *            0.2665 deg (0.533 deg diameter). Import both from eclipseState.js.
 * RADIANCE   Write scene-linear light BEFORE exposure. Do not add the
 *            tonemapping_fragment or colorspace_fragment chunks: the output pass does
 *            both. To reach display level D, write D / state.exposure.
 *            Useful levels for D: solar disc 40 to 80, diamond bead up to 120,
 *            copper ring 1 to 4, corona 0.1 to 1, bright stars 0.5 to 2, Milky Way
 *            0.01 to 0.05. Bloom starts at D = 2 (BLOOM_START in main.js).
 *            Much more than 120 floods the bloom.
 * EYE        state.darkAdaptation goes 0 to 1 in the 14 s after second contact. Stars
 *            are invisible at 0. Bring in the bright ones first and the Milky Way last.
 */

const VERTEX = /* glsl */ `
  varying vec2 vDeg;
  uniform float uHalf;
  void main() {
    vDeg = (uv * 2.0 - 1.0) * uHalf;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }`;

const FRAGMENT = /* glsl */ `
  varying vec2 vDeg;
  uniform vec2 uSun;
  uniform float uExposure, uRing, uRingAngle, uAsym, uCorona, uDiamond;
  void main() {
    float r = length(vDeg);
    float s = distance(vDeg, uSun);
    float aa = fwidth(r);
    float outside = smoothstep(0.95 - aa, 0.95 + aa, r);
    float sun = 1.0 - smoothstep(0.2665 - aa, 0.2665 + aa, s);
    vec3 c = vec3(1.0, 0.98, 0.94) * sun * 60.0;
    c += vec3(0.8, 0.88, 1.0) * uCorona * 0.5 * exp(-max(s - 0.2665, 0.0) * 5.0);
    float along = 0.5 + 0.5 * cos(atan(vDeg.y, vDeg.x) - uRingAngle);
    float ring = exp(-abs(r - 0.955) / 0.018) * mix(1.0, 0.25 + 1.5 * along * along, uAsym);
    c = c * outside + vec3(1.0, 0.3, 0.08) * ring * uRing * 2.0;
    vec2 bead = 0.95 * vec2(cos(uRingAngle), sin(uRingAngle));
    c += vec3(1.0, 0.95, 0.88) * uDiamond * 90.0 * exp(-dot(vDeg - bead, vDeg - bead) / 0.0016);
    gl_FragColor = vec4(c / uExposure, 1.0);
  }`;

/** Plain stand-in sky: flat discs and random points. Not final art. */
export class FallbackSky {
  constructor({ scene }) {
    this.isFallback = true;
    const half = 4;
    const distance = 1000;
    const size = 2 * distance * Math.tan((half * Math.PI) / 180);
    const u = (value) => ({ value });
    this.uniforms = {
      uHalf: u(half), uSun: u([0, 0]), uExposure: u(1), uRing: u(0), uRingAngle: u(0),
      uAsym: u(0), uCorona: u(0), uDiamond: u(0),
    };
    this.disc = new Mesh(
      new PlaneGeometry(size, size),
      new ShaderMaterial({
        vertexShader: VERTEX, fragmentShader: FRAGMENT, uniforms: this.uniforms,
        depthWrite: false, transparent: true, blending: AdditiveBlending,
      }),
    );
    this.distance = distance;

    const points = [];
    for (let i = 0; i < 1500; i++) {
      const y = 1 - (2 * (i + 0.5)) / 1500;
      const a = i * 2.39996 + Math.sin(i * 12.9898) * 3;
      const r = Math.sqrt(1 - y * y);
      points.push(r * Math.cos(a) * 1100, y * 1100, r * Math.sin(a) * 1100);
    }
    const stars = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(points, 3));
    this.stars = new Points(stars, new PointsMaterial({
      size: 1.6, sizeAttenuation: false, transparent: true, depthWrite: false, blending: AdditiveBlending,
    }));
    this.stars.frustumCulled = false;
    this.group = new Group();
    this.group.add(this.disc, this.stars);
    scene.add(this.group);
    this._look = new Vector3();
  }

  update(dt, elapsed, state, camera) {
    this.group.position.copy(camera.position);
    this.disc.position.copy(state.earthDir).multiplyScalar(this.distance);
    this.disc.lookAt(this._look.copy(camera.position));
    const deg = 180 / Math.PI;
    const depth = state.sunDir.dot(state.earthDir);
    const f = this.uniforms;
    f.uSun.value = [
      Math.atan(state.sunDir.dot(state.skyRight) / depth) * deg,
      Math.atan(state.sunDir.dot(state.skyUp) / depth) * deg,
    ];
    f.uExposure.value = state.exposure;
    f.uRing.value = state.copperRingIntensity;
    f.uRingAngle.value = state.copperRingPeakAngle;
    f.uAsym.value = state.copperRingAsymmetry;
    f.uCorona.value = state.coronaIntensity;
    f.uDiamond.value = state.diamondRingIntensity;
    this.stars.material.color.setScalar((0.7 * state.darkAdaptation) / state.exposure);
    this.stars.visible = state.darkAdaptation > 0.001;
  }
}
