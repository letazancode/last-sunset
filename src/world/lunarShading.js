import { FrontSide, MeshLambertMaterial, ShaderChunk, Vector3, Vector4 } from 'three';
import { NEAR } from './terrainMath.js';
import { CONTACT_MAP, CRATER_MAP, NEAR_DX, NEAR_DZ, WIDE_MAP } from './worldBake.js';
import { HORIZON_RANGE, PRINT, SLOPE_RANGE, SUN_AZIMUTH, TILE } from './regolithTextures.js';

/**
 * One lighting model for ground, rocks and bootprints. It patches
 * MeshLambertMaterial and keeps every standard light and shadow chunk. Only the
 * reflectance function changes: Lommel-Seeliger with an opposition surge, and no
 * specular part at all.
 *
 * Ground shadows come from three places, never twice for the same caster:
 *   rocks near the visitor    the shadow map in main.js
 *   terrain at any distance   baked horizon maps, compared with the light angle
 *   grains, gravel, small pits  the horizon stored in each relief tile
 *
 * The eclipse is local. Earth's umbra climbs the relief, so each fragment has its own eclipse
 * time: the basin floor loses the Sun first and the highest summit keeps it longest. The
 * directional light in main.js is right for the rim (height 0). `umbraSweep` takes sunlight away
 * below the rim, and `summitLight` adds what a higher point still gets.
 *
 * Soft light has its own shade, because it is all that is left in totality. Hollows are baked
 * in the vertices, rocks shade the dust through the contact map, and gForm keeps the
 * direction of the soft light: it comes from the ring around Earth, not from the whole sky.
 *
 * The copper ring hangs where the Sun was, so the baked and micro shadows stay in totality.
 * They are softer and not fully dark, because the ring is 2 degrees wide.
 *
 * Totality has two lights. The ring gives burnished copper to what faces it. The rest of the sky gives
 * a cool slate light, so shadow is not just darker copper. splitTotality() sets the balance. Both are
 * exactly 0 in daylight.
 */

const f = (v) => {
  const s = String(v);
  return /[.e]/.test(s) ? s : `${s}.0`;
};

// Values that main.js light depends on. They match src/state/eclipseState.js.
const SUN_INTENSITY = 12;
const SUN_POWER = 1.15; // Sun fraction to light: limb darkening dims the crescent.
const CONTACT_T = 0.375;
// Least copper light times exposure in the umbra. The soft part keeps rock faces that turn from
// the ring above black. It follows gRing, so it comes in with no step. The direct part stays below
// its level at second contact (6.8), so it ends with no step.
const TWILIGHT_AMBIENT = 1.1;
const TWILIGHT_RING = 4.9;
// Sky light times exposure in totality. It keeps ground out of the ring's light readable, and cool.
const SKY_FILL = 1.15;

const vec4Of = (m) => new Vector4(m.minX, m.minZ, 1 / (m.maxX - m.minX), 1 / (m.maxZ - m.minZ));

export function createSharedUniforms() {
  return {
    tFine: { value: null },
    tMid: { value: null },
    tRock: { value: null },
    tMacro: { value: null },
    tHorNear: { value: null },
    tHorCrater: { value: null },
    tHorWide: { value: null },
    tContact: { value: null },
    // Texel centres of the near map sit on the grid vertices.
    uNearMap: {
      value: new Vector4(NEAR.minX - NEAR_DX / 2, NEAR.minZ - NEAR_DZ / 2, 1 / (NEAR.nx * NEAR_DX), 1 / (NEAR.nz * NEAR_DZ)),
    },
    uCraterMap: { value: vec4Of(CRATER_MAP) },
    uWideMap: { value: vec4Of(WIDE_MAP) },
    uContactMap: { value: vec4Of(CONTACT_MAP) },
    /** x tangent of the light angle, y penumbra half width, z strength of the shadow map (not read here), w Sun fraction. */
    uSun: { value: new Vector4(0.225, 0.005, 1, 1) },
    uSunDir: { value: new Vector3(0, 0.22, -0.97) },
    /** x eclipse time, y exposure, z eclipse time that one sweep length of height is worth, w second contact. */
    uEclipse: { value: new Vector4(0, 2.2, 0.036, CONTACT_T) },
    /** The copper ring: linear colour, soft light, its direct light, and all direct light at the rim. */
    uRingColor: { value: new Vector3(1, 0.2, 0.085) },
    uRingAmbient: { value: 0 },
    uRingDirect: { value: 0 },
    uDirectIntensity: { value: SUN_INTENSITY },
  };
}

export function updateSharedUniforms(u, state) {
  const d = state.directLightDir;
  u.uSunDir.value.copy(d);
  // The solar disc is 0.53 degrees wide. In totality the source is the whole ring.
  u.uSun.value.set(d.y / Math.hypot(d.x, d.z), 0.0048 + 0.055 * state.shadowSoftness ** 2, state.shadowStrength, state.sunFraction);
  u.uEclipse.value.set(state.t, state.exposure, state.umbraSweepSpanT ?? 0.036, CONTACT_T);
  const ring = state.copperAmbientColor;
  u.uRingColor.value.set(ring.r, ring.g, ring.b);
  u.uRingAmbient.value = state.copperAmbientIntensity;
  u.uDirectIntensity.value = state.directLightIntensity;
  // With no Sun left this equals uDirectIntensity exactly, so sunAtRim() is exactly 0 in totality.
  u.uRingDirect.value = Math.max(state.directLightIntensity - SUN_INTENSITY * state.sunFraction ** SUN_POWER, 0);
}

const SHADOW_BOX = /* glsl */ `
// 1 where the shadow map is valid, 0 outside its box.
float shadowBox() {
  #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
    vec3 c = vDirectionalShadowCoord[ 0 ].xyz / vDirectionalShadowCoord[ 0 ].w;
    vec3 e = min( c, 1.0 - c );
    float inside = min( e.x, min( e.y, e.z ) );
    return inside > 0.0 ? smoothstep( 0.0, 0.035, inside ) : 0.0;
  #else
    return 0.0;
  #endif
}
`;

