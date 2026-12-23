import { AddEquation, CustomBlending, Group, Matrix4, Mesh, OneFactor, OneMinusSrcAlphaFactor, PlaneGeometry, ShaderMaterial, Vector2, Vector3 } from 'three';
import { EARTH_RADIUS_DEG, EclipseState, SUN_RADIUS_DEG } from '../state/eclipseState.js';
import { MilkyWay } from './milkyWay.js';
import { equatorialToWorld } from './starCatalog.js';
import { StarField } from './starField.js';

/**
 * SKY of the last sunset. See skyContract.js for the frame and the light units.
 *
 * Three draws, all behind the terrain (depthTest on, depthWrite off):
 *   -10  Milky Way dome, 16500 m, additive
 *    -9  stars, 15500 m, additive
 *    -8  eclipse patch, 14500 m, premultiplied alpha: Earth's disc is opaque. After second contact it shows
 *        faint clouds and city lights. Its median display level must stay near 0, so the disc still reads as black.
 *
 * Every shader writes D / exposure, where D is the display level.
 */

/**
 * Ecliptic longitude (J2000) behind Earth and the Sun. This is the Sun's place in
 * the total eclipse of 10 December 2011, in Ophiuchus: the centre of the Milky Way
 * is 10 deg above Earth, the band crosses the view at 14 to 23 deg altitude, and the
 * tail of Scorpius and the Sagittarius teapot stand in it.
 * The total eclipse of 21 December 2010 (269.2) puts the band behind Earth, level
 * with the peaks. For 15 June 2011 (84.2) the faint outer band climbs past Orion.
 */
export const EARTH_ECLIPTIC_LONGITUDE_DEG = 258.0;

const DISTANCE = 14500; // Past the terrain horizon at 11.5 km.
const HALF_ANGLE_DEG = 13.5; // The corona ends at 9.5 deg, far inside the border.
const DEG = Math.PI / 180;

const VERTEX = /* glsl */ `
  varying vec2 vTangent;
  uniform float uTanHalf;
  void main() {
    vTangent = (uv * 2.0 - 1.0) * uTanHalf;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }`;

