import { Color, Matrix4, SRGBColorSpace, Vector3 } from 'three';

/**
 * STAR CATALOGUE. Pure data and math: no WebGL, so it also runs in Node.
 *
 * Named stars: J2000 right ascension and declination in degrees, V magnitude and
 * B-V, taken from the public-domain Yale Bright Star Catalogue (BSC5). Pairs closer
 * than 0.02 deg are merged into the one star the eye sees. A name that is still a
 * Greek letter is the Bayer letter in that constellation.
 *
 * Field stars: a fixed-seed random set that follows the real magnitude, colour and
 * galactic-plane statistics. Their places are not real.
 *
 * Cloud stars: a second random set at the eye's limit, close to the galactic plane
 * and thickest toward its centre. They give the Milky Way its fine sparkle.
 */

const DEG = Math.PI / 180;

/** Constellation: 'name,raDeg,decDeg,Vmag,B-V|...' */
const NAMED = {
  Leo: 'Regulus,152.093,11.967,1.35,-0.11|Denebola,177.265,14.572,2.14,0.09|Algieba,154.993,19.842,2.08,1.15|Zosma,168.527,20.524,2.56,0.12|Chertan,168.560,15.429,3.34,-0.01|Eps,146.463,23.774,2.98,0.80|Adhafera,154.173,23.417,3.44,0.31|Eta,151.833,16.763,3.52,-0.03|Rasalas,148.191,26.007,3.88,1.22|Subra,145.287,9.892,3.52,0.49|Rho,158.203,9.307,3.85,-0.14|Iot,170.981,10.529,3.94,0.41|Sig,170.284,6.029,4.05,-0.06',
  Vir: 'Spica,201.298,-11.161,0.98,-0.23|Porrima,190.415,-1.449,2.91,0.36|Vindemiatrix,195.544,10.959,2.83,0.94|Minelauva,193.901,3.397,3.38,1.58|Zavijava,177.674,1.765,3.61,0.55|Zaniah,184.977,-0.667,3.89,0.02|Heze,203.673,-0.596,3.37,0.11|Syrma,214.004,-6.001,4.08,0.52|Mu,220.765,-5.658,3.88,0.38|Tau,210.412,1.544,4.26,0.10|109,221.562,1.893,3.72,-0.01',
  Boo: 'Arcturus,213.915,19.183,-0.04,1.23|Izar,221.247,27.074,2.59,0.97|Muphrid,208.671,18.398,2.68,0.58|Seginus,218.020,38.308,3.03,0.19|Del,228.876,33.315,3.47,0.95|Nekkar,225.487,40.391,3.50,0.97|Rho,217.958,30.371,3.58,1.30|Zet,220.287,13.728,3.86,0.05',
  Ori: 'Rigel,78.635,-8.202,0.12,-0.03|Betelgeuse,88.793,7.407,0.50,1.85|Bellatrix,81.283,6.350,1.64,-0.22|Alnilam,84.053,-1.202,1.70,-0.19|Alnitak,85.190,-1.943,1.91,-0.21|Saiph,86.939,-9.670,2.06,-0.17|Mintaka,83.002,-0.299,2.21,-0.22|Hatysa,83.858,-5.910,2.77,-0.24|Meissa,83.785,9.934,3.39,-0.18|Pi3,72.460,6.961,3.19,0.45|Pi4,72.802,5.605,3.69,-0.17|Pi5,73.563,2.441,3.72,-0.18|Eta,81.119,-2.397,3.36,-0.17|Tau,79.402,-6.844,3.60,-0.11',
  Tau: 'Aldebaran,68.980,16.509,0.85,1.54|Elnath,81.573,28.608,1.65,-0.13|Alcyone,56.871,24.105,2.87,-0.09|Tianguan,84.411,21.142,3.00,-0.19|The2,67.165,15.871,3.40,0.18|Ain,67.154,19.180,3.53,1.01|Prima Hyadum,64.948,15.628,3.65,0.99|Del1,65.734,17.543,3.76,0.98|Lam,60.170,12.490,3.47,-0.12|Xi,51.793,9.733,3.74,-0.09|Atlas,57.290,24.053,3.63,-0.09|Electra,56.219,24.113,3.70,-0.11|Maia,56.457,24.368,3.87,-0.07|Merope,56.582,23.948,4.18,-0.06',
  Gem: 'Pollux,116.329,28.026,1.14,1.00|Castor,113.650,31.888,1.59,0.03|Alhena,99.428,16.399,1.93,0.00|Tejat,95.740,22.514,2.88,1.64|Mebsuta,100.983,25.131,2.98,1.40|Propus,93.719,22.507,3.28,1.60|Xi,101.322,12.896,3.36,0.43|Wasat,110.031,21.982,3.53,0.34|Kap,116.112,24.398,3.57,0.93|Lam,109.523,16.540,3.58,0.11|The,103.197,33.961,3.60,0.10|Iot,111.432,27.798,3.79,1.03|Mekbuda,106.027,20.570,3.79,0.79',
  CMa: 'Sirius,101.287,-16.716,-1.46,0.00|Adhara,104.656,-28.972,1.50,-0.21|Wezen,107.098,-26.393,1.84,0.68|Mirzam,95.675,-17.956,1.98,-0.23|Aludra,111.024,-29.303,2.45,-0.08|Furud,95.078,-30.063,3.02,-0.19|Omi2,105.756,-23.833,3.02,-0.08|Omi1,103.533,-24.184,3.87,1.73|Sig,105.430,-27.935,3.47,1.73',
  CMi: 'Procyon,114.825,5.225,0.38,0.42|Gomeisa,111.788,8.289,2.90,-0.09',
  Aur: 'Capella,79.172,45.998,0.08,0.80|Menkalinan,89.882,44.947,1.90,0.03|Mahasim,89.930,37.213,2.62,-0.08|Hassaleh,74.248,33.166,2.69,1.53|Almaaz,75.492,43.823,2.99,0.54|Haedus,76.629,41.234,3.17,-0.18|Del,89.882,54.285,3.72,1.00',
  UMa: 'Alioth,193.507,55.960,1.77,-0.02|Dubhe,165.932,61.751,1.79,1.07|Alkaid,206.885,49.313,1.86,-0.19|Mizar,200.981,54.925,2.06,0.02|Merak,165.460,56.383,2.37,-0.02|Phecda,178.457,53.695,2.44,0.00|Megrez,183.857,57.032,3.31,0.08|Psi,167.416,44.499,3.01,1.14|Tania Australis,155.582,41.499,3.05,1.59|Talitha,134.802,48.042,3.14,0.19|The,143.214,51.677,3.17,0.46|Muscida,127.566,60.718,3.36,0.84|Tania Borealis,154.274,42.914,3.45,0.03|Alula Borealis,169.620,33.094,3.48,1.40|Kap,135.906,47.157,3.60,0.00|Chi,176.512,47.779,3.71,1.18|Ups,147.748,59.039,3.80,0.29',
  UMi: 'Polaris,37.953,89.264,2.02,0.60|Kochab,222.676,74.156,2.08,1.47|Pherkad,230.182,71.834,3.05,0.05|Eps,251.492,82.037,4.23,0.89|Zet,236.015,77.794,4.32,0.04|Yildun,263.054,86.586,4.36,0.02',
  Cas: 'Schedar,10.127,56.537,2.23,1.17|Caph,2.295,59.150,2.27,0.34|Gam,14.177,60.717,2.47,-0.15|Ruchbah,21.454,60.235,2.68,0.13|Segin,28.599,63.670,3.38,-0.15|Achird,12.275,57.816,3.44,0.57',
  Cyg: 'Deneb,310.358,45.280,1.25,0.09|Sadr,305.557,40.257,2.20,0.68|Aljanah,311.553,33.970,2.46,1.03|Fawaris,296.244,45.131,2.87,-0.03|Albireo,292.680,27.960,2.92,1.13|Zet,318.234,30.227,3.20,0.99|Xi,316.233,43.928,3.72,1.65|Iot2,292.426,51.730,3.79,0.14|Kap,289.276,53.369,3.77,0.96|Eta,299.077,35.083,3.89,1.02',
  Lyr: 'Vega,279.235,38.784,0.03,0.00|Sulafat,284.736,32.689,3.24,-0.05|Sheliak,282.520,33.363,3.45,0.00|Del2,283.626,36.899,4.30,1.68|Zet1,281.193,37.605,4.09,0.19',
  Aql: 'Altair,297.696,8.868,0.77,0.22|Tarazed,296.565,10.613,2.72,1.52|Okab,286.352,13.863,2.99,0.01|The,302.826,-0.821,3.23,-0.07|Del,291.375,3.115,3.36,0.32|Lam,286.562,-4.883,3.44,-0.09|Alshain,298.828,6.407,3.71,0.86|Eta,298.118,1.006,3.90,0.89',
  Sco: 'Antares,247.352,-26.432,0.96,1.83|Shaula,263.402,-37.104,1.63,-0.22|Sargas,264.330,-42.998,1.87,0.40|Larawag,252.541,-34.293,2.29,1.15|Dschubba,240.083,-22.622,2.32,-0.12|Kap,265.622,-39.030,2.41,-0.22|Acrab,241.359,-19.806,2.50,-0.07|Lesath,262.691,-37.296,2.69,-0.22|Tau,248.971,-28.216,2.82,-0.25|Fang,239.713,-26.114,2.89,-0.19|Alniyat,245.297,-25.593,2.89,0.13|Iot1,266.896,-40.127,3.03,0.51|Xamidimura,252.968,-38.047,3.08,-0.20|Eta,258.038,-43.239,3.33,0.41|Zet2,253.646,-42.361,3.62,1.37',
  Sgr: 'Kaus Australis,276.043,-34.385,1.85,-0.03|Nunki,283.816,-26.297,2.02,-0.22|Ascella,285.653,-29.880,2.60,0.08|Kaus Media,275.249,-29.828,2.70,1.38|Kaus Borealis,276.993,-25.422,2.81,1.04|Albaldah,287.441,-21.024,2.89,0.35|Alnasl,271.452,-30.424,2.99,1.00|Eta,274.407,-36.762,3.11,1.56|Phi,281.414,-26.991,3.17,-0.11|Tau,286.735,-27.671,3.32,1.19|Xi2,284.432,-21.107,3.51,1.18',
  Cen: 'Rigil Kentaurus,219.900,-60.835,-0.29,0.71|Hadar,210.956,-60.373,0.61,-0.23|Menkent,211.671,-36.370,2.06,1.01|Muhlifain,190.379,-48.960,2.17,-0.01|Eps,204.972,-53.466,2.30,-0.22|Eta,218.877,-42.158,2.31,-0.19|Zet,208.885,-47.288,2.55,-0.22|Del,182.090,-50.723,2.60,-0.12|Iot,200.149,-36.712,2.75,0.04|Mu,207.404,-42.474,3.04,-0.17|Lam,173.945,-63.020,3.13,-0.04|Kap,224.790,-42.104,3.13,-0.20|Nu,207.376,-41.688,3.41,-0.22',
  Cru: 'Acrux,186.650,-63.099,0.76,-0.24|Mimosa,191.930,-59.689,1.25,-0.23|Gacrux,187.791,-57.113,1.63,1.59|Imai,183.786,-58.749,2.80,-0.23|Ginan,185.340,-60.401,3.59,1.42',
  Peg: 'Enif,326.047,9.875,2.39,1.53|Scheat,345.944,28.083,2.42,1.67|Markab,346.190,15.205,2.49,-0.04|Algenib,3.309,15.184,2.83,-0.23|Matar,340.750,30.221,2.94,0.86|Homam,340.365,10.831,3.40,-0.09|Sadalbari,342.501,24.602,3.48,0.93|Biham,332.550,6.198,3.53,0.08',
  And: 'Alpheratz,2.097,29.091,2.06,-0.11|Mirach,17.433,35.621,2.06,1.58|Almach,30.975,42.330,2.16,1.37|Del,9.832,30.861,3.27,1.28',
  Per: 'Mirfak,51.081,49.861,1.79,0.48|Algol,47.042,40.956,2.12,-0.05|Zet,58.533,31.884,2.85,0.12|Eps,59.463,40.010,2.89,-0.18|Gam,46.199,53.506,2.93,0.70|Del,55.731,47.788,3.01,-0.13|Rho,46.294,38.840,3.39,1.65|Miram,42.674,55.896,3.76,1.68|Nu,56.298,42.579,3.77,0.42|Kap,47.374,44.857,3.80,0.98|Menkib,59.741,35.791,4.04,0.01',
  Crv: 'Gienah,183.952,-17.542,2.59,-0.11|Kraz,188.597,-23.397,2.65,0.89|Algorab,187.466,-16.516,2.95,-0.05|Minkar,182.531,-22.620,3.00,1.33|Alchiba,182.103,-24.729,4.02,0.32',
  Crt: 'Del,169.835,-14.779,3.56,1.12|Alkes,164.944,-18.299,4.08,1.09|Gam,171.220,-17.684,4.08,0.21|Bet,167.915,-22.826,4.48,0.03',
  Hya: 'Alphard,141.897,-8.659,1.98,1.44|Gam,199.730,-23.172,3.00,0.92|Zet,133.848,5.946,3.11,1.00|Nu,162.406,-16.194,3.11,1.25|Pi,211.593,-26.683,3.27,1.12|Eps,131.694,6.419,3.38,0.68|Xi,173.250,-31.858,3.54,0.94|Lam,152.647,-12.354,3.61,1.01|Mu,156.523,-16.836,3.81,1.48',
  Lib: 'Zubeneschamali,229.252,-9.383,2.61,-0.11|Zubenelgenubi,222.720,-16.042,2.75,0.15|Brachium,226.017,-25.282,3.29,1.70',
  CrB: 'Alphecca,233.672,26.715,2.23,-0.02|Nusakan,231.957,29.106,3.68,0.28',
  CVn: 'Cor Caroli,194.007,38.318,2.81,-0.12',
  Cnc: 'Tarf,124.129,9.186,3.52,1.48|Asellus Australis,131.171,18.154,3.94,1.08',
  Her: 'Kornephoros,247.555,21.490,2.77,0.94|Zet,250.322,31.603,2.81,0.65|Sarin,258.758,24.839,3.14,0.08|Pi,258.762,36.809,3.16,1.44|Eta,250.724,38.922,3.53,0.92',
  Oph: 'Rasalhague,263.734,12.560,2.08,0.15|Sabik,257.595,-15.725,2.43,0.06|Zet,249.290,-10.567,2.56,0.02|Yed Prior,243.586,-3.694,2.74,1.58|Cebalrai,265.868,4.567,2.77,1.16',
  Dra: 'Eltanin,269.152,51.489,2.23,1.52|Athebyne,245.998,61.514,2.74,0.91|Rastaban,262.608,52.301,2.79,0.98',
  Cep: 'Alderamin,319.645,62.586,2.44,0.22|Errai,354.837,77.632,3.21,1.03|Alfirk,322.165,70.561,3.23,-0.22',
  Ari: 'Hamal,31.793,23.462,2.00,1.15|Sheratan,28.660,20.808,2.64,0.13',
  Cet: 'Diphda,10.898,-17.987,2.04,1.02|Menkar,45.570,4.090,2.53,1.64',
  Aqr: 'Sadalsuud,322.890,-5.571,2.91,0.83|Sadalmelik,331.446,-0.320,2.96,0.98',
  Cap: 'Deneb Algedi,326.760,-16.127,2.87,0.29',
  Eri: 'Achernar,24.429,-57.237,0.46,-0.16|Cursa,76.963,-5.086,2.79,0.13|Zaurak,59.508,-13.509,2.95,1.59',
  PsA: 'Fomalhaut,344.413,-29.622,1.16,0.09',
  Gru: 'Alnair,332.058,-46.961,1.74,-0.13|Tiaki,340.667,-46.885,2.10,1.60',
  Phe: 'Ankaa,6.571,-42.306,2.39,1.09',
  Pav: 'Peacock,306.412,-56.735,1.94,-0.20',
  Car: 'Canopus,95.988,-52.696,-0.72,0.15|Miaplacidus,138.300,-69.717,1.68,0.00|Avior,125.628,-59.510,1.86,1.28|Aspidiske,139.273,-59.275,2.25,0.18|The,160.739,-64.394,2.76,-0.22',
  Vel: 'Regor,122.383,-47.337,1.68,-0.22|Alsephina,131.176,-54.708,1.96,0.04|Suhail,136.999,-43.432,2.21,1.66|Markeb,140.528,-55.011,2.50,-0.18|Mu,161.692,-49.420,2.69,0.90',
  Pup: 'Naos,120.896,-40.003,2.25,-0.26|Pi,109.286,-37.098,2.70,1.62',
  Lep: 'Arneb,83.182,-17.822,2.58,0.21|Nihal,82.061,-20.759,2.84,0.82',
  Col: 'Phact,84.912,-34.074,2.64,-0.12',
  Lup: 'Alp,220.482,-47.388,2.30,-0.20|Bet,224.633,-43.134,2.68,-0.22',
  TrA: 'Atria,252.166,-69.028,1.92,1.44',
  Mus: 'Alp,189.296,-69.136,2.69,-0.20',
  Ara: 'Bet,261.325,-55.530,2.85,1.46|Alp,262.960,-49.876,2.95,-0.17',
};