const LIGHT_MODEL = /* glsl */ `
varying vec3 vW;
varying vec3 vWN;
uniform sampler2D tFine, tMid, tRock, tMacro, tHorNear, tHorCrater, tHorWide, tContact;
uniform vec4 uNearMap, uCraterMap, uWideMap, uContactMap, uSun;
uniform vec4 uEclipse;
uniform vec3 uSunDir, uRingColor;
uniform float uRingAmbient, uRingDirect, uDirectIntensity;

float gLit = 1.0;      // Baked and micro shadow on the direct light.
float gSunLit = 1.0;   // The same shadow at full strength, for light that comes only from the Sun.
float gSoft = 0.005;   // Penumbra half width here, as a tangent.
float gSun = 1.0;      // Visible Sun fraction here.
float gSunKeep = 1.0;  // Share of the rim's sunlight that is left here.
float gSunExtra = 0.0; // Sunlight here beyond the rim's, in light units.
float gRing = 0.0;     // The copper ring's share of the direct light here: 0 in sunlight, 1 in the umbra.
vec3 gUmbra = vec3( 1.0 ); // Filter on the directional light: Sun share dimmed, ring share kept.
float gCavity = 1.0;   // Occlusion of the soft light.
float gShadeCavity = 1.0; // Occlusion of shadeBounce() alone.
float gForm = 1.0;     // Direction of the soft light.
float gGlint = 0.0;
float gDustRim = 0.0;  // Forward scatter on backlit rock edges.
float gFacet = 0.0;    // Share of Lambert falloff. 0 on dust. Bare rock is solid, so its facets shade.
float gSurge = 0.55;   // Opposition surge. Porous dust has all of it, bare rock less.
vec3 gMacroN = vec3( 0.0, 1.0, 0.0 ); // Normal before grains, tread and breccia.
float gMacroLit = 1.0; // Baked terrain shadow alone, at full strength.
float gShade = 0.0;    // Terrain bounce that a face in shadow gets, as a share of the sunlight.
float gShadeKeep = 1.0; // Less where bounceLight() is already strong.
float gPit = 0.0;      // Share of the direct light that the wall of a bootprint takes away.
vec3 gFillN = vec3( 0.0, 1.0, 0.0 ); // Normal that the bounce light sees. A print keeps its full tread here.
float gNight = 0.0;    // gRing, and exactly 0 before the copper ring lights up, so daylight has no tint.
float gCool = 0.0;     // In totality: 1 where the ring does not reach, so the sky is the main light.

const float SLOPE = ${f(SLOPE_RANGE)};
const float HORIZON = ${f(HORIZON_RANGE)};
const float RING_EDGE = 0.55; // Strength of the bright line on a backlit crest in totality.
// Starlight, the Milky Way and faint earthshine: a cool slate light from the whole sky.
const vec3 SKY_COLOR = vec3( 0.44, 0.60, 0.92 );

// Unit vector, or \`fallback\` where \`v\` has no length or is not a number. A degenerate triangle has neither a normal
// nor a face, and one NaN pixel would spread through the bloom.
vec3 safeNorm( vec3 v, vec3 fallback ) {
  float l2 = dot( v, v );
  return l2 > 1e-10 ? v * inversesqrt( l2 ) : fallback;
}

// Light that a half-float buffer can hold, or none. NaN fails both tests.
vec3 finiteLight( vec3 c ) {
  float sum = c.r + c.g + c.b;
  return sum >= 0.0 && sum < 6.0e4 ? c : vec3( 0.0 );
}

float hash12( vec2 p ) {
  vec3 q = fract( vec3( p.xyx ) * 0.1031 );
  q += dot( q, q.yzx + 33.33 );
  return fract( ( q.x + q.y ) * q.z );
}

vec2 hash22( vec2 p ) {
  vec3 q = fract( vec3( p.xyx ) * vec3( 0.1031, 0.1030, 0.0973 ) );
  q += dot( q, q.yzx + 33.33 );
  return fract( ( q.xx + q.yz ) * q.zy );
}

float mapMask( vec4 map, vec2 p, float fade ) {
  vec2 uv = ( p - map.xy ) * map.zw;
  vec2 e = min( uv, 1.0 - uv ) / map.zw;
  return smoothstep( 0.0, fade, min( e.x, e.y ) );
}

// --- The umbra

// Metres above the rim, plus a slow outward sweep so the curtain also crosses level ground.
float sweepHeight( vec3 p ) {
  return p.y + 0.025 * max( 0.0, - p.z - 22.0 );
}

float localTime( float elevM ) {
  return uEclipse.x - clamp( elevM / 1600.0, -0.35, 1.15 ) * uEclipse.z;
}

// Visible Sun fraction at an eclipse time. A fit of solarFractionAt() within 2 percent. The
// 3/2 power is the true shape of a closing crescent, so the light has no step at contact.
float sunFractionAt( float t ) {
  float s = clamp( ( uEclipse.w - t ) / uEclipse.w, 0.0, 1.0 );
  return min( s * sqrt( s ) * ( 1.5846 + s * ( -0.3951 + s * ( 0.2632 - 0.4388 * s ) ) ), 1.0 );
}

float sunLightOf( float fraction ) {
  return ${f(SUN_INTENSITY)} * pow( fraction, ${f(SUN_POWER)} );
}

// Sunlight at the rim, without the copper ring.
float sunAtRim() { return max( uDirectIntensity - uRingDirect, 0.0 ); }

/** Call first: every shadow below reads gSoft. */
void umbraSweep() {
  gSun = sunFractionAt( localTime( sweepHeight( vW ) ) );
  float here = sunLightOf( gSun );
  float rim = sunLightOf( sunFractionAt( uEclipse.x ) );
  gSunKeep = min( here / max( rim, 1e-7 ), 1.0 );
  gSunExtra = max( here - rim, 0.0 );
  float ringHere = max( uRingDirect, ${f(TWILIGHT_RING)} / uEclipse.y );
  float ringPart = mix( ringHere, uRingDirect, gSunKeep );
  gRing = ringPart / max( ringPart + sunAtRim() * gSunKeep, 1e-7 );
  #if NUM_DIR_LIGHTS > 0
    // The state's ambient copper has 6 percent less green than its direct copper.
    vec3 ring = uRingColor * vec3( 1.0, 1.0 / 0.94, 1.0 ) * ringHere;
    vec3 ringShare = min( ring / max( directionalLights[ 0 ].color, vec3( 1e-7 ) ), 1.0 );
    gUmbra = mix( ringShare, vec3( 1.0 ), gSunKeep );
  #endif
  // A thin crescent is a narrow source, so edges sharpen until the curtain passes. Then the
  // light comes from the whole ring and they dissolve.
  float sharp = mix( 0.0014, 0.0048, sqrt( gSun ) );
  gSoft = mix( max( uSun.y, 0.03 ), sharp, smoothstep( 0.0, 0.012, gSun ) );
  gNight = gRing * smoothstep( 0.28, 0.33, uEclipse.x );
}

// Split the light of totality in two: copper where the ring shines, slate where it does not.
// \`ringLit\` is the ring's light on the large shape, \`basalt\` is 1 on the dark basin floor.
void splitTotality( vec3 n, float ringLit, float basalt ) {
  float facing = smoothstep( -0.10, 0.20, dot( n, uSunDir ) );
  gCool = gNight * clamp( 1.0 - ringLit * facing * ( 1.0 - 0.38 * basalt ), 0.0, 1.0 );
}

// The ring is deep red at its inner edge and amber outside. A face that turns to it sees all of it.
// A face that it only grazes gets the red part.
vec3 ringTint( float mu0 ) {
  return mix( vec3( 1.0 ), mix( vec3( 0.92, 0.66, 0.55 ), vec3( 1.12, 1.24, 1.12 ), smoothstep( 0.04, 0.55, mu0 ) ), gNight );
}

// Colour of the last sliver: only the dark, cool limb of the Sun is left. It is warmer than the
// true limb, because ACES pulls bright colours toward white.
vec3 sliverColor( float fraction ) {
  vec3 c = mix( vec3( 1.0, 0.385, 0.096 ), vec3( 1.0, 0.599, 0.358 ), smoothstep( 0.002, 0.05, fraction ) ); // 2700 K, 3900 K
  return mix( c, vec3( 1.0, 0.985, 0.955 ), smoothstep( 0.03, 0.066, fraction ) );
}

// Horizon tangent toward the Sun. x: ground and rocks, y: ground only.
vec2 horizonAt( vec2 p, out float nearMask ) {
  nearMask = mapMask( uNearMap, p, 5.0 );
  vec2 h = vec2( 0.0 );
  if ( nearMask < 1.0 ) {
    float c = mapMask( uCraterMap, p, 70.0 );
    if ( c < 1.0 ) h = textureLod( tHorWide, ( p - uWideMap.xy ) * uWideMap.zw, 0.0 ).xx;
    if ( c > 0.0 ) h = mix( h, textureLod( tHorCrater, ( p - uCraterMap.xy ) * uCraterMap.zw, 0.0 ).xx, c );
  }
  if ( nearMask > 0.0 ) h = mix( h, textureLod( tHorNear, ( p - uNearMap.xy ) * uNearMap.zw, 0.0 ).xy, nearMask );
  return h;
}

// Soft light on a slope, 1 on flat ground. Faces turned from Earth fall into umber, and
// faces turned to it catch the copper, so terraces and talus stay readable in totality.
float softForm( vec3 n ) {
  return clamp( 1.0 + 0.6 * ( dot( n, uSunDir ) - uSunDir.y ), 0.5, 1.35 );
}

float sunOver( float tangent, float horizon, float soft ) {
  return smoothstep( -soft, soft, tangent - horizon );
}

// Lommel-Seeliger: lunar dust has no Lambert falloff and no sheen.
vec3 lunarReflect( const in vec3 n, const in vec3 l, const in vec3 v, const in vec3 light, const in vec3 albedo ) {
  float mu0 = dot( n, l );
  if ( mu0 <= 0.0 ) return vec3( 0.0 );
  float mu = max( dot( n, v ), 0.0 );
  // With 0.52 both laws agree on a face that is turned to the Sun and to the eye.
  float falloff = mix( mu0 / ( mu0 + mu + 0.12 ), 0.52 * mu0, gFacet );
  float c = clamp( dot( l, v ), -1.0, 1.0 );
  float phase = acos( c );
  // Two parts, as Apollo measured: grains cover their own shadows within a few degrees of the point opposite the
  // Sun, and in the last degree light also adds up inside the dust.
  float open = tan( 0.5 * min( phase, 3.0 ) );
  float surge = 1.0 + gSurge * ( 1.0 / ( 1.0 + open / 0.042 ) + 0.3 / ( 1.0 + open / 0.007 ) );
  // Grains hide their own shadows less and less as the view turns toward the Sun.
  float broad = mix( 0.74, 0.94, smoothstep( -1.0, 0.4, c ) );
  // 0.64 matches Lambert at the 12 degree Sun that the exposure is set for.
  return light * albedo * ( 0.64 * RECIPROCAL_PI * falloff * broad * surge );
}

// Sunlight on ground that stands above the rim's shadow. The physical radiance times the exposure
// would clip to white, so a shoulder holds the display level below 2.15, where ACES still
// shows gold. The shoulder works on the light level only. Facets keep their full contrast.
vec3 summitLight( const in vec3 n, const in vec3 l, const in vec3 v, const in vec3 albedo ) {
  if ( gSunExtra <= 0.0 ) return vec3( 0.0 );
  const float BRIGHT = 0.018; // Reflectance of a highland face turned to the Sun.
  vec3 reflected = lunarReflect( n, l, v, vec3( gSunLit ), albedo ) / BRIGHT;
  float q = dot( reflected, vec3( 0.2126, 0.7152, 0.0722 ) );
  float q2 = q * q;
  float shape = 1.0 / sqrt( sqrt( 1.0 + q2 * q2 ) ); // Linear up to a bright face, 1 at most.
  // The dark-adapted eye lifts a small bright area more than the average exposure does.
  float lift = mix( 0.34, 0.88, smoothstep( uEclipse.w - 0.03, uEclipse.w + 0.012, uEclipse.x ) );
  float level = 2.15 * ( 1.0 - exp( - lift * gSunExtra * BRIGHT * uEclipse.y ) );
  return reflected * sliverColor( gSun ) * ( shape * level / uEclipse.y );
}

// Direct light under the copper ring. Its 2 degrees make a wide penumbra around the same horizon.
float ringOver( float horizon ) { return sunOver( uSun.x, horizon, gSoft + 0.07 ); }

// Forward scatter on an edge between the eye and the light. It draws a thin line along a crest.
float backlitEdge( vec3 n, vec3 toEye ) {
  return pow( 1.0 - clamp( dot( n, toEye ), 0.0, 1.0 ), 3.2 ) * pow( max( - dot( toEye, uSunDir ), 0.0 ), 3.0 );
}

// Light from sunlit terrain on ground and rock in shadow. It lifts them out of the black toe of
// ACES, and it comes from one side, so tread and breccia still show there. It ends with the Sun.
// \`mapLit\` is the shadow map. Grain shadows do not count: they belong to sunlit ground. The floor of a bootprint
// does: it is a hollow of its own, and its sunlit wall and the dust around it light it.
vec3 shadeBounce( const in vec3 n, float mapLit ) {
  vec2 h = normalize( uSunDir.xz );
  vec3 side = normalize( vec3( - h.x, 0.10, - h.y ) );
  vec3 key = normalize( vec3( - 0.6 * ( h.x + h.y ), 0.55, 0.6 * ( h.x - h.y ) ) );
  float q = 0.5 + 0.5 * dot( gMacroN, side );
  float e = 0.009 * q * q + 0.004 * ( 0.5 - 0.5 * gMacroN.y ) + gShade;
  e *= clamp( 1.0 + 2.2 * dot( n - gMacroN, key ), 0.3 + 0.3 * gPit, 2.2 );
  e *= 1.0 - gMacroLit * mapLit * ( 1.0 - gPit ) * smoothstep( -0.04, 0.04, dot( gMacroN, uSunDir ) );
  return sliverColor( gSun ) * ( sunAtRim() * gSunKeep * e * gShadeKeep );
}

// 1 in the cleft and on the rim around the visitor, 0 down in the gorge, in the basin and far away.
float cleftLight( float nearMask ) { return nearMask * smoothstep( -12.0, -4.0, vW.y ); }

#if NUM_DIR_LIGHTS > 0
// Sunlit slopes behind the visitor's side of the crater light the dark side. This is
// the only fill the far wall gets, and it is set above the physical value so that the
// wall stays readable against a black sky.
vec3 bounceLight( const in vec3 n, float share ) {
  // It comes from the side opposite the Sun.
  vec3 from = vec3( - normalize( uSunDir.xz ) * 0.907, 0.42 ).xzy;
  float w = clamp( dot( n, from ) * 0.72 + 0.28, 0.0, 1.0 );
  return directionalLights[ 0 ].color * gUmbra * ( 0.05 * share * w * w * ( 1.0 - 0.85 * gCool ) );
}
#endif
`;