const FRAGMENT = /* glsl */ `
  #define EARTH ${EARTH_RADIUS_DEG.toFixed(4)}
  #define SUN ${SUN_RADIUS_DEG.toFixed(4)}
  varying vec2 vTangent;
  uniform vec2 uSun;        // Sun centre, degrees right and up from Earth's centre
  uniform vec2 uEquator;    // Unit vector along the solar equator
  uniform float uExposure, uTime, uRing, uRingAngle, uAsym, uCorona, uDiamond, uSunFraction, uDark;

  float hash(vec3 p) {
    p = fract(p * vec3(0.1031, 0.1030, 0.0973));
    p += dot(p, p.yxz + 33.33);
    return fract((p.x + p.y) * p.z);
  }
  float noise(vec3 p) {
    vec3 i = floor(p);
    vec3 f = p - i;
    f = f * f * (3.0 - 2.0 * f);
    vec2 e = vec2(0.0, 1.0);
    return mix(
      mix(mix(hash(i), hash(i + e.yxx), f.x), mix(hash(i + e.xyx), hash(i + e.yyx), f.x), f.y),
      mix(mix(hash(i + e.xxy), hash(i + e.yxy), f.x), mix(hash(i + e.xyy), hash(i + e.yyy), f.x), f.y),
      f.z);
  }
  // A direction on the sky as a circle that leans in noise space. A circle in the plane of the noise grid touches the
  // grid side-on at its four ends, and leaves a straight dark spoke there. RISE is square to the circle.
  const vec3 RISE = vec3(0.0, -0.60, 0.80);
  vec3 lean(vec2 c) { return c.x * vec3(0.60, 0.64, 0.48) + c.y * vec3(-0.80, 0.48, 0.36); }
  float bell(float x, float sigma) { return exp(-0.5 * x * x / (sigma * sigma)); }

  // Share of the pixel that is inside the Sun and outside Earth. 'a' and 'b' are the
  // depths into each region in pixels and 'facing' is the cosine between the two limb
  // normals. A thin sliver keeps its true light and is exactly 0 at second contact.
  float sliver(float a, float b, float facing) {
    float ca = clamp(a + 0.5, 0.0, 1.0);
    float cb = clamp(b + 0.5, 0.0, 1.0);
    float band = clamp(min(a, 0.5) + min(b, 0.5), 0.0, 1.0);
    return facing > 0.0 ? mix(ca * cb, band, facing) : mix(ca * cb, min(ca, cb), -facing);
  }

  // Helmet streamer, in degrees from the Sun's centre. 'at' is its angle from the solar equator, 'wide' its
  // half-width at the root and 'len' its length. It narrows to a soft stalk along a line that bows a little.
  // The folds run along the field lines, so they draw together at the tip as the streamer does.
  float streamer(vec2 q, float at, float wide, float len, float bow, float seed, float px) {
    vec2 u = vec2(cos(at), sin(at));
    float a = dot(q, u);
    float k = clamp(a / len, 0.0, 1.0);
    float side = wide * (0.34 + 0.66 * (1.0 - k) * (1.0 - k));
    float v = (q.y * u.x - q.x * u.y - bow * a * a) / side;
    float fall = exp(-a / 1.95) * smoothstep(-0.2, 0.9, a) * (1.0 - smoothstep(0.40, 1.0, k));
    // A loose sheath of plasma feathers the edge, so the streamer never reads as a hard blade.
    float sheath = 0.055 * bell(v, 1.55) * fall;
    float glow = 0.0;
    if (sheath >= 0.0003) {
      float body = bell(v, 0.78) * fall;
      // A fold that is thinner than a few pixels fades out, so it never turns into hair.
      float fine = 1.0 - smoothstep(0.22, 0.55, 5.2 * px / side);
      float silky = 1.0 - smoothstep(0.22, 0.55, 12.5 * px / side);
      // The folds sway as they climb, so none is a ruled line.
      float f = v + 0.38 * (noise(vec3(0.55 * a, 0.9 * v, seed + 33.4)) - 0.5) * smoothstep(0.6, 3.0, a);
      float folds = 1.0 + 0.95 * (noise(vec3(2.3 * f + seed, 0.30 * a, seed)) - 0.5)
        + 0.75 * fine * (noise(vec3(5.2 * f + seed, 0.42 * a, seed + 9.0)) - 0.5)
        + 0.55 * silky * (noise(vec3(12.5 * f + seed, 0.60 * a, seed + 21.0)) - 0.5);
      glow = body * folds + sheath;
    }
    return glow; // One return: Windows warns about an early one.
  }

  // One lamp in each cell. A wide pixel spreads the same light, and a lamp is 0 at the edge of its cell. Lamps
  // that are too small for the pixels turn into their mean light. So nothing flickers as Earth turns.
  float lamp(vec2 cell, float squeeze, float blur) {
    vec2 i = floor(cell);
    float a = hash(vec3(i, 7.0));
    float power = hash(vec3(i, 19.0));
    vec2 inside = cell - i;
    vec2 d = inside - 0.30 - 0.40 * vec2(a, fract(a * 57.31));
    d.x *= squeeze;
    float spread = 0.010 + 0.50 * blur * blur;
    vec2 edge = smoothstep(vec2(0.0), vec2(0.25), min(inside, 1.0 - inside));
    float one = power * power * power * exp(-dot(d, d) / spread) * min(1.0, 0.060 / spread) * edge.x * edge.y;
    return mix(one, 0.028, smoothstep(0.32, 0.72, blur));
  }

  // The night side of Earth on a true sphere. 'n' is the surface normal with z toward the visitor and 'w' the
  // width of a pixel on a sphere of radius 1. Coasts, city hubs and roads, under cloud decks that hide them.
  vec3 nightSide(vec3 n, float w, float level) {
    // The axis leans 23 deg and Earth turns slowly.
    vec3 g = vec3(0.9205 * n.x + 0.3907 * n.y, -0.3907 * n.x + 0.9205 * n.y, n.z);
    float spin = 4.10 + 0.0005 * uTime;
    g = vec3(cos(spin) * g.x + sin(spin) * g.z, g.y, cos(spin) * g.z - sin(spin) * g.x);

    // Weather: long decks along the latitudes, wound into storms.
    vec3 wind = vec3(noise(g * 2.7 + 11.0), noise(g * 2.7 + 27.0), noise(g * 2.7 + 43.0)) - 0.5;
    vec3 air = vec3(g.x, 1.7 * g.y, g.z) + 0.62 * wind;
    float cover = 0.50 * noise(air * 3.4 + 3.0) + 0.27 * noise(air * 8.1 + 17.0)
      + 0.15 * noise(air * 18.0 + 31.0) + 0.08 * noise(air * 39.0 + 47.0);
    float cloud = smoothstep(0.47, 0.60, cover);

    float facing = smoothstep(0.10, 0.45, n.z);
    // Starlight on the cloud tops: one or two display levels. More, and the disc would stop reading as black.
    vec3 light = vec3(0.0052, 0.0060, 0.0078) * smoothstep(0.525, 0.70, cover) * (0.5 + 0.5 * facing);
    if (level > 0.0) {

      // Land and its shores.
      float land = 0.54 * noise(g * 2.1 + 61.0) + 0.27 * noise(g * 4.7 + 71.0) + 0.13 * noise(g * 11.0 + 83.0)
        + 0.06 * noise(g * 25.0 + 97.0) - 0.485;
      float dry = smoothstep(0.0, 0.010 + 0.5 * w, land);
      float coast = dry * exp(-max(land, 0.0) / 0.020);
      float settled = smoothstep(0.34, 0.62, noise(g * 3.6 + 105.0));
      float hub = smoothstep(0.56, 0.88, noise(g * 8.5 + 119.0));
      float people = dry * settled * (0.10 + 0.75 * coast + 1.5 * hub) * (1.0 - smoothstep(0.72, 0.92, abs(g.y)));

      // Lamps on the grid of longitude and latitude: hubs, towns and villages.
      vec2 at = vec2(atan(g.z, g.x), asin(clamp(g.y, -1.0, 1.0)));
      float squeeze = sqrt(max(1.0 - g.y * g.y, 0.05));
      float lamps = 1.90 * lamp(at * 14.0 + 100.0, squeeze, 14.0 * w) + 1.70 * lamp(at * 24.0 + 200.0, squeeze, 24.0 * w)
        + 1.30 * lamp(at * 43.0 + 300.0, squeeze, 43.0 * w) + 0.90 * lamp(at * 77.0 + 400.0, squeeze, 77.0 * w);

      // Roads: thin bright crests of a noise field, from hub to hub. A wide pixel dims them.
      float crest = 1.0 - abs(2.0 * noise(g * 15.0 + 131.0) - 1.0);
      float width = 0.050 + 15.0 * w;
      float road = smoothstep(1.0 - min(width, 0.6), 1.0, crest) * (0.050 / width);

      vec3 gold = mix(vec3(1.0, 0.40, 0.075), vec3(1.0, 0.60, 0.220), smoothstep(0.1, 0.8, hub));
      vec3 city = gold * (people * lamps * 0.46 + dry * settled * (0.055 + 0.16 * hub + 0.10 * coast) * road + 0.012 * people * hub);
      // Thick cloud hides the lamps. Its thin edge glows a little over a city.
      float open = (1.0 - cloud) * (1.0 - cloud);
      city = city * open + gold * 0.012 * people * cloud * (1.0 - cloud);
      light += city * facing * level;
    }
    return light;
  }

  void main() {
    // Tangent plane to true angle, in degrees.
    float t = length(vTangent);
    vec2 p = vTangent * (t > 1e-6 ? degrees(atan(t)) / t : 57.29578);
    float r = length(p);
    vec2 fromSun = p - uSun;
    float s = length(fromSun);
    float px = 0.5 * (length(dFdx(p)) + length(dFdy(p))); // Degrees per pixel
    vec2 limb = p / max(r, 1e-5);
    float phi = atan(p.y, p.x);

    float earth = clamp((EARTH - r) / px + 0.5, 0.0, 1.0);
    float outside = 1.0 - earth;

    // --- Photosphere, with cloud tops that break the last sliver into beads.
    float peaks = 0.5 + 0.5 * sin(84.0 * phi + 5.0 * noise(vec3(limb * 11.0, 3.0)));
    float relief = 0.026 * uDiamond * peaks * (0.7 + 0.6 * noise(vec3(limb * 40.0, 6.0)));
    float inSun = (SUN - s) / px;
    float seen = sliver(inSun, (r - EARTH - relief) / px, dot(limb, fromSun) / max(s, 1e-5));
    float mu = sqrt(max(1.0 - (s * s) / (SUN * SUN), 0.0));
    float limbDark = 0.4 + 0.6 * mu; // Eddington
    // The disc stays low enough that its bloom does not hide the bite of Earth. Only
    // the last sliver burns brighter, and it is too thin to flood the view.
    float lastLight = 1.0 - smoothstep(0.0, 0.08, uSunFraction);
    vec3 photosphere = mix(vec3(1.0, 0.86, 0.66), vec3(1.0, 0.985, 0.95), smoothstep(0.40, 0.75, limbDark));
    vec3 light = photosphere * (mix(18.0, 44.0, lastLight) * limbDark * seen);

    // Faint lens veil. Earth cuts it off, so the dark limb shows against it.
    light += vec3(1.0, 0.95, 0.88) * 0.10 * smoothstep(0.0, 0.25, uSunFraction) * exp(-max(s - SUN, 0.0) / 0.22) * outside;

    // --- Corona of a quiet Sun, in three layers. All of it starts above the air, so no cool light falls on
    // the copper ring.
    float aboveAir = smoothstep(EARTH + 0.055 + px, EARTH + 0.100 + 1.5 * px, r);
    if (r < 9.5) {
      vec2 axes = vec2(dot(fromSun, uEquator), dot(fromSun, vec2(-uEquator.y, uEquator.x)));
      float height = max(s - SUN, 0.0);

      // 1. Inner arch: it hugs the air, brightest over the hidden limb of the Sun.
      // Everything that climbs from the Sun sways a little on its way up.
      float sway = 0.50 * (noise(vec3(axes * 0.62 + 5.3, 7.4)) - 0.5) + 0.20 * (noise(vec3(axes * 1.45 + 9.7, 3.6)) - 0.5);
      sway *= smoothstep(0.7, 2.8, s);
      float psi = atan(axes.y, axes.x);
      float silk = 0.72 + 0.56 * noise(lean(vec2(cos(psi + sway), sin(psi + sway))) * 7.0 + RISE * (0.6 * s) + 3.3);
      float inner = (0.62 * exp(-height / 0.30) + 0.20 * exp(-height / 0.95)) * silk;

      // Closed arches: a dipole field line keeps one value of 'shell', so thin crests of noise in it draw loops
      // that stand on the Sun at both ends. They fade out before they get thinner than a few pixels.
      float low = axes.x * axes.x / max(s * s, 1e-6); // Squared cosine of the solar latitude
      float shell = s / max(low, 0.04);
      float slope = sqrt(1.0 + 3.0 * (1.0 - low)) / max(low, 0.04); // How fast 'shell' changes, per degree
      float loops = 1.0 - abs(2.0 * noise(vec3(4.6 * shell, axes.x > 0.0 ? 3.0 : 14.0, 0.5 * s)) - 1.0);
      float strands = 1.0 - abs(2.0 * noise(vec3(11.0 * shell, axes.x > 0.0 ? 23.0 : 37.0, 0.7 * s)) - 1.0);
      float arches = (loops * loops * loops * (1.0 - smoothstep(0.16, 0.50, 4.6 * px * slope))
        + 0.55 * strands * strands * strands * (1.0 - smoothstep(0.16, 0.50, 11.0 * px * slope)))
        * smoothstep(0.10, 0.45, low) * (1.0 - smoothstep(1.7, 3.4, shell)) * exp(-height / 0.85);

      // 2. Helmet streamers: two on one side, a broad one with a shoulder on the other.
      float wings = 1.12 * streamer(axes, 0.20, 1.10, 9.0, -0.006, 3.0, px) + 0.66 * streamer(axes, -0.24, 0.92, 6.6, -0.012, 17.0, px)
        + 1.22 * streamer(axes, 3.03, 1.30, 9.2, 0.012, 29.0, px) + 0.52 * streamer(axes, 3.46, 0.90, 6.4, 0.014, 41.0, px);

      // 3. Polar brushes on lines that spread toward the equator as they climb, and the wide, faint outer veil.
      float root = psi + 0.34 * sin(2.0 * psi) * smoothstep(0.4, 3.6, s) + sway;
      vec3 stem = lean(vec2(cos(root), sin(root)));
      float comb = noise(stem * 13.0 + RISE * (0.45 * s) + 11.3);
      float hairs = noise(stem * 34.0 + RISE * (0.60 * s) + 29.4) - 0.5;
      hairs *= 1.0 - smoothstep(0.22, 0.55, 34.0 * px / max(s, 0.3));
      float brushes = pow(abs(sin(root)), 5.0) * (0.60 + 0.34 * smoothstep(0.10, 0.90, comb) + 0.40 * hairs) * bell(s, 1.30);
      float veil = exp(-length(axes * vec2(1.0, 1.7)) / 2.0);
      float outer = 1.02 * wings + 0.19 * brushes + 0.12 * veil + 0.22 * arches;

      // The dark-adapted eye keeps the outer layers when mid-totality hides the inner one. The flash dims them all.
      float reveal = mix(pow(uCorona, 0.6), 1.0, 0.85 * uDark) * (1.0 - 0.4 * uDiamond);
      float corona = outer * reveal + inner * clamp(uCorona + 0.35 * uDiamond, 0.0, 1.0);
      corona /= 1.0 + 0.55 * corona; // Holds back the roots, so the ring stays the brightest line.
      vec3 pearl = mix(vec3(0.760, 0.810, 0.900), vec3(1.0, 0.52, 0.22), min(uRing, 1.0) * exp(-max(r - EARTH - 0.055, 0.0) / 0.38));
      light += pearl * corona * aboveAir * (1.0 - smoothstep(5.0, 9.5, r));
      // Between the ring and the pearl light, the arch shines through the last of the air: pure copper.
      light += vec3(1.0, 0.36, 0.10) * 0.55 * corona * smoothstep(EARTH + 0.015, EARTH + 0.075, r) * (1.0 - aboveAir);
    }

    // --- Ring of every sunrise and sunset. The real shell is thinner than a pixel, so
    // each layer is a line with a small optical blur and the pixel's own width. All
    // layers stop at the limb, so Earth's disc stays black.
    float soft = 0.0050 * 0.0050 + 0.25 * px * px;
    float line = r - EARTH - 0.5 * px;
    float turn = 1.0 - cos(phi - uRingAngle);
    float arc = exp(-1.9 * turn);
    float tight = exp(-9.0 * turn);
    // Before second contact only the air near the Sun is lit: a crescent of about 135 deg.
    // The light then runs round the limb and closes the ring at the diamond.
    float crescent = pow(max(cos(phi - uRingAngle), 0.0), 3.0);
    float wrap = mix(crescent, 1.0, smoothstep(0.0, 0.75, uRing));
    float wake = min(uRing, 1.0) + 0.35 * max(uRing - 1.0, 0.0);
    // Display level of the ring: far limb, wide arc and peak at the hidden Sun.
    float level = wake * wrap * (mix(1.90, 1.55, uAsym) + mix(1.30, 1.75, uAsym) * arc + 0.6 * uAsym * tight);

    float drift = 0.012 * uTime;
    float decks = 0.55 * noise(vec3(limb * 5.0, drift)) + 0.30 * noise(vec3(limb * 13.0, 5.0 + 1.6 * drift))
      + 0.15 * noise(vec3(limb * 29.0, 9.0 + 2.2 * drift));
    float clear = smoothstep(0.27, 0.62, decks);
    float notch = 1.0 - 0.55 * smoothstep(0.60, 0.80, noise(vec3(limb * 10.0, 20.0 + drift)));
    // Storm towers stand up into the light and cut soft gaps in its lower layer. A gap of one or two pixels reads as
    // a tick mark where the ring runs along the pixel rows, so small gaps fade out on wide pixels.
    float towers = smoothstep(0.54, 0.84, noise(vec3(limb * 12.0 + 0.37, 33.4 + 0.8 * drift))) * (1.0 - smoothstep(0.24, 0.55, 12.0 * px));
    float turrets = smoothstep(0.54, 0.84, noise(vec3(limb * 27.0 + 0.41, 51.6 + drift))) * (1.0 - smoothstep(0.20, 0.42, 27.0 * px));
    float storm = 1.0 - (1.0 - 0.62 * towers) * (1.0 - 0.34 * turrets);

    // Deep crimson at the far limb and under cloud, then burnished copper, then gold-amber.
    float heat = clamp((level - 1.5) / 2.8, 0.0, 1.0) * mix(0.75, 1.0, clear);
    vec3 copper = mix(vec3(1.0, 0.120, 0.010), vec3(1.0, 0.290, 0.035), smoothstep(0.0, 0.5, heat));
    copper = mix(copper, vec3(1.0, 0.560, 0.130), smoothstep(0.45, 1.0, heat));
    vec3 ring = vec3(1.0, 0.075, 0.010) * 0.30 * mix(0.4, 1.0, clear) * notch * (1.0 - storm) * bell(line, sqrt(0.0035 * 0.0035 + soft));
    ring += copper * 0.85 * mix(0.62, 1.0, clear) * mix(0.75, 1.0, notch) * (1.10 - 0.80 * storm) * bell(line - 0.0065, sqrt(0.0035 * 0.0035 + soft));
    // A thin sheet of dust and haze above the storms: rose gold, and only a hair above the limb.
    ring += vec3(1.0, 0.340, 0.110) * 0.075 * (0.55 + 0.90 * noise(vec3(limb * 7.0, 71.0 + drift))) * bell(line - 0.0190, sqrt(0.0030 * 0.0030 + soft));
    // Ozone: a hair of blue at the top of the air. Wide pixels thin it out, so it never greys the copper.
    float hairline = sqrt(0.0025 * 0.0025 + 0.25 * px * px);
    ring += vec3(0.050, 0.350, 0.680) * (0.10 + 0.20 * arc * uAsym) * (0.0025 / hairline) * bell(r - EARTH - 0.034 - 0.5 * px, hairline);
    // Glow of the ring in the lens and the eye. It has a fixed angle, so the copper reads the same at every pixel size.
    ring += copper * 0.060 * exp(-max(r - EARTH, 0.0) / 0.15);
    light += ring * level * outside;

    // Twilight before second contact: a hairline along the limb that faces the Sun. It
    // starts at first contact, gets stronger as the Sun sinks and gives way to the ring.
    float sinking = clamp((0.85 - uSunFraction) / 0.80, 0.0, 1.0);
    float dusk = mix(0.35, 1.4, sinking) * (1.0 - smoothstep(0.94, 1.0, uSunFraction)) * (1.0 - smoothstep(0.0, 0.7, uRing));
    light += vec3(1.0, 0.42, 0.12) * dusk * crescent * mix(0.75, 1.0, clear)
      * bell(line, sqrt(0.0035 * 0.0035 + soft)) * outside;

    // --- Diamond ring: a point of sunlight and its small diffraction pattern.
    // It stands on the limb. Its glare frames the dark edge and does not cover it.
    vec2 q = p - (EARTH + 0.006 + 0.5 * px) * vec2(cos(uRingAngle), sin(uRingAngle));
    float d = length(q);
    // Wide phone pixels get a smaller and weaker core, or it hides the small Earth.
    float core = bell(d, sqrt(0.014 * 0.014 + min(0.50 * px * px, 0.0015 + 0.20 * px * px))) * clamp(1.3 - 5.0 * px, 0.75, 1.0);
    float halo = 2.0 / pow(1.0 + d * d / 0.0016, 1.5);
    vec3 spikes = vec3(0.0);
    for (int i = 0; i < 3; i++) {
      float k = float(i);
      float a = 0.30 + 1.0472 * k;
      vec2 axis = vec2(cos(a), sin(a));
      float x = dot(q, axis);
      float y = q.x * axis.y - q.y * axis.x;
      float len = (x > 0.0 ? 0.15 : 0.10) * (1.0 + 0.35 * sin(2.4 * k + 0.7));
      // Red light spreads a little wider than blue, so each ray starts white and ends in warm colour.
      spikes += bell(y, 0.005 + 0.40 * px) * exp(-abs(x) / (len * vec3(1.18, 1.0, 0.82)));
    }
    // The last beads of sunlight beside the diamond, in valleys between the cloud tops. They go out as the Sun does.
    float glints = 0.0;
    for (int i = 0; i < 6; i++) {
      float k = float(i);
      float offset = (k - 2.5) * 0.074 + 0.034 * sin(7.3 * k + 1.0);
      float at = uRingAngle + offset;
      vec2 bead = p - (EARTH + 0.004 + 0.5 * px) * vec2(cos(at), sin(at));
      glints += (0.55 + 0.45 * sin(4.1 * k + 0.6)) * bell(length(bead), 0.0045 + 0.36 * px) * exp(-offset * offset / (5.0 * uSunFraction + 1e-5));
    }
    float hair = pow(noise(vec3(q / max(d, 1e-4) * 15.0, 31.0)), 3.0) * exp(-d / 0.16);
    vec3 flash = vec3(1.0, 0.965, 0.90) * (86.0 * core + halo) + vec3(1.0, 0.90, 0.76) * (1.1 * spikes + 0.5 * hair)
      + vec3(1.0, 0.93, 0.80) * 7.0 * glints * (1.0 - smoothstep(0.007, 0.018, uSunFraction))
      + vec3(1.0, 0.80, 0.58) * 0.12 * exp(-d / 0.35);
    light += flash * pow(uDiamond, 1.5) * outside;
    light *= min(1.0, 86.0 / max(light.r, 1.0)); // The flash and the sliver together must not flood the bloom.

    // Everything ends well inside the patch, so its border never shows.
    light *= 1.0 - smoothstep(9.5, 13.0, r);
    light += vec3(0.0003, 0.0005, 0.0010) * earth; // #010204

    // --- The night side. The eye finds it only after second contact, so the disc is plain black in all sunlight.
    if (earth > 0.0 && uDark > 0.0) {
      float x = min(r / EARTH, 0.9995);
      float up = sqrt(1.0 - x * x);
      vec3 night = nightSide(vec3(limb * x, up), px / (EARTH * max(up, 0.25)), smoothstep(0.20, 0.85, uDark));
      // The last light that bends past the limb stains the cloud tops ruby, in a band that ends far from the centre.
      float inward = EARTH - r;
      float ruby = (0.110 * exp(-inward / 0.022) + 0.030 * exp(-inward / 0.065)) * (1.0 - smoothstep(0.16, 0.27, inward));
      night += vec3(1.0, 0.150, 0.045) * ruby * min(uRing, 1.0) * (0.45 + 0.75 * arc) * mix(0.45, 1.25, decks) * (1.0 - 0.5 * storm);
      light += night * earth * smoothstep(0.0, 0.25, uDark);
    }
    gl_FragColor = vec4(light / uExposure, max(earth, seen));
  }`;

