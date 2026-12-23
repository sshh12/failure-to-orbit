/**
 * WHICH RENDER PACKAGES START BEFORE THE MENU PATH'S FIRST FRAME (stagedStart.ts; game.ts): those the title's
 * picture - the planet from the menu's orbit - is drawn with. Every other package starts behind the first frame.
 *
 *  - terrain: the globe's tiles (GPU time at the title 0.44 ms, run k2), and the land's and the regolith's BRDF
 *    chunks, which the core's lighting pass includes.
 *  - ocean: NOT BY ITS PASSES (0.00 ms from the menu's orbit) BUT BY ITS CHUNK: its start replaces `brdf_water`,
 *    which the core's deferred lighting includes - the sea of the title's planet is lit with it. Started behind
 *    the first frame it would rebuild the core's lighting pipeline in a frame and change the sea under the title.
 *  - sky: the stars' catalogue and the light probe the planet is lit by (0.05 ms).
 *  - atmosphere: the air and the cloud deck (1.52 ms).
 *
 * THE RULE THIS LIST IS HELD TO (tests/unit/app/startStages.test.ts reads the packages' sources): a package of
 * the second stage registers no shader chunk that the core or a package of the first stage registers or
 * includes. Such a chunk, registered behind the first frame, makes every pipeline that includes it not current:
 * the title's picture would lose that pipeline's passes, or build it anew inside a frame. A package that needs
 * to replace such a chunk belongs in this list.
 *
 * No import: the test reads this module without the renderer.
 */
export const TITLE_PICTURE_PACKAGES: readonly string[] = ['terrain', 'ocean', 'sky', 'atmosphere'];

/** True for a package whose features start before the menu path's first frame. */
export const startsBeforeFirstFrame = (pkg: string): boolean => TITLE_PICTURE_PACKAGES.includes(pkg);

/**
 * THE PIPELINES THE TITLE'S FIRST FRAME WAITS FOR, BY THE LABELS OF THEIR DESCRIPTORS (`<feature id>.<name>`;
 * request app-integration-38: `renderer.warm({ first })`, the core's wait by name since 0e5f87bf). The menu path's
 * first frame waits for the core's own pipelines (always) and for these; everything else begun ahead goes on
 * behind it. Taken from the cold start's boot timeline (run c14's `slowestPipelinesBeforeTheFirstFrame`: every
 * label asked for before the first frame is `terrain.`, `sky.`, `atmosphere.`, `ocean.` or the core's), not from
 * a reading:
 *  - terrain, sky, atmosphere: their passes draw the planet, the stars and the air of the menu's orbit.
 *  - NOT THE OCEAN'S: the title's sea is drawn by `brdf_water` inside the core's lighting, which the core always
 *    waits for; the ocean's own pipelines are the near sea (`ocean.surface` alone takes the browser about 8 s), of
 *    which the menu's orbit draws nothing. On the menu path the ocean begins them after its first frame (game.ts,
 *    settings.ts `nearSea`: chosen by the cold start's runs c16 and c17), and the first frame never waits for them.
 * A pipeline set (`PipelineSet`) is ready as a whole: a prefix names every label of a package's sets or none.
 */
export const TITLE_PICTURE_PIPELINES: readonly string[] = ['terrain.', 'sky.', 'atmosphere.'];

/**
 * True for a pipeline label the title's final picture and a ship wait for: all but the near sea's, which nothing of the menu's orbit draws
 * and which take a browser some ten seconds to make. What does draw it waits for it: the turntable's stage and the
 * transit to a pad.
 */
export const keyPipeline = (label: string): boolean => !label.startsWith('ocean.');

/** True for a pipeline label the menu path's first frame waits for (beside the core's own). */
export const titlePicturePipeline = (label: string): boolean => TITLE_PICTURE_PIPELINES.some((p) => label.startsWith(p));