const RE_OLD = 'reflectedLight.directDiffuse += irradiance * BRDF_Lambert( material.diffuseColor );';
const RE_NEW = `
  vec3 lightHere = directLight.color * gUmbra * gLit * ringTint( dotNL );
  reflectedLight.directDiffuse += lunarReflect( geometryNormal, directLight.direction, geometryViewDir, lightHere, material.diffuseColor );
  reflectedLight.directDiffuse += lightHere * ( gGlint * step( 0.0, dotNL ) );
  reflectedLight.directDiffuse += summitLight( geometryNormal, directLight.direction, geometryViewDir, material.diffuseColor );
  // Only where the edge itself is about level with the light, never deep on the dark side.
  // In totality the pearl light of the corona pales the copper there.
  vec3 rimLight = mix( lightHere, vec3( 1.0, 0.80, 0.62 ) * lightHere.r, 0.6 * gNight );
  reflectedLight.directDiffuse += rimLight * material.diffuseColor * ( RECIPROCAL_PI * gDustRim * smoothstep( -0.2, 0.05, dot( geometryNormal, directLight.direction ) ) );`;
const RI_OLD = 'reflectedLight.indirectDiffuse += irradiance * BRDF_Lambert( material.diffuseColor );';
// The fill light in main.js holds what sunlit ground sends back. It goes when the Sun goes.
const RI_NEW = `
  vec3 soft = max( irradiance - vec3( 0.0035, 0.0035, 0.0037 ) * ( sunAtRim() * ( 1.0 - gSunKeep ) ), 0.0 );
  // Ground that loses the Sun before the rim does is seen with an eye still set for sunlight, so
  // the copper light keeps a least display level. umbraSweep() does the same for the direct part.
  soft += uRingColor * ( max( ${f(TWILIGHT_AMBIENT)} / uEclipse.y - uRingAmbient, 0.0 ) * gRing );
  // Shadow has little copper, because the Moon has no air to scatter it. The sky fills it instead.
  soft *= 1.0 - 0.86 * gCool;
  soft += SKY_COLOR * ( ${f(SKY_FILL)} / uEclipse.y * gNight * mix( 0.12, 1.0, gCool ) );
  reflectedLight.indirectDiffuse += soft * ( gCavity * gForm ) * BRDF_Lambert( material.diffuseColor );`;

function swap(source, from, to) {
  if (!source.includes(from)) throw new Error(`Shader chunk changed: ${from}`);
  return source.replace(from, () => to);
}

/** The stock chunk with only its two reflectance lines changed. */
const LAMBERT_CHUNK = swap(swap(ShaderChunk.lights_lambert_pars_fragment, RE_OLD, RE_NEW), RI_OLD, RI_NEW);

/** Columns of the mirror across the Sun's azimuth, for x and z. */
const MIRROR = [-Math.cos(2 * SUN_AZIMUTH), -Math.sin(2 * SUN_AZIMUTH), -Math.sin(2 * SUN_AZIMUTH), Math.cos(2 * SUN_AZIMUTH)];