export const FIELD_STAR_COUNT = 4800;
export const FIELD_MAG_MIN = 2.8;
export const FIELD_MAG_MAX = 6.3;
const FIELD_SEED = 0x1a57507;
export const CLOUD_STAR_COUNT = 7000;
const CLOUD_SEED = 0x2c0d5;

/** Equatorial J2000 unit vector: x to the equinox, z to the north celestial pole. */
export function equatorialVector(raDeg, decDeg, target = new Vector3()) {
  const c = Math.cos(decDeg * DEG);
  return target.set(c * Math.cos(raDeg * DEG), c * Math.sin(raDeg * DEG), Math.sin(decDeg * DEG));
}

/** Equatorial J2000 to galactic. The planes are inclined by 62.87 deg. */
export const EQUATORIAL_TO_GALACTIC = new Matrix4().set(
  -0.0548755604, -0.8734370902, -0.4838350155, 0,
  0.4941094279, -0.44482963, 0.7469822445, 0,
  -0.867666149, -0.1980763734, 0.4559837762, 0,
  0, 0, 0, 1,
);

const OBLIQUITY = 23.4392911 * DEG;

/**
 * Rotation from equatorial J2000 to the scene. It puts ecliptic longitude
 * `longitudeDeg` at `earthDir`, with longitude rising along `eclipticDir`, the line
 * on which the Sun travels (a unit vector at right angles to `earthDir`).
 */
