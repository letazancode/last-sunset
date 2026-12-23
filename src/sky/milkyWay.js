import {
  AdditiveBlending, BackSide, HalfFloatType, LinearFilter, Matrix3, Matrix4, Mesh, NoBlending, OrthographicCamera,
  PlaneGeometry, RepeatWrapping, Scene, ShaderMaterial, SphereGeometry, Vector3, WebGLRenderTarget,
} from 'three';
import { EARTH_RADIUS_DEG } from '../state/eclipseState.js';
import { EQUATORIAL_TO_GALACTIC } from './starCatalog.js';

/**
 * MILKY WAY. The large star clouds and dust lanes are painted once into a small
 * half-float map in galactic coordinates. A sky dome reads that map and adds the detail
 * that the map is too coarse to hold: dust filaments and faint stars. The detail has a
 * fixed size on the sky, not in the map, so it stays sharp at 4K. Each layer fades out
 * before it gets smaller than a pixel, and sky without star clouds skips all of it.
 *
 * The map covers all longitudes and +-LATITUDE_LIMIT_DEG of latitude. RGB is the light:
 * value 1 is the brightest possible cloud, shown at display level PEAK_D. Alpha is the
 * amount of dust, 0 to 1, which tells the dome where filaments belong.
 */

export const MILKY_WAY_PEAK_D = 0.052;
const RADIUS = 16500;
const LATITUDE_LIMIT_DEG = 50;
const MAP_WIDTH = 2048;
const MAP_HEIGHT = 576;

// Shared by the painted map and the dome.
const NOISE = /* glsl */ `
  float hash(vec3 p) {
    p = fract(p * vec3(0.1031, 0.1030, 0.0973));
    p += dot(p, p.yxz + 33.33);
    return fract((p.x + p.y) * p.z);
  }
  float noise(vec3 p) {
    vec3 i = floor(p);
    vec3 f = p - i;
    f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    vec2 e = vec2(0.0, 1.0);
    return mix(
      mix(mix(hash(i), hash(i + e.yxx), f.x), mix(hash(i + e.xyx), hash(i + e.yyx), f.x), f.y),
      mix(mix(hash(i + e.xxy), hash(i + e.yxy), f.x), mix(hash(i + e.xyy), hash(i + e.yyy), f.x), f.y),
      f.z);
  }
  // Each octave is turned, so the noise grid never shows.
  const mat3 TURN = mat3(0.00, 0.80, 0.60, -0.80, 0.36, -0.48, -0.60, -0.48, 0.64);`;