/** Relief tiles for flat ground. Shared by regolith, rock dust and bootprints. */
const RELIEF = /* glsl */ `
// Mirror across the azimuth that the tile horizons are baked for. It turns the tile lattice by 36 degrees
// and it is the only turn that keeps the horizons true. It is fixed: uSunDir would make the ground creep.
const mat2 MIRROR = mat2( ${MIRROR.join(', ')} );

// One copy of a tile. Odd copies are mirrored, and their slopes with them.
vec4 tileCopy( sampler2D t, vec2 uv, vec2 gx, vec2 gy, float i ) {
  // One return only: with an early one, Direct3D warns that the result may be uninitialized (X4000).
  vec4 c = vec4( 0.0 );
  vec2 shift = hash22( vec2( i, 7.0 ) );
  if ( mod( i, 2.0 ) < 0.5 ) {
    c = textureGrad( t, uv + shift, gx, gy );
  } else {
    c = textureGrad( t, MIRROR * uv + shift, MIRROR * gx, MIRROR * gy );
    c.xy = MIRROR * ( c.xy - 0.5 ) + 0.5;
  }
  return c;
}

// Two copies of a tile, mixed by a slow index. The tile never repeats in view, and no grain lines up.
vec4 untile( sampler2D t, vec2 uv, vec2 gx, vec2 gy, float k ) {
  float l = k * 5.0;
  float i = floor( l );
  return mix( tileCopy( t, uv, gx, gy, i ), tileCopy( t, uv, gx, gy, i + 1.0 ), smoothstep( 0.45, 0.55, l - i ) );
}

// A tile on a bank. Laid flat, it stretches by a third down a slope of 40 degrees and draws streaks there. So height
// adds to the coordinate that runs down the slope, and grains keep their shape. On level ground height is
// constant, so nothing shears. A bank that faces between the axes mixes both ways. Each sign turns only where its
// share is 0. \`lean\` is 0 on ground that keeps the flat tile.
vec4 bankTile( sampler2D t, vec3 w, vec3 gx, vec3 gy, float s, float k, vec2 slope, float lean ) {
  vec4 c = vec4( 0.0 );
  if ( lean < 1.0 ) c += untile( t, w.xz * s, gx.xz * s, gy.xz * s, k ) * ( 1.0 - lean );
  if ( lean > 0.0 ) {
    vec2 side = 0.55 * sign( slope ); // 0.36 keeps true length at 40 degrees. The rest eases the slant of the view: creep packs grains downhill.
    float alongX = smoothstep( 0.25, 0.75, slope.x * slope.x / max( dot( slope, slope ), 1e-6 ) );
    if ( alongX > 0.0 ) {
      vec3 d = vec3( 1.0, side.x, 0.0 );
      c += untile( t, vec2( dot( w, d ), w.z ) * s, vec2( dot( gx, d ), gx.z ) * s, vec2( dot( gy, d ), gy.z ) * s, k ) * ( lean * alongX );
    }
    if ( alongX < 1.0 ) {
      vec3 d = vec3( 0.0, side.y, 1.0 );
      c += untile( t, vec2( w.x, dot( w, d ) ) * s, vec2( gx.x, dot( gx, d ) ) * s, vec2( gy.x, dot( gy, d ) ) * s, k ) * ( lean * ( 1.0 - alongX ) );
    }
  }
  return c;
}

// Grains stand in front of their own shadows when the Sun is behind the eye. The dust then looks like pale, flat chalk.
float shadowsHidden( vec3 toEye ) { return 0.75 * smoothstep( 0.80, 0.995, dot( toEye, uSunDir ) ); }

struct Relief { vec2 slope; float lit; float cavity; };

// Rise of a slope toward the Sun, as a tangent. The light angle relative to it is uSun.x minus this.
float riseToSun( vec2 slope ) { return dot( slope, normalize( uSunDir.xz ) ); }

// Ease grain slopes that turn from the Sun, so none reaches the terminator of the surface that
// carries it. \`room\` is the Sun angle over that surface. The tile horizons draw the true shadows,
// and a second black from the normal would only speckle the dust.
vec2 settle( vec2 slope, float room ) {
  room = max( room, 0.02 );
  float rise = riseToSun( slope );
  float over = max( rise - 0.4 * room, 0.0 );
  float span = 0.45 * room;
  return slope + normalize( uSunDir.xz ) * ( span * ( 1.0 - exp( - over / span ) ) - over );
}

// \`tangent\` is the Sun angle relative to the surface that carries this layer. Where the Sun only
// grazes that surface, the grain shadows fade instead of merging into blots. Lit grains around a
// small shadow fill it a little.
// \`tone\` scales its darkening: large copies must not hide the shape of the land.
void addRelief( inout Relief r, vec4 t, float amount, float tone, float tangent, float footprint ) {
  float lod = max( 0.0, log2( max( footprint, 1.0 ) ) );
  float soft = gSoft + 0.04 + 0.05 * lod;
  float horizon = t.z * HORIZON * min( 1.0, amount ) * mix( 0.3, 1.0, smoothstep( -0.02, 0.2, tangent ) );
  float lit = sunOver( max( tangent, 0.03 ), horizon, soft );
  r.lit *= mix( 1.0, mix( 0.12, 1.0, lit ), min( 1.0, amount ) );
  r.slope += ( t.xy * 2.0 - 1.0 ) * SLOPE * amount;
  r.cavity *= mix( 1.0, t.w * 2.0, min( 1.0, amount * tone ) );
}

float footprintOf( vec2 gx, vec2 gy ) {
  return sqrt( length( gx ) * length( gy ) ) * 1024.0;
}

// Sun angle for a layer that lies on coarser relief. It follows only a part of that relief: at full
// strength every swell would switch the grain shadows on and off.
float tangentOn( vec2 relief, float tangent ) {
  return tangent - 0.35 * riseToSun( settle( relief, tangent ) );
}

// Self-similar relief: each tile hands over to a larger copy as distance grows.
Relief groundRelief( vec3 w, vec3 dx, vec3 dy, vec2 slope, float dist, float closeAmount ) {
  Relief r = Relief( vec2( 0.0 ), 1.0, 1.0 );
  vec2 p = w.xz;
  vec2 gx = dx.xz;
  vec2 gy = dy.xz;
  vec4 pick = texture2D( tMacro, p / 47.0 + 0.31 );
  float tangent = uSun.x - riseToSun( slope );

  // Banks from 23 to 35 degrees. Loose dust that steep creeps, and that wears its small swells down.
  float lean = smoothstep( 0.42, 0.70, length( slope ) );
  float w317 = smoothstep( 130.0, 520.0, dist ) * ( 1.0 - 0.5 * lean );
  // Close up, a share of the 61 m copy stays: it holds the worn craters one to eight metres wide.
  float remote = smoothstep( 30.0, 130.0, dist );
  float w60 = mix( 0.6, 1.0, remote ) * ( 1.0 - 0.55 * smoothstep( 900.0, 2000.0, dist ) ) * ( 1.0 - 0.5 * lean * remote );
  float w11 = 1.0 - smoothstep( 110.0, 230.0, dist );
  float w1 = ( 1.0 - smoothstep( 10.0, 22.0, dist ) ) * closeAmount * ( 1.0 - 0.35 * lean );

  if ( w317 > 0.0 ) {
    const float s = 1.0 / 317.0;
    addRelief( r, untile( tMid, p * s, gx * s, gy * s, texture2D( tMacro, p / 5300.0 + 0.7 ).y ), 0.8 * w317, 0.3, tangent, footprintOf( gx * s, gy * s ) );
  }
  if ( w60 > 0.0 ) {
    const float s = 1.0 / 61.0;
    // Its gravel would be half a metre wide here and lie on the dust like painted slabs, so a wider
    // filter takes it out close up and leaves the hollows.
    float blurred = 0.42 * ( 1.0 - remote );
    vec2 wx = gx * ( s * max( 1.0, blurred / max( length( gx ), 1e-6 ) ) );
    vec2 wy = gy * ( s * max( 1.0, blurred / max( length( gy ), 1e-6 ) ) );
    addRelief( r, untile( tMid, p * s + 0.4, wx, wy, texture2D( tMacro, p / 1900.0 ).z ), 0.8 * w60, 0.4, tangentOn( r.slope, tangent ), footprintOf( wx, wy ) );
  }
  if ( w11 > 0.0 ) {
    const float s = 1.0 / ${f(TILE.mid)};
    addRelief( r, bankTile( tMid, w, dx, dy, s, pick.y, slope, lean ), 0.62 * w11, 1.2, tangentOn( r.slope, tangent ), footprintOf( gx * s, gy * s ) );
  }
  if ( w1 > 0.0 ) {
    const float s = 1.0 / ${f(TILE.fine)};
    float k = texture2D( tMacro, p / 9.7 ).x;
    addRelief( r, bankTile( tFine, w, dx, dy, s, k, slope, lean ), w1 * mix( 0.7, 1.0, pick.x ), 1.0, tangentOn( r.slope, tangent ), footprintOf( gx * s, gy * s ) );
  }
  // Within a few steps a copy of the powder tile, 0.29 m wide, adds grains of a millimetre. Else a 4K view would
  // show its texels as a soft blur.
  // Pressed dust keeps most of this grain.
  float w03 = ( 1.0 - smoothstep( 2.8, 6.0, dist ) ) * max( closeAmount, 0.6 ) * ( 1.0 - lean );
  if ( w03 > 0.0 ) {
    const float s = 1.0 / 0.29;
    addRelief( r, untile( tFine, p * s + 0.43, gx * s, gy * s, pick.w ), 0.5 * w03, 1.0, tangentOn( r.slope, tangent ), footprintOf( gx * s, gy * s ) );
  }
  r.slope = settle( r.slope, tangent );
  return r;
}

// Breccia on three world planes. \`bump\` is the gradient of its relief in world axes.
struct Breccia { vec4 tile; vec3 bump; };

Breccia breccia( vec3 p, vec3 gx, vec3 gy, vec3 n, float grain ) {
  vec3 w = pow( abs( n ), vec3( 4.0 ) );
  w /= w.x + w.y + w.z + 1e-5;
  p *= grain;
  gx *= grain;
  gy *= grain;
  vec4 x = textureGrad( tRock, p.zy, gx.zy, gy.zy );
  vec4 y = textureGrad( tRock, p.xz + 0.37, gx.xz, gy.xz );
  vec4 z = textureGrad( tRock, p.xy + 0.71, gx.xy, gy.xy );
  vec3 bump = vec3( 0.0, x.y * 2.0 - 1.0, x.x * 2.0 - 1.0 ) * w.x
    + vec3( y.x * 2.0 - 1.0, 0.0, y.y * 2.0 - 1.0 ) * w.y
    + vec3( z.x * 2.0 - 1.0, z.y * 2.0 - 1.0, 0.0 ) * w.z;
  return Breccia( x * w.x + y * w.y + z * w.z, bump * SLOPE );
}

// Breccia whose tile never repeats: two copies, each shifted by its own step, mixed by a slow index. \`k\` comes from
// brecciaPhase(). Most of the rock needs one copy only.
Breccia brecciaMix( vec3 p, vec3 gx, vec3 gy, vec3 n, float grain, float k ) {
  const vec3 STEP = vec3( 0.377, 0.619, 0.241 ); // In tiles.
  float l = k * 7.0;
  float i = floor( l );
  float next = smoothstep( 0.38, 0.62, l - i );
  Breccia b = Breccia( vec4( 0.0 ), vec3( 0.0 ) );
  if ( next < 1.0 ) {
    Breccia a = breccia( p + STEP * ( i / grain ), gx, gy, n, grain );
    b.tile += a.tile * ( 1.0 - next );
    b.bump += a.bump * ( 1.0 - next );
  }
  if ( next > 0.0 ) {
    Breccia a = breccia( p + STEP * ( ( i + 1.0 ) / grain ), gx, gy, n, grain );
    b.tile += a.tile * next;
    b.bump += a.bump * next;
  }
  return b;
}

// Slow index for brecciaMix(): it changes about once a metre, in every direction.
float brecciaPhase( vec3 p ) { return texture2D( tMacro, vec2( p.x - 0.8 * p.z, 1.3 * p.y + 0.6 * p.x + 0.5 * p.z ) / 8.3 ).y; }

vec3 bumped( vec3 n, vec3 bump ) { return safeNorm( n - ( bump - n * dot( bump, n ) ), n ); }

// Rock of a steep wall. The small tile alone blurs to flat clay beyond about 25 m, so larger copies
// take over with distance: ledges a metre thick, then beds of five metres with blocks between them.
// \`tone\` and \`hollow\` are offsets from neutral. \`wall\` is 0 on ground below 24 degrees, where only
// the small tile is left.
struct Crag { vec3 bump; float tone; float hollow; };

void addCrag( inout Crag c, vec3 p, vec3 gx, vec3 gy, vec3 n, float grain, float k, float amount ) {
  if ( amount <= 0.0 ) return;
  Breccia b = brecciaMix( p, gx, gy, n, grain, k );
  c.bump += b.bump * amount;
  c.tone += ( b.tile.w - 0.5 ) * amount;
  c.hollow += ( b.tile.z - 0.5 ) * amount;
}

// Beds of basalt: thin layers that dip gently across the basin and the gorge, so both walls of the gorge
// show the same ones. They follow world height, so they cross a cliff and never run down it.
// \`size\` is the height of one tile in metres. It holds beds from size / 13 to size / 70.
const vec3 BEDDING = vec3( 0.13, 0.98, -0.17 );

void addBeds( inout Crag c, vec3 p, vec3 gx, vec3 gy, float warp, float size, float amount ) {
  if ( amount <= 0.0 ) return;
  const vec2 STRIKE = vec2( 0.79, 0.61 );
  vec2 uv = vec2( dot( p, BEDDING ) + warp, dot( p.xz, STRIKE ) * 0.11 ) / size;
  vec2 dx = vec2( dot( gx, BEDDING ), dot( gx.xz, STRIKE ) * 0.11 ) / size;
  vec2 dy = vec2( dot( gy, BEDDING ), dot( gy.xz, STRIKE ) * 0.11 ) / size;
  float rise = max( 0.0035, 0.5 * ( abs( dx.x ) + abs( dy.x ) ) );
  float low = textureGrad( tMacro, uv, dx, dy ).z;
  float high = textureGrad( tMacro, uv + vec2( rise, 0.0 ), dx, dy ).z;
  // Hard beds stand out as ledges. Soft beds weather back into dark partings.
  float hard = smoothstep( 0.40, 0.58, low );
  float step2 = smoothstep( 0.40, 0.58, high ) - hard;
  c.bump += BEDDING * ( clamp( step2 * 0.012 / rise, -1.0, 1.0 ) * 0.7 * amount );
  c.tone += 0.22 * ( hard - 0.5 ) * amount;
  c.hollow -= 0.07 * ( 1.0 - smoothstep( 0.30, 0.42, low ) ) * amount;
}

// Where a smooth normal leaves the drawn face, the face picks the texture plane, so no tile can smear
// along it: the lip of the gorge has level triangles with steep vertex normals.
vec3 projectionNormal( vec3 n, vec3 gx, vec3 gy ) {
  vec3 face = safeNorm( cross( gx, gy ), n );
  face *= sign( dot( face, n ) + 1e-5 );
  return mix( n, face, smoothstep( 0.03, 0.2, 1.0 - dot( n, face ) ) );
}

Crag cragRelief( vec3 p, vec3 gx, vec3 gy, vec3 n, float wall, float beds, float dist ) {
  Crag c = Crag( vec3( 0.0 ), 0.0, 0.0 );
  float far = wall * smoothstep( 45.0, 115.0, dist );
  float mid = wall * smoothstep( 7.0, 24.0, dist ) * ( 1.0 - 0.45 * far );
  addCrag( c, p, gx, gy, n, ${f(1 / TILE.rock)}, brecciaPhase( p ), 1.0 - wall * smoothstep( 24.0, 60.0, dist ) );
  if ( mid > 0.0 ) {
    // Shifted copies, as in untile(), so the ledges do not repeat up the wall.
    float l = texture2D( tMacro, vec2( p.x - p.z, 1.3 * p.y + p.x ) / 53.0 ).y * 5.0;
    float i = floor( l );
    float next = smoothstep( 0.4, 0.6, l - i );
    const vec3 SHIFT = vec3( 3.17, 5.71, 7.43 );
    addCrag( c, p + SHIFT * i, gx, gy, n, 1.0 / 9.5, 0.0, 1.35 * mid * ( 1.0 - next ) );
    addCrag( c, p + SHIFT * ( i + 1.0 ), gx, gy, n, 1.0 / 9.5, 0.0, 1.35 * mid * next );
    addCrag( c, p + vec3( 17.3, 6.4, 17.3 ), gx, gy, n, 1.0 / 43.0, 0.0, 1.35 * far * ( 1.0 - 0.6 * smoothstep( 500.0, 1500.0, dist ) ) );
    addCrag( c, p + vec3( 61.0, 23.0, 47.0 ), gx, gy, n, 1.0 / 230.0, 0.0, 1.2 * wall * smoothstep( 400.0, 1300.0, dist ) );
  }
  if ( beds > 0.0 ) {
    // Metres. Beds sag and pinch a little along the cliff.
    float warp = 1.6 * ( texture2D( tMacro, vec2( p.x - p.z, p.x + p.z ) / 140.0 + 0.4 ).x - 0.5 );
    float remote = smoothstep( 220.0, 800.0, dist );
    addBeds( c, p, gx, gy, warp, 9.0, beds * ( 1.0 - smoothstep( 16.0, 55.0, dist ) ) );
    addBeds( c, p, gx, gy, warp, 38.0, beds * smoothstep( 9.0, 40.0, dist ) * ( 1.0 - remote ) );
    addBeds( c, p, gx, gy, 6.0 * warp, 700.0, beds * remote );
  }
  return c;
}

// Streaks down the fall line, 4 to 9 m wide. High where dusty rubble runs between the outcrops.
float talusStreak( vec3 p, vec3 n ) {
  const vec2 SIZE = vec2( 38.0, 110.0 );
  float alongX = texture2D( tMacro, p.xy / SIZE ).w;
  float alongZ = texture2D( tMacro, p.zy / SIZE ).w;
  return mix( alongX, alongZ, n.x * n.x / ( n.x * n.x + n.z * n.z + 1e-5 ) );
}

// Kinds of ground. x: dark mare basalt on the basin floor, y: pale highland rock and fresh scarps.
vec2 terrane( vec3 p, float upright ) {
  float ragged = 90.0 * ( texture2D( tMacro, p.xz / 2600.0 + 0.23 ).y - 0.5 );
  float mare = 1.0 - smoothstep( -260.0, -170.0, p.y + ragged );
  // The change to pale scarps is slow. A narrow band here turned the faint swells of a 36 degree slope into dark ripples.
  float high = max( smoothstep( 60.0, 150.0, p.y + ragged ), 1.0 - smoothstep( 0.66, 0.99, upright ) );
  return vec2( mare, high );
}

// Linear albedo. Mature dust is 0.072 to 0.138, mare 0.072 to 0.092, highland 0.125 to 0.165.
vec3 regolithAlbedo( vec2 p, float shift, float cavity, vec2 kind ) {
  float broad = texture2D( tMacro, p / ${f(TILE.macro)} ).x - 0.5;
  float patches = texture2D( tMacro, p / 7.1 + 0.17 ).w - 0.5;
  float wide = texture2D( tMacro, p / 940.0 + 0.6 ).y - 0.5;
  float a = 0.106 + 0.03 * broad + 0.016 * patches + 0.022 * wide + 0.032 * shift;
  a = clamp( a, 0.072, 0.138 );
  float k = ( a - 0.072 ) / 0.066;
  a = mix( mix( a, 0.072 + 0.02 * k, kind.x ), 0.125 + 0.04 * k, kind.y );
  a *= mix( 1.0, clamp( cavity, 0.6, 1.35 ), 0.55 );
  return a * mix( vec3( 1.035, 1.0, 0.972 ), vec3( 1.0, 1.0, 0.99 ), clamp( 0.5 + shift, 0.0, 1.0 ) );
}
`;

