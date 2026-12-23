/** What the frame's uniforms hold at most, on their own so that a renderer without the core's shaders can count by them. */
export const MAX_BODIES = 4;
/** Local lights a frame can hold (lightGrid.ts chooses them when a scene has more in view). A multiple of 32. */
export const MAX_LIGHTS = 256;
/** The light grid: tiles over the picture, and slices of depth from `nearest` m, `slicesPerOctave` to a doubling. */
export const LIGHT_GRID = { tilesX: 32, tilesY: 18, slices: 64, slicesPerOctave: 4.5, nearest: 0.5 } as const;
/** Planetshine receivers: one per frame body plus one for "free space at the camera". */
export const SHINE_RECEIVERS = MAX_BODIES + 1;
export const SHINE_PER_RECEIVER = 2;