const BAKE_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }`;

const BAKE_FRAGMENT = /* glsl */ `
  varying vec2 vUv;
  ${NOISE}
  float fbm(vec3 p) {
    float sum = 0.0;
    float gain = 0.5;
    for (int i = 0; i < 6; i++) {
      sum += gain * noise(p);
      p = TURN * p * 2.03 + 17.1;
      gain *= 0.5;
    }
    return sum / 0.984;
  }

  float turnFrom(float l, float centre) { return mod(l - centre + 180.0, 360.0) - 180.0; }
  float hump(float x, float width) { return exp(-(x * x) / (width * width)); }
  // A dark or bright band from (l0, b0) that climbs 'rise' degrees of latitude in each degree of longitude.
  float bandAt(float l, float b, float l0, float b0, float rise, float reach, float width) {
    float x = turnFrom(l, l0);
    return hump(x, reach) * hump(b - b0 - rise * x, width);
  }
  float patchAt(float l, float b, float l0, float b0, float width) {
    return hump(length(vec2(turnFrom(l, l0) * cos(radians(b0)), b - b0)), width);
  }

  void main() {
    float l = vUv.x * 360.0;
    float b = (vUv.y * 2.0 - 1.0) * ${LATITUDE_LIMIT_DEG.toFixed(1)};
    float lr = radians(l);
    float br = radians(b);
    vec3 dir = vec3(cos(br) * cos(lr), cos(br) * sin(lr), sin(br));

    float core = turnFrom(l, 0.0);
    float warp = fbm(dir * 3.1 + 4.0) - 0.5;
    float fray = fbm(dir * 11.0 + 9.0) - 0.5;
    float bw = b + 7.0 * warp + 3.0 * fray;

    // Star clouds: Sagittarius bulge, Cygnus, Carina-Crux, and a weak anticentre.
    float along = 0.40 + 0.55 * hump(core, 42.0) + 0.24 * hump(turnFrom(l, 77.0), 20.0)
      + 0.30 * hump(turnFrom(l, 292.0), 26.0) + 0.10 * hump(turnFrom(l, 180.0), 60.0);
    float width = 4.4 + 2.4 * hump(core, 24.0);
    float disc = exp(-pow(abs(bw) / width, 1.6));
    float halo = 0.035 * exp(-abs(b) / 9.0);
    float bulge = 0.50 * hump(length(vec2(core / 1.5, bw + 2.2)), 6.5);
    float clouds = 0.22 + 1.35 * smoothstep(0.34, 0.72, fbm(dir * 12.0 + 21.0));
    float grain = noise(dir * 210.0) * noise(dir * 330.0 + 5.0); // Star clouds just past the eye's limit
    float knots = 0.20 + 0.95 * fbm(dir * 46.0 + 3.0) + 1.10 * grain;
    float light = (along * (disc * clouds + halo) + bulge * (0.35 + 0.65 * clouds)) * knots;

    // The named star clouds, where the dust opens: the Large and Small Sagittarius clouds, Scutum and Norma.
    float lf = l + 2.2 * fray;
    float bf = b + 2.2 * fray;
    float open = 0.60 * patchAt(lf, bf, 5.0, -3.4, 3.0) + 0.50 * patchAt(lf, bf, 13.2, -1.5, 1.2)
      + 0.42 * patchAt(lf, bf, 27.0, -2.8, 2.6) + 0.20 * patchAt(lf, bf, 330.0, -1.4, 3.4);
    light += open * (0.45 + 0.55 * clouds) * (0.55 + 0.45 * knots);

    // Dust: one ragged lane near the plane, the Great Rift on the north side from the
    // core to Cygnus, thin dark threads that leave the plane, and the Coal Sack beside Crux.
    float riftSpan = smoothstep(-22.0, 4.0, core) * (1.0 - smoothstep(66.0, 92.0, core));
    float lane = hump(bw - 0.4, 1.7) * (0.45 + 0.55 * hump(core, 95.0));
    float rift = hump(bw - 2.2 - 0.045 * max(core, 0.0), 2.4) * riftSpan;
    float ragged = smoothstep(0.38, 0.59, fbm(dir * 17.0 + 40.0 + 2.0 * warp));
    float thread = 1.0 - abs(2.0 * fbm(dir * 19.0 + 60.0 + 1.5 * fray) - 1.0);
    float threads = smoothstep(0.86, 0.985, thread) * hump(b, 8.0);
    float dust = (1.4 * lane + 2.0 * rift) * (0.15 + 1.05 * ragged) + 1.0 * threads;
    dust += 2.6 * patchAt(l + 5.0 * fray, b + 4.0 * fray, 302.5, -0.5, 2.9);
    // The Pipe Nebula: a thin stem and a wide bowl north of the centre. Then the dark river that runs from the
    // Rift to the red Antares region.
    float lt = l + 1.6 * fray;
    float bt = b + 1.6 * fray;
    dust += 2.2 * bandAt(lt, bt, 359.4, 5.3, -0.42, 2.6, 0.60) + 2.0 * patchAt(lt, bt, 2.2, 3.6, 1.7);
    dust += 1.5 * bandAt(lt, bt, 356.0, 11.0, -1.15, 4.0, 0.75) * (0.35 + 0.65 * ragged);
    // Dust takes blue light first, so each lane has an amber edge.
    vec3 through = exp(-dust * vec3(0.82, 1.0, 1.24));

    vec3 cool = vec3(0.74, 0.89, 1.14);
    vec3 warm = vec3(1.25, 0.94, 0.68);
    float heat = clamp(0.95 * hump(length(vec2(core, 1.6 * b)), 30.0) + 0.12 * disc, 0.0, 1.0);
    vec3 color = light * mix(cool, warm, heat) * through;

    // The Large and Small Magellanic Clouds.
    float cloudlet = 0.5 + fbm(dir * 30.0 + 80.0);
    color += cool * cloudlet * (0.42 * patchAt(l, b, 280.5, -32.9, 2.7) + 0.24 * patchAt(l, b, 302.8, -44.3, 1.3));

    color = 1.0 - exp(-1.25 * color); // Soft shoulder: no flat patches in the core.
    float edge = 1.0 - smoothstep(34.0, ${(LATITUDE_LIMIT_DEG - 1).toFixed(1)}, abs(b));
    gl_FragColor = vec4(color * edge, (1.0 - exp(-dust)) * edge);
  }`;

const DOME_VERTEX = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }`;