const GLINT = /* glsl */ `
// Glass spherules: rare facets that mirror the Sun. Cells follow the pixel size.
float glassGlint( vec2 p, vec3 n, vec3 v, float dist ) {
  if ( uSun.w <= 0.0 || dist > 45.0 ) return 0.0;
  float cell = 0.0032 * exp2( ceil( log2( max( 1.0, dist * 0.42 ) ) ) );
  vec2 id = floor( p / cell );
  vec2 h = hash22( id );
  if ( h.x > 0.16 ) return 0.0;
  vec2 d = p / cell - id - 0.5 - ( hash22( id + 91.7 ) - 0.5 ) * 0.5;
  float spot = smoothstep( 0.3, 0.1, dot( d, d ) * 2.2 );
  vec2 tilt = ( hash22( id + 17.3 ) - 0.5 ) * 2.6;
  vec3 facet = safeNorm( n + vec3( tilt.x, 0.0, tilt.y ), n );
  float m = dot( facet, safeNorm( uSunDir + v, n ) );
  float flash = smoothstep( 0.9955, 0.9995, m );
  // A few beads act as small lenses and send the light straight back, so they wink near the visitor's own shadow.
  flash = max( flash, 0.5 * step( h.x, 0.05 ) * smoothstep( 0.93, 0.999, dot( v, uSunDir ) ) );
  return spot * flash * ( 0.015 + 0.07 * h.y * h.y ) * ( 1.0 - smoothstep( 25.0, 45.0, dist ) ) * uSun.w;
}
`;