/** Sun centre as degrees right and up from Earth, true to the angle on the sky. */
function sunOffset(state, target) {
  const depth = state.sunDir.dot(state.earthDir);
  target.set(state.sunDir.dot(state.skyRight) / depth, state.sunDir.dot(state.skyUp) / depth);
  const t = target.length();
  return target.multiplyScalar(t > 1e-9 ? Math.atan(t) / DEG / t : 1 / DEG);
}

export class EclipseSky {
  constructor({ scene, renderer, state }) {
    this.scene = scene;
    this.renderer = renderer;

    // The Sun travels west along the ecliptic, so the line back up its path is east.
    const start = sunOffset(new EclipseState({ t: 0 }), new Vector2());
    const path = start.sub(sunOffset(new EclipseState({ t: 0.3 }), new Vector2())).normalize();
    const east = new Vector3().addScaledVector(state.skyRight, path.x).addScaledVector(state.skyUp, path.y).normalize();
    const skyToWorld = equatorialToWorld(state.earthDir, east, EARTH_ECLIPTIC_LONGITUDE_DEG);

    this.milkyWay = new MilkyWay(skyToWorld);
    this.stars = new StarField(skyToWorld);

    const tilt = 7 * DEG; // Solar equator against the ecliptic.
    this.uniforms = {
      uTanHalf: { value: Math.tan(HALF_ANGLE_DEG * DEG) },
      uSun: { value: new Vector2() },
      uEquator: { value: path.clone().rotateAround(new Vector2(), tilt) },
      uExposure: { value: 1 }, uTime: { value: 0 }, uRing: { value: 0 }, uRingAngle: { value: 0 }, uAsym: { value: 0 },
      uCorona: { value: 0 }, uDiamond: { value: 0 }, uSunFraction: { value: 1 }, uDark: { value: 0 },
    };
    const size = 2 * DISTANCE * this.uniforms.uTanHalf.value;
    this.eclipse = new Mesh(
      new PlaneGeometry(size, size),
      new ShaderMaterial({
        name: 'Eclipse', vertexShader: VERTEX, fragmentShader: FRAGMENT, uniforms: this.uniforms,
        transparent: true, depthWrite: false, depthTest: true, toneMapped: false,
        blending: CustomBlending, blendEquation: AddEquation, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
      }),
    );
    this.eclipse.name = 'eclipse';
    this.eclipse.renderOrder = -8;

    this.group = new Group();
    this.group.name = 'sky';
    this.group.add(this.milkyWay.mesh, this.stars.points, this.eclipse);
    scene.add(this.group);

    this._size = new Vector2();
    this._basis = new Matrix4();
    this._back = new Vector3();
    this._onRestored = () => { this.milkyWay.baked = false; };
    renderer?.domElement.addEventListener('webglcontextrestored', this._onRestored);
  }