const DOME_FRAGMENT = /* glsl */ `
  varying vec3 vDir;
  uniform sampler2D uMap;
  uniform mat3 uToGalactic;
  uniform vec3 uEarthDir;
  uniform float uLevel;
  ${NOISE}
  // How much of a layer with 'cells' noise cells per radian the pixels can show.
  float shown(float cells, float px) { return 1.0 - smoothstep(0.28, 0.62, cells * px); }

  // One faint star in each cell of the (longitude, latitude) plane. Most are very faint
  // and a few stand out. A wide pixel spreads the same light.
  float starlet(vec2 p, float cellsPerPixel) {
    vec2 i = floor(p);
    float a = hash(vec3(i, 7.0));
    float level = hash(vec3(i, 19.0));
    vec2 d = p - i - 0.22 - 0.56 * vec2(a, fract(a * 57.31));
    float spread = 0.006 + 0.26 * cellsPerPixel * cellsPerPixel;
    return level * level * level * exp(-dot(d, d) / spread) * min(1.0, 0.039 / spread);
  }

  void main() {
    vec3 dir = normalize(vDir);
    float px = max(length(dFdx(dir)), length(dFdy(dir))); // Radians per pixel
    vec3 g = uToGalactic * dir;
    vec2 at = vec2(atan(g.y, g.x) / 6.28318531, asin(clamp(g.z, -1.0, 1.0)) * ${(90 / Math.PI / LATITUDE_LIMIT_DEG).toFixed(8)} + 0.5);
    // The map has one mip level, so the jump of atan at 180 deg shows no seam.
    vec4 map = texture2D(uMap, at) * step(abs(at.y - 0.5), 0.5);
    vec3 light = map.rgb;

    float detail = smoothstep(0.015, 0.09, light.g);
    if (detail > 0.0) {
      // Dust. The painted lanes are soft, so four finer sizes of noise tear their edges
      // into crisp fingers, and thin broken threads leave them, as in the Great Rift and
      // the Pipe. Dust gathers where the map has dust and leaves the bright clouds open.
      // Clouds are drawn out along the plane, so the noise is squeezed across it.
      vec3 sheet = vec3(g.xy, 1.9 * g.z);
      float broad = noise(TURN * sheet * 24.0 + 5.0);
      float drift = noise(sheet * 37.0 + 31.0);
      vec3 bent = TURN * (sheet + 0.022 * vec3(broad - 0.5, drift - 0.5, broad - drift));
      float mid = noise(TURN * bent * 66.0 + 11.0);
      float fine = noise(bent * 150.0 + 2.0);
      float hair = mix(0.5, noise(TURN * bent * 340.0 + 23.0), shown(340.0, px));
      float torn = 0.20 * broad + 0.18 * drift + 0.28 * mid + 0.21 * fine + 0.13 * hair;
      float fingers = smoothstep(0.505, 0.605, torn + 0.34 * (map.a - 0.36));
      float wisp = 1.0 - abs(2.0 * (0.30 * drift + 0.38 * mid + 0.21 * fine + 0.11 * hair) - 1.0);
      float threads = smoothstep(0.86, 1.0, wisp) * smoothstep(0.42, 0.72, broad + 0.40 * (map.a - 0.2));
      float dust = (0.95 + 1.35 * map.a) * fingers + 1.05 * threads;
      vec3 through = exp(-dust * vec3(0.82, 1.0, 1.24));

      // Star clouds: three sizes of faint star over a floor of light that never resolves.
      vec2 sky = vec2(atan(g.y, g.x), asin(clamp(g.z, -1.0, 1.0)));
      vec2 askew = vec2(0.80 * sky.x - 0.60 * sky.y, 0.60 * sky.x + 0.80 * sky.y);
      float stars = 1.5 * starlet(sky * 210.0, 210.0 * px) + 1.2 * starlet(askew * 390.0 + 7.0, 390.0 * px)
        + 1.0 * starlet(sky.yx * 700.0 + 3.0, 700.0 * px);
      float grain = 0.52 + 0.45 * (hair - 0.5) + 0.45 * (fine - 0.5) + 3.6 * stars;
      // The heart of each star cloud is dense and its skirts are thin, so no cloud reads as a flat patch.
      float dense = 0.58 + 0.95 * smoothstep(0.08, 0.62, light.g);
      light *= mix(vec3(1.0), through * grain * 1.75 * dense, detail);
      // Soft shoulder: the sharpest star still stays at the display peak.
      float top = max(light.r, max(light.g, light.b));
      light *= mix(1.0, (1.0 - exp(-1.15 * top)) / max(top, 1e-4), detail);
    }

    // The clouds keep their own colour, warm at the core and cool along the arms, so they never read as grey haze.
    light = max(mix(vec3(dot(light, vec3(0.2126, 0.7152, 0.0722))), light, 1.35), vec3(0.0));

    // Angle from Earth's centre. The cross product keeps its precision near zero.
    float off = degrees(atan(length(cross(dir, uEarthDir)), dot(dir, uEarthDir)));
    float edge = fwidth(off);
    light *= smoothstep(${EARTH_RADIUS_DEG.toFixed(4)}, ${EARTH_RADIUS_DEG.toFixed(4)} + edge, off);
    light *= 1.0 - 0.6 * exp(-max(off - 1.0, 0.0) / 1.6); // Glare of the ring in the eye.
    gl_FragColor = vec4(light * uLevel, 1.0);
  }`;