export function equatorialToWorld(earthDir, eclipticDir, longitudeDeg, target = new Matrix4()) {
  const l = longitudeDeg * DEG;
  const ce = Math.cos(OBLIQUITY);
  const se = Math.sin(OBLIQUITY);
  const toEarth = new Vector3(Math.cos(l), Math.sin(l) * ce, Math.sin(l) * se);
  const east = new Vector3(-Math.sin(l), Math.cos(l) * ce, Math.cos(l) * se);
  const north = new Vector3(0, -se, ce);
  const sky = new Matrix4().makeBasis(toEarth, east, north);
  const world = new Matrix4().makeBasis(earthDir, eclipticDir, new Vector3().crossVectors(earthDir, eclipticDir));
  return target.multiplyMatrices(world, sky.transpose());
}

// Black-body colours by B-V, mixed in linear light and set to luminance 1.
const COLOR_STOPS = [
  [-0.3, '#9BB8FF'], [0.3, '#F8F7FF'], [0.62, '#FFF1DC'], [1.0, '#FFD8A8'], [1.6, '#FFAC70'],
].map(([bv, hex]) => [bv, new Color().setStyle(hex, SRGBColorSpace)]);

export function starColor(bv, target = new Color()) {
  let i = 0;
  while (i < COLOR_STOPS.length - 2 && bv > COLOR_STOPS[i + 1][0]) i++;
  const [a, from] = COLOR_STOPS[i];
  const [b, to] = COLOR_STOPS[i + 1];
  target.lerpColors(from, to, Math.min(1, Math.max(0, (bv - a) / (b - a))));
  return target.multiplyScalar(1 / (0.2126 * target.r + 0.7152 * target.g + 0.0722 * target.b));
}