const VERTEX_WORLD = /* glsl */ `
  {
    vec4 wp = vec4( transformed, 1.0 );
    #ifdef USE_INSTANCING
      wp = instanceMatrix * wp;
    #endif
    wp = modelMatrix * wp;
    vW = wp.xyz;
    vWN = transformNormalByInverseViewMatrix( transformedNormal, viewMatrix );
    EXTRA
  }
`;

/** Build a Lambert material around the shared lunar light model. */
function lunarMaterial({ key, uniforms, params, vertexPars = '', vertexMain = '', pars, main, defines }) {
  const material = new MeshLambertMaterial({ color: 0xffffff, shadowSide: FrontSide, ...params });
  if (defines) material.defines = { ...material.defines, ...defines };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    let v = shader.vertexShader;
    v = swap(v, '#include <common>', `#include <common>\nvarying vec3 vW;\nvarying vec3 vWN;\n${vertexPars}`);
    v = swap(v, '#include <worldpos_vertex>', `#include <worldpos_vertex>\n${VERTEX_WORLD.replace('EXTRA', vertexMain)}`);
    shader.vertexShader = v;

    let s = shader.fragmentShader;
    s = swap(s, '#include <lights_lambert_pars_fragment>', `${LIGHT_MODEL}\n${LAMBERT_CHUNK}`);
    // SHADOW_BOX reads a varying from the shadow chunk, so it goes after it.
    s = swap(s, '#include <shadowmap_pars_fragment>', `#include <shadowmap_pars_fragment>\n${SHADOW_BOX}\n${RELIEF}\n${GLINT}\n${pars}`);
    s = swap(s, '#include <normal_fragment_maps>', main);
    s = swap(s, '#include <lights_fragment_end>', `#include <lights_fragment_end>
      #if NUM_DIR_LIGHTS > 0
        // directLight still holds the one directional light, after its shadow map.
        float mapLit = directLight.color.r / max( directionalLights[ 0 ].color.r, 1e-7 );
        reflectedLight.indirectDiffuse += ( bounceLight( worldN, gBounce ) * gCavity + shadeBounce( gFillN, mapLit ) * gShadeCavity ) * BRDF_Lambert( material.diffuseColor );
      #endif
      reflectedLight.directDiffuse = finiteLight( reflectedLight.directDiffuse );
      reflectedLight.indirectDiffuse = finiteLight( reflectedLight.indirectDiffuse );`);
    shader.fragmentShader = s;
  };
  material.customProgramCacheKey = () => `lunar-${key}`;
  return material;
}

// --- Ground

const GROUND_PARS = /* glsl */ `
varying vec4 vAux;
float gBounce = 0.0;
#ifdef BOOTPRINT
  uniform sampler2D tPrint;
  varying vec4 vPrint; // uv, cos and sin of the heading
  const vec2 PRINT_TO_UV = vec2( ${f(1 / (PRINT.width * PRINT.variants))}, ${f(1 / PRINT.length)} );
  float printHeight( vec2 uv, float lod ) { return ( textureLod( tPrint, uv, lod ).z - 0.65 ) * ${f(PRINT.depth)}; }
#endif
`;