  async init() {
    this.milkyWay.bake(this.renderer);
  }

  update(dt, elapsed, state, camera) {
    if (!this.milkyWay.baked) this.milkyWay.bake(this.renderer);
    this.group.position.copy(camera.position);

    this._back.copy(state.earthDir).negate();
    this._basis.makeBasis(state.skyRight, state.skyUp, this._back);
    this.eclipse.quaternion.setFromRotationMatrix(this._basis);
    this.eclipse.position.copy(state.earthDir).multiplyScalar(DISTANCE);

    const u = this.uniforms;
    sunOffset(state, u.uSun.value);
    u.uExposure.value = state.exposure;
    u.uTime.value = elapsed;
    u.uRing.value = state.copperRingIntensity;
    u.uRingAngle.value = state.copperRingPeakAngle;
    u.uAsym.value = state.copperRingAsymmetry;
    u.uCorona.value = state.coronaIntensity;
    u.uDiamond.value = state.diamondRingIntensity;
    u.uSunFraction.value = state.sunFraction;
    u.uDark.value = state.darkAdaptation;

    this.renderer.getDrawingBufferSize(this._size);
    this.stars.update(state, this._size.y, this.renderer.getPixelRatio());
    const k = Math.min(1, Math.max(0, (state.darkAdaptation - 0.35) / 0.65));
    this.milkyWay.update(k * k * (3 - 2 * k), state);
  }

  dispose() {
    this.renderer?.domElement.removeEventListener('webglcontextrestored', this._onRestored);
    this.scene.remove(this.group);
    this.eclipse.geometry.dispose();
    this.eclipse.material.dispose();
    this.stars.dispose();
    this.milkyWay.dispose();
  }
}
