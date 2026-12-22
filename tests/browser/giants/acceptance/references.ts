/**
 * planet-render round 3: what the acceptance lines need of photographs and papers - numbers, each with the picture's
 * or the paper's id, where it was read and how it was measured ("the photographs are not
 * committed: what a line needs of a photograph is a number"). The photographs themselves were fetched by review 1
 * (out/scratch/planet-render-review-1/refs/, with SOURCES.txt; git-ignored); the measures are measure.ts's, run on
 * them decoded from their JPEG to 8-bit RGB as published (no crop unless said).
 */

export interface PhotoNumber {
  id: string;
  url: string;
  how: string;
}

/** Cassini's true-colour mosaic of Jupiter (29 Dec 2000): the central meridian, darkest over brightest row. */
export const PIA04866_MERIDIAN: PhotoNumber & { ratio: [number, number, number]; luminance: number } = {
  id: 'PIA04866',
  url: 'https://images-assets.nasa.gov/image/PIA04866/PIA04866~orig.jpg',
  how: 'measure.ts meridian() on the whole picture (meridian.py of review 1: the disc from the pixels over 40; |x| < 0.25 R, rows within 0.6 R, running mean of 2 % of R)',
  ratio: [0.487, 0.413, 0.248],
  luminance: 0.42,
};

/**
 * PIA04866's belt and zone as OKLab (round 4, the lead's ruling 1: "a belt is TAN TO BROWN, not salmon - its OKLab hue
 * within 8 degrees of the belt's hue measured on PIA04866"): the darkest and the brightest row of the central-meridian
 * scan above (measure.ts meridian(), review 1's meridian.py), their linear colour into OKLab (Ottosson 2020; measure.ts
 * oklab()). Measured by out/scratch/planet-render/r4/belthue.py (the same scan in numpy) on review 1's copy of the
 * picture: belt linear 0.2206 / 0.1727 / 0.1255, OKLab L 0.565, hue 71.34 deg, chroma 0.0296; zone linear 0.4532 /
 * 0.4184 / 0.5057, hue -55.6 deg (bluish white: the lead's ruling asks the game's zones cream, blue under red and green).
 */
export const PIA04866_BELT_ZONE_OKLAB: PhotoNumber & { beltHueDeg: number; beltChroma: number; beltL: number; zoneHueDeg: number } = {
  id: 'PIA04866',
  url: 'https://images-assets.nasa.gov/image/PIA04866/PIA04866~orig.jpg',
  how: 'the darkest (belt) and brightest (zone) row of meridian(); OKLab of their linear means',
  beltHueDeg: 71.34,
  beltChroma: 0.0296,
  beltL: 0.565,
  zoneHueDeg: -55.56,
};

/** Cassini's map of Jupiter on a globe (PIA02873): the limb along the equator, linear, relative to the centre. */
export const PIA02873_EQUATOR: PhotoNumber & { mu: number[]; luminance: number[]; rgb: [number, number, number][] } = {
  id: 'PIA02873',
  url: 'https://images-assets.nasa.gov/image/PIA02873/PIA02873~orig.jpg',
  how: 'measure.ts equatorProfile() on the whole picture: the disc by discOfProfile(); rows within 0.03 R of its centre row; mu bins of +-0.05 about 0.8, 0.6, 0.4, both sides, over the mean of mu > 0.95',
  mu: [0.8, 0.6, 0.4],
  luminance: [0.719, 0.483, 0.317],
  rgb: [
    [0.698, 0.722, 0.753],
    [0.485, 0.482, 0.479],
    [0.323, 0.316, 0.31],
  ],
};

/** Cassini's crescent Jupiter (PIA03451) for the kind of picture; its ridge measure for reference (the line is review 1's 0.85). */
export const PIA03451_CRESCENT: PhotoNumber & { minOverMax: number } = {
  id: 'PIA03451',
  url: 'https://images-assets.nasa.gov/image/PIA03451/PIA03451~orig.jpg',
  how: "measure.ts crescentRidge() on the whole picture (each row's five brightest pixels within 0.7 R of the centre over a quadratic trend; review 1 had 0.69 by its own scan)",
  minOverMax: 0.674,
};

/** Juno's PIA21973 (13,345 km, colour-enhanced): the KIND of structure close to the deck, not its colour. Review 1's fine contrast. */
export const PIA21973_FINE: PhotoNumber & { fineContrastPercent: number } = {
  id: 'PIA21973',
  url: 'https://images-assets.nasa.gov/image/PIA21973/PIA21973~orig.jpg',
  how: 'review 1, detail.py (resampled to 1280 px wide)',
  fineContrastPercent: 31.7,
};

/** Uranus in true colour: Irwin et al. 2024's reprocessed Voyager disc (the RAS release's figure) and Voyager 2's PIA18182. */
export const URANUS_TRUE_COLOUR: (PhotoNumber & { centreRG: number; rimRG: number })[] = [
  {
    id: 'Irwin et al. 2024 (MNRAS 527, 11521), RAS release figure',
    url: 'https://ras.ac.uk/sites/default/files/2024-01/Combined_figures_crop.jpg',
    how: 'measure.ts discProfile() on the reprocessed Uranus panel (review 1 refs/ras-irwin2024-uranus-reprocessed.png): R/G linear at rho < 0.12 and at mu 0.3-0.4',
    centreRG: 0.72,
    rimRG: 0.73,
  },
  { id: 'PIA18182', url: 'https://images-assets.nasa.gov/image/PIA18182/PIA18182~orig.jpg', how: 'the same', centreRG: 0.67, rimRG: 0.63 },
];

/**
 * Saturn's rings, I/F at phase 6 degrees from HST in F675W / F555W / F439W (the renderer's 650 / 550 / 444 nm bands
 * stand within 25, 5 and 5 nm of them): Salo & French 2010, Icarus 210, 785, table 5 (arXiv 1007.0349), at the ring
 * openings B_eff 15.4 and 20.1 degrees, as review 1 read them (its appendix A). The game's Sun stands 17.05 degrees
 * from the ring plane at the lab's date: the lines are the review's, "the table at 17 degrees", within 12 %.
 */
export const SALO_FRENCH_2010 = {
  id: 'Salo & French 2010, Icarus 210, 785, table 5',
  url: 'https://arxiv.org/abs/1007.0349',
  regions: {
    C: { fromKm: 78000, toKm: 83000, line: [0.06, 0.055, 0.05] as [number, number, number] },
    B: { fromKm: 100000, toKm: 107000, line: [0.52, 0.45, 0.35] as [number, number, number] },
    A: { fromKm: 127000, toKm: 129000, line: [0.35, 0.31, 0.25] as [number, number, number] },
  },
  /** A over B at 550 nm: 0.71 at B_eff 15.4, 0.67 at 20.1; the line 0.65 to 0.75. */
  aOverB: [0.65, 0.75] as [number, number],
  /** The B ring's structure: std / mean of its 550-nm I/F over 92,000-117,500 km, at least this (the print PIA06175: 0.35). */
  bStructure: { fromKm: 92000, toKm: 117500, atLeast: 0.12 },
};