const GROUND_MAIN = /* glsl */ `
  umbraSweep();
  vec3 worldN = safeNorm( vWN, vec3( 0.0, 1.0, 0.0 ) );
  gMacroN = worldN;
  float viewDist = length( vViewPosition );
  vec3 toEye = safeNorm( cameraPosition - vW, worldN );
  vec2 macroSlope = - worldN.xz / max( worldN.y, 0.2 );
  float closeAmount = 1.0;
  vec3 dpx = dFdx( vW );
  vec3 dpy = dFdy( vW );

  #ifdef BOOTPRINT
    vec4 print = texture2D( tPrint, vPrint.xy );
    if ( print.w < 0.004 ) discard;
    float pressure = vAux.x;                   // 0.5 is a light step, 0.92 a heavy one.
    float deep = 0.25 + 0.9 * pressure;        // Scale of the relief.
    float inside = smoothstep( 0.62, 0.26, print.z ) * pressure;
    // Pressed dust is smooth, and the dust on the collar is freshly turned and loose.
    closeAmount = 1.0 - 0.72 * inside - 0.5 * smoothstep( 0.67, 0.74, print.z ) * print.w;
  #endif

  Relief relief = groundRelief( vW, dpx, dpy, macroSlope, viewDist, closeAmount );
  float steepRock = 0.0;
  vec3 wallN = worldN;

  float bare = smoothstep( 0.3, 0.62, vAux.x + 0.45 * ( texture2D( tMacro, vW.xz / 3.3 ).z - 0.5 ) - 0.5 * ( relief.cavity - 1.0 ) );
  #ifdef BOOTPRINT
    bare = 0.0;
  #else
    if ( vAux.x < 0.02 ) bare = 0.0;
    // Dust stays on a slope up to its angle of repose. Rock shows through on steeper ground.
    bare *= mix( 0.22, 1.0, smoothstep( 0.93, 0.8, worldN.y ) );
    // Nothing loose holds on a steeper slope, whatever the map of outcrops says. The dust tiles lie
    // flat and would smear down it, so bedrock on three planes takes over: from 28 to 46 degrees far
    // away, from 36 to 53 degrees near by, where banks of dust rest against the walls of the cleft.
    float repose = mix( 0.81, 0.88, smoothstep( 60.0, 200.0, viewDist ) );
    steepRock = smoothstep( repose, repose - 0.18, gMacroN.y + 0.03 * texture2D( tMacro, vW.xz / 5.3 ).x );
    bare = max( bare, steepRock );
  #endif

  float boxMask = shadowBox();
  float nearMask;
  vec2 horizon = horizonAt( vW.xz, nearMask );
  float ridge = mix( horizon.x, horizon.y, boxMask * nearMask );
  gMacroLit = sunOver( uSun.x, ridge, gSoft + 0.03 * boxMask * nearMask ); // As wide as the 0.25 m map can draw. Sharper, a small swell drew a dark slab.
  // A near cliff seen edge-on at its own shadow edge belongs to the dark side. So does a bank that the
  // Sun only skims: lit grains there would join into one bright streak along the fold.
  float eyeward = dot( gMacroN, toEye );
  float sunward = dot( gMacroN, uSunDir );
  float edgeOn = ( 1.0 - smoothstep( 0.25, 0.45, gMacroN.y ) )
    * ( 1.0 - smoothstep( 0.16, 0.30, eyeward ) ) * ( 1.0 - smoothstep( 0.20, 0.32, sunward ) );
  float skimmed = ( 1.0 - smoothstep( 0.95, 0.98, gMacroN.y ) )
    * ( 1.0 - smoothstep( 0.10, 0.20, eyeward ) ) * ( 1.0 - smoothstep( 0.07, 0.14, sunward ) );
  gMacroLit *= 1.0 - nearMask * max( edgeOn, skimmed );
  float microLit = mix( relief.lit, 1.0, shadowsHidden( toEye ) );
  vec2 slope = macroSlope + relief.slope;
  vec2 fillSlope = slope;

  #ifdef BOOTPRINT
    // Print frame: x right, y toward the toe. Toe points along ( sin, -cos ).
    vec2 right = vPrint.zw;
    vec2 ahead = vec2( vPrint.w, - vPrint.z );
    vec2 ps = ( print.xy * 2.0 - 1.0 ) * ${f(PRINT.slope)};
    vec2 printSlope = right * ps.x + ahead * ps.y;
    vec2 toSun = normalize( uSunDir.xz );
    vec2 step2 = vec2( dot( toSun, right ), dot( toSun, ahead ) ) * PRINT_TO_UV;
    // March to the Sun in growing steps, over the whole reach of a low Sun. Each step reads a mip as wide as its own
    // penumbra. The height has 8 bits, so sharp texels close by would speckle the collar.
    float texel = log2( max( sqrt( length( dpx ) * length( dpy ) ) * ${f(PRINT.texW / PRINT.width)}, 1.0 ) );
    float h0 = printHeight( vPrint.xy, max( texel, 1.0 ) );
    float block = - 1.0;
    float d = 0.0045;
    for ( int i = 0; i < 14; i ++ ) {
      float lod = max( texel, clamp( log2( d * 150.0 ), 1.0, 2.0 ) );
      block = max( block, deep * ( printHeight( vPrint.xy + step2 * d, lod ) - h0 ) / d );
      d *= 1.26;
    }
    float room = uSun.x - riseToSun( macroSlope );
    float printLit = sunOver( room, block, gSoft + 0.045 );
    gPit = 1.0 - printLit;
    microLit = mix( microLit, 1.0, 0.7 * inside ) * printLit;
    fillSlope += printSlope * ( 0.6 * deep ); // The walls are closer to one another than to the light, so they share it.
    // The march draws the shadow of the wall and of the collar. A second one from the normal would cut a black ring.
    slope = macroSlope + settle( relief.slope + printSlope * deep, room );
    // Soft light reaches most of so shallow a hollow. Only the grooves stay a little darker.
    relief.cavity *= mix( 1.0, 0.86 + 0.16 * smoothstep( 0.08, 0.42, print.z ), inside );
  #endif

  // Layers show on far scarps, where slides cut the wall.
  float shift = vAux.y * 2.0 - 1.0;
  float scarp = smoothstep( 0.62, 1.0, length( macroSlope ) ) * smoothstep( 90.0, 240.0, viewDist );
  if ( scarp > 0.0 ) shift += scarp * 1.5 * ( textureLod( tMacro, vec2( vW.y / 170.0, ( vW.x + vW.z ) / 1700.0 ), 1.5 ).z - 0.5 );
  vec2 kind = terrane( vW, gMacroN.y );
  vec3 albedo = regolithAlbedo( vW.xz, shift, relief.cavity, kind );
  #ifdef BOOTPRINT
    albedo *= mix( 1.0, 0.95, inside );
  #endif

  if ( bare > 0.0 ) {
    float wall = smoothstep( 0.915, 0.86, worldN.y ); // From 24 to 31 degrees.
    float beds = steepRock * smoothstep( 0.84, 0.58, gMacroN.y ); // Rubble hides them on the gentler slopes.
    Crag crag = cragRelief( vW, dpx, dpy, projectionNormal( worldN, dpx, dpy ), wall, beds, viewDist );
    float tone = clamp( 0.5 + crag.tone * ( 1.0 + 0.5 * wall ), 0.05 * wall, 1.0 );
    float streak = 0.5;
    float rock = bare;
    if ( wall > 0.0 ) {
      // Rubble keeps the relief and shadows of the dust. Cliffs are too steep to hold it.
      streak = talusStreak( vW, worldN );
      float rubble = smoothstep( 0.43, 0.58, streak + 0.5 * ( 0.5 - tone ) ) * smoothstep( 0.68, 0.82, worldN.y );
      rock = max( rock * ( 1.0 - 0.85 * wall * rubble ), steepRock );
    }
    vec3 rockN = bumped( worldN, crag.bump );
    vec2 rockSlope = - rockN.xz / max( rockN.y, 0.2 ) - macroSlope;
    // Blocks of a wall are large enough to turn a dark side to the visitor.
    // Where the Sun only grazes the whole wall, that would break it into black and white speckle.
    float raking = smoothstep( 0.05, 0.35, dot( gMacroN, uSunDir ) );
    rockSlope = mix( settle( rockSlope, uSun.x - riseToSun( macroSlope ) ), rockSlope, wall * mix( 0.15, 0.45, raking ) );
    slope = mix( slope, macroSlope + rockSlope, rock );
    // A slope cannot hold the relief of a near vertical wall: it would keep the cracks that run down
    // and lose every ledge that runs across.
    wallN = bumped( worldN, crag.bump * mix( 0.4, 0.8, raking ) );
    microLit = mix( microLit, 1.0, rock );
    relief.cavity = mix( relief.cavity, clamp( 1.0 + 2.0 * crag.hollow, 0.0, 2.0 ), rock );
    albedo = mix( albedo, vec3( 0.112, 0.107, 0.1 ) * ( ( 1.0 + 0.3 * kind.y ) * ( 0.45 + 1.1 * tone ) ), rock );
    albedo *= 1.0 + mix( 1.3, 0.35, steepRock ) * wall * bare * ( streak - 0.5 );
  }

  gSunLit = gMacroLit * microLit;
  float ringLit = ringOver( ridge );
  gLit = mix( gSunLit, mix( mix( 0.24, 0.05, gNight ), 1.0, ringLit * mix( mix( 0.55, 0.4, gNight ), 1.0, microLit ) ), gRing );
  float contactTex = texture2D( tContact, ( vW.xz - uContactMap.xy ) * uContactMap.zw ).x;
  gCavity = clamp( relief.cavity * relief.cavity, 0.24, 1.25 ) * vAux.z * contactTex;
  // The floor keeps deep hollows readable. Contact stays outside it, so rocks keep a dark seam.
  gShadeCavity = max( clamp( relief.cavity * relief.cavity, 0.24, 1.25 ) * vAux.z, 0.6 ) * contactTex;
  gBounce = vAux.w;
  // The far wall has its own fill in bounceLight().
  gShade = mix( 0.012, 0.022, smoothstep( 0.75, 0.95, gMacroN.y ) );
  // A bank in the cleft is as steep as a gorge wall, but the sunlit walls stand close around it.
  gShade = max( gShade, 0.0158 * smoothstep( 0.55, 0.70, gMacroN.y ) * cleftLight( nearMask ) );
  gShadeKeep = 1.0 - smoothstep( 0.26, 0.60, vAux.w );
  worldN = safeNorm( mix( normalize( vec3( - slope.x, 1.0, - slope.y ) ), wallN, steepRock * smoothstep( 0.62, 0.36, gMacroN.y ) ), gMacroN );
  gFillN = worldN;
  #ifdef BOOTPRINT
    gFillN = safeNorm( vec3( - fillSlope.x, 1.0, - fillSlope.y ), worldN );
  #endif
  gForm = softForm( gFillN );
  splitTotality( safeNorm( mix( gMacroN, worldN, 0.6 ), worldN ), ringLit * mix( 0.6, 1.0, microLit ), kind.x );
  normal = normalize( ( viewMatrix * vec4( worldN, 0.0 ) ).xyz );
  gGlint = glassGlint( vW.xz, worldN, toEye, viewDist ) * ( 1.0 - bare );
  // In totality a bright line holds the crests of bare spurs, crags and the far mountains.
  float crest = max( bare, smoothstep( 0.97, 0.86, gMacroN.y ) * gNight );
  if ( crest > 0.0 ) gDustRim = RING_EDGE * crest * backlitEdge( safeNorm( mix( gMacroN, worldN, 0.35 ), gMacroN ), toEye ) * gRing;
  diffuseColor.rgb = albedo;
  #ifdef BOOTPRINT
    diffuseColor.a = print.w;
  #endif
`;

export function createGroundMaterial(uniforms) {
  return lunarMaterial({
    key: 'ground',
    uniforms,
    vertexPars: 'attribute vec4 aux;\nvarying vec4 vAux;',
    vertexMain: 'vAux = aux;',
    pars: GROUND_PARS,
    main: GROUND_MAIN,
  });
}

export function createPrintMaterial(uniforms, tPrint) {
  return lunarMaterial({
    key: 'print',
    uniforms: { ...uniforms, tPrint: { value: tPrint } },
    params: { transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 },
    defines: { BOOTPRINT: 1 },
    vertexPars: 'attribute vec4 aux;\nattribute vec4 print;\nvarying vec4 vAux;\nvarying vec4 vPrint;',
    vertexMain: 'vAux = aux;\nvPrint = print;',
    pars: GROUND_PARS,
    main: GROUND_MAIN,
  });
}

// --- Rocks

const ROCK_PARS = /* glsl */ `
varying vec2 vSeat; // rock size, change of albedo
float gBounce = 0.0;
`;