export function namedStars() {
  return Object.entries(NAMED).flatMap(([constellation, list]) =>
    list.split('|').map((entry) => {
      const [name, ...values] = entry.split(',');
      const [ra, dec, mag, bv] = values.map(Number);
      return { constellation, name, ra, dec, mag, bv, dir: equatorialVector(ra, dec) };
    }),
  );
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// Share of naked-eye stars by class, as [share, lowest B-V, highest B-V].
const CLASSES = [
  [0.2, -0.26, -0.06], [0.24, -0.04, 0.24], [0.14, 0.26, 0.55],
  [0.13, 0.58, 0.88], [0.23, 0.92, 1.38], [0.06, 1.45, 1.7],
];

function fieldStars(named, count) {
  const random = mulberry32(FIELD_SEED);
  const growth = 0.5 * Math.LN10; // Star counts rise about 3.2 times per magnitude.
  const span = Math.exp(growth * (FIELD_MAG_MAX - FIELD_MAG_MIN)) - 1;
  const galactic = new Vector3();
  const stars = [];
  while (stars.length < count) {
    const z = 2 * random() - 1;
    const a = 2 * Math.PI * random();
    const r = Math.sqrt(1 - z * z);
    const dir = new Vector3(r * Math.cos(a), r * Math.sin(a), z);
    const latitude = Math.asin(galactic.copy(dir).applyMatrix4(EQUATORIAL_TO_GALACTIC).z) / DEG;
    if (random() * 2.5 > 1 + 1.5 * Math.exp(-Math.abs(latitude) / 13)) continue;
    const mag = FIELD_MAG_MIN + Math.log(1 + span * random()) / growth;
    // A bright extra star would break a real figure, so keep those away from it.
    const clear = Math.cos((mag < 4.3 ? 4 : 0.25) * DEG);
    if (named.some((star) => star.dir.dot(dir) > clear)) continue;
    let pick = random();
    const [, low, high] = CLASSES.find(([share]) => (pick -= share) <= 0) ?? CLASSES[4];
    stars.push({ mag, bv: low + (high - low) * random(), dir });
  }
  return stars;
}

function cloudStars(count) {
  const random = mulberry32(CLOUD_SEED);
  const toEquatorial = EQUATORIAL_TO_GALACTIC.clone().transpose();
  const stars = [];
  while (stars.length < count) {
    const l = 360 * random() - 180;
    const b = 4.2 * Math.log(random() + 1e-6) * (random() < 0.5 ? -1 : 1);
    if (random() > 0.35 + 0.65 * Math.exp(-((l / 45) ** 2)) || Math.abs(b) > 25) continue;
    // The Great Rift hides most stars on the north side, from the centre to Cygnus.
    if (l > -12 && l < 78 && b > 0 && b < 5 && random() < 0.75) continue;
    const c = Math.cos(b * DEG);
    const dir = new Vector3(c * Math.cos(l * DEG), c * Math.sin(l * DEG), Math.sin(b * DEG)).applyMatrix4(toEquatorial);
    stars.push({ mag: 6 + 1.6 * Math.sqrt(random()), bv: 0.1 + 1.1 * random(), dir });
  }
  return stars;
}

/** Every star as flat arrays, in equatorial J2000 unit vectors. */
export function buildStarCatalog({ fieldCount = FIELD_STAR_COUNT, cloudCount = CLOUD_STAR_COUNT } = {}) {
  const named = namedStars();
  const stars = [...named, ...fieldStars(named, fieldCount), ...cloudStars(cloudCount)];
  const directions = new Float32Array(stars.length * 3);
  const colors = new Float32Array(stars.length * 3);
  const magnitudes = new Float32Array(stars.length);
  const color = new Color();
  stars.forEach((star, i) => {
    star.dir.toArray(directions, i * 3);
    starColor(star.bv, color).toArray(colors, i * 3);
    magnitudes[i] = star.mag;
  });
  return { count: stars.length, namedCount: named.length, directions, colors, magnitudes };
}