export class MilkyWay {
  /** @param {Matrix4} skyToWorld rotation from equatorial J2000 to the scene */
  constructor(skyToWorld) {
    this.target = new WebGLRenderTarget(MAP_WIDTH, MAP_HEIGHT, {
      type: HalfFloatType, depthBuffer: false, generateMipmaps: false,
      minFilter: LinearFilter, magFilter: LinearFilter, wrapS: RepeatWrapping,
    });
    const worldToSky = new Matrix4().copy(skyToWorld).transpose();
    this.uniforms = {
      uMap: { value: this.target.texture },
      uToGalactic: { value: new Matrix3().setFromMatrix4(new Matrix4().multiplyMatrices(EQUATORIAL_TO_GALACTIC, worldToSky)) },
      uEarthDir: { value: new Vector3(0, 0, -1) },
      uLevel: { value: 0 },
    };
    this.mesh = new Mesh(
      new SphereGeometry(RADIUS, 48, 32),
      new ShaderMaterial({
        name: 'MilkyWayDome', vertexShader: DOME_VERTEX, fragmentShader: DOME_FRAGMENT, uniforms: this.uniforms,
        side: BackSide, transparent: true, blending: AdditiveBlending, depthWrite: false, depthTest: true, toneMapped: false,
      }),
    );
    this.mesh.name = 'milky-way';
    this.mesh.renderOrder = -10;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.baked = false;
  }

  /** Paint the map. Needed once, and again after the browser loses the WebGL context. */
  bake(renderer) {
    const quad = new Mesh(
      new PlaneGeometry(2, 2),
      new ShaderMaterial({
        name: 'MilkyWayBake', vertexShader: BAKE_VERTEX, fragmentShader: BAKE_FRAGMENT,
        blending: NoBlending, depthTest: false, depthWrite: false, toneMapped: false,
      }),
    );
    quad.frustumCulled = false;
    const scene = new Scene();
    scene.add(quad);
    const previous = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    renderer.render(scene, new OrthographicCamera(-1, 1, 1, -1, 0, 1));
    renderer.setRenderTarget(previous);
    quad.geometry.dispose();
    quad.material.dispose();
    this.baked = true;
  }

  /** @param {number} visibility 0 to 1, from the eye's dark adaptation */
  update(visibility, state) {
    this.mesh.visible = this.baked && visibility > 0;
    this.uniforms.uEarthDir.value.copy(state.earthDir);
    this.uniforms.uLevel.value = (MILKY_WAY_PEAK_D * visibility) / state.exposure;
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.target.dispose();
  }
}