const ROCK_MAIN = /* glsl */ `
  umbraSweep();
  vec3 faceN = safeNorm( vWN, vec3( 0.0, 1.0, 0.0 ) );
  float viewDist = length( vViewPosition );
  vec3 toEye = safeNorm( cameraPosition - vW, faceN );

  // Height over the drawn ground right here, so the shade follows the true seam.
  float size = vSeat.x;
  float above = vW.y - textureLod( tHorNear, ( vW.xz - uNearMap.xy ) * uNearMap.zw, 0.0 ).z;

  // Breccia on three planes. Rocks never move, so world position is the anchor. Where a smooth
  // normal leaves the drawn face, the face picks the plane, so the tile can never smear along it.
  vec3 dpx = dFdx( vW );
  vec3 dpy = dFdy( vW );
  vec3 flatN = safeNorm( cross( dpx, dpy ), faceN );
  vec3 planeN = mix( faceN, flatN, smoothstep( 0.05, 0.3, 1.0 - dot( faceN, flatN ) ) );
  float grain = ${f(1 / TILE.rock)} * mix( 2.2, 1.0, smoothstep( 0.12, 0.6, size ) );
  float phase = brecciaPhase( vW );
  Breccia face = brecciaMix( vW, dpx, dpy, planeN, grain, phase );
  vec3 bump = face.bump;
  float tone = face.tile.w - 0.5;   // Offsets from neutral, as in Crag.
  float hollow = face.tile.z - 0.5;
  // The small tile blurs to flat plaster beyond about 15 m. Large rocks carry a second copy with
  // joints and clasts up to a metre wide. Every megablock has size 1.6, so the copy is at full
  // strength there. It is weaker close up, where the small tile is sharp.
  float mega = smoothstep( 1.0, 1.5, size );
  if ( mega > 0.0 ) {
    Breccia joints = brecciaMix( vW + vec3( 2.9, 1.7, 4.3 ), dpx, dpy, planeN, 1.0 / 6.5, 0.4 * phase );
    float amount = mega * mix( 0.35, 1.1, smoothstep( 6.0, 26.0, viewDist ) );
    // The small relief eases as the large one comes in, so a grazing Sun does not black out the face.
    bump = face.bump * ( 1.0 - 0.35 * amount ) + joints.bump * amount;
    tone += ( joints.tile.w - 0.5 ) * amount;
    hollow += ( joints.tile.z - 0.5 ) * amount;
  }
  // Close up, a finer copy keeps the clasts and the melt crust sharp.
  float close = 1.0 - smoothstep( 3.5, 7.0, viewDist );
  if ( close > 0.0 ) {
    Breccia crust = brecciaMix( vW.yzx + 5.3, dpx.yzx, dpy.yzx, planeN.yzx, grain / 0.45, phase );
    bump += crust.bump.zxy * ( 0.85 * close );
    tone += 0.8 * ( crust.tile.w - 0.5 ) * close;
    hollow += 0.5 * ( crust.tile.z - 0.5 ) * close;
    // Mineral grains and the smallest bubbles, a millimetre wide. A 4K view up close would else show soft texels.
    float mineral = 1.0 - smoothstep( 2.8, 6.0, viewDist );
    if ( mineral > 0.0 ) {
      Breccia grains = brecciaMix( vW.zxy + 2.1, dpx.zxy, dpy.zxy, planeN.zxy, grain / 0.13, phase );
      bump += grains.bump.yzx * ( 0.55 * mineral );
      tone += 0.6 * ( grains.tile.w - 0.478 ) * mineral;
      hollow += 0.12 * ( grains.tile.z - 0.5 ) * mineral;
    }
  }
  // Under a raking Sun the full relief would break a lit face into black cracks.
  float sunward = dot( faceN, uSunDir );
  bump *= 1.0 - 0.45 * smoothstep( -0.10, 0.05, sunward ) * ( 1.0 - smoothstep( 0.15, 0.50, sunward ) );
  vec3 worldN = bumped( faceN, bump );

  // Dust settles in the pits and joints of gentle faces and creeps up from the ground. The relief
  // decides where, not the edge of a face, so no cap of dust ends in a line.
  float patches = 0.5 * ( texture2D( tMacro, ( vW.xz + vW.yy * 0.7 ) / 2.3 ).z + texture2D( tMacro, ( vW.zy + vW.xx * 0.6 ) / 1.7 + 0.3 ).z ) - 0.5;
  float pocket = smoothstep( 0.16, -0.12, hollow + 0.9 * patches );
  float top = smoothstep( 0.45, 0.85, worldN.y ) * smoothstep( 0.42, 0.80, planeN.y ) * mix( 0.36, 0.94, pocket );
  float reach = 0.03 + 0.17 * size;
  float creep = 1.0 - smoothstep( 0.15 * reach, reach, above + reach * 1.3 * patches );
  float dust = max( top, creep );
  float cavity = max( 1.0 + 2.0 * hollow, 0.0 );

  // With the Sun behind the visitor no facet turns dark, so the open joints must hold the contrast:
  // little sunlight comes back out of them at any angle.
  float joint = 1.0 - smoothstep( -0.14, -0.035, hollow );
  float ore = clamp( 1.0 + mix( 1.36, 1.7, mega ) * ( tone + 0.022 ), 0.25, 1.7 );
  vec3 stone = vec3( 0.118, 0.113, 0.105 ) * ( ore * ( 1.0 - 0.45 * joint ) );
  vec3 albedo = stone;
  if ( dust > 0.0 ) {
    vec2 gx = dFdx( vW.xz );
    vec2 gy = dFdy( vW.xz );
    vec4 f = untile( tFine, vW.xz / ${f(TILE.fine)}, gx / ${f(TILE.fine)}, gy / ${f(TILE.fine)}, phase );
    // This tile lies flat. On steep faces it would smear, so the rock grain takes over.
    float level = smoothstep( 0.45, 0.85, planeN.y );
    float grit = mix( face.tile.w, mix( face.tile.w, f.w, 0.7 ), level ) * 2.0;
    vec2 ds = ( f.xy * 2.0 - 1.0 ) * SLOPE * 0.55 * level;
    // Dust fills the small hollows of the rock.
    vec3 dustN = safeNorm( mix( faceN, worldN, mix( 0.8, 0.36, level ) ) + vec3( - ds.x, 0.0, - ds.y ) * faceN.y, faceN );
    worldN = safeNorm( mix( worldN, dustN, dust ), faceN );
    cavity = mix( cavity, grit, dust );
    albedo = mix( stone, regolithAlbedo( vW.xz, vSeat.y, grit, vec2( 0.0 ) ), dust );
  }

  float nearMask;
  vec2 horizon = horizonAt( vW.xz, nearMask );
  float lifted = horizon.y - max( above, 0.0 ) * 0.16;
  // Contact: the lowest fifth of the rock sinks into the shade of the seam, in any light.
  gMacroN = faceN;
  gMacroLit = sunOver( uSun.x, lifted, gSoft + 0.008 );
  // As on the ground: a crest that the Sun only skims, seen edge-on, would draw a broken white line.
  gMacroLit *= 1.0 - ( 1.0 - smoothstep( 0.90, 0.96, faceN.y ) )
    * ( 1.0 - smoothstep( 0.16, 0.30, dot( faceN, toEye ) ) ) * ( 1.0 - smoothstep( 0.08, 0.20, sunward ) );
  float contact = mix( 0.22, 1.0, smoothstep( -0.02, 0.22, above / ( 0.85 * size ) ) );
  float under = mix( 0.42, 1.0, smoothstep( -0.55, 0.1, faceN.y ) ) * mix( 0.72, 1.0, smoothstep( 0.0, 0.65, above / size ) );
  float seam = mix( 1.0, contact, 0.6 );
  gSunLit = gMacroLit * seam;
  float ringLit = ringOver( lifted );
  gLit = mix( gSunLit, mix( mix( 0.28, 0.10, gNight ), 1.0, ringLit ) * seam, gRing );
  splitTotality( worldN, ringLit * seam, 0.0 );
  // Powder on a backlit edge scatters sunlight forward. The face normal keeps it a clean line.
  vec3 edgeN = safeNorm( mix( faceN, worldN, 0.35 ), faceN );
  gDustRim = ( 0.18 * uSun.w + RING_EDGE * gRing ) * backlitEdge( edgeN, toEye );
  gCavity = clamp( cavity * cavity, mix( 0.22, 0.3, dust ), 1.2 ) * contact * under;
  gShadeCavity = max( gCavity, 0.6 );
  gFillN = worldN;
  gForm = softForm( worldN );
  // Only with the Sun behind the visitor. At other angles the dust law already shades the facets.
  gFacet = 0.5 * ( 1.0 - dust ) * smoothstep( 0.5, 0.9, dot( toEye, uSunDir ) );
  gSurge = mix( 0.25, 0.55, dust );
  // Sunlit ground around a rock lights its dark side.
  gBounce = 0.8 * ( 0.6 - 0.4 * faceN.y );
  // The foot of a rock in the cleft also gets light from the walls around it.
  gShade = 0.011 + 0.0036 * cleftLight( nearMask ) * ( 1.0 - smoothstep( 0.6, 2.4, above ) );
  normal = normalize( ( viewMatrix * vec4( worldN, 0.0 ) ).xyz );
  diffuseColor.rgb = albedo;
`;

export function createRockMaterial(uniforms) {
  return lunarMaterial({
    key: 'rock',
    uniforms,
    // seat: rock size, change of albedo.
    vertexPars: 'attribute vec2 seat;\nvarying vec2 vSeat;',
    vertexMain: 'vSeat = seat;',
    pars: ROCK_PARS,
    main: ROCK_MAIN,
  });
}
