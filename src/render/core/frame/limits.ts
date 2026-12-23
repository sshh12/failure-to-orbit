/** What the frame's uniforms hold at most, on their own so that a renderer without the core's shaders can count by them. */
export const MAX_BODIES = 4;
/**
 * THE FRAME'S CAP OF LOCAL LIGHTS: 16 (said with its reason in round picture-stability 3). The frame uniform carries
 * them (LIGHT_UNIFORM_FLOATS, 64 bytes, each), and the deferred lighting, the forward water and the effects' lit
 * volumes loop over every one of them AT EVERY PIXEL - there are no tiles or clusters - so each light costs a share
 * of the whole frame's lighting, whatever it reaches. Sixteen hold a night pad (twelve floodlights) with a flame
 * (four of its lines and ground points) or a cabin's lamps. The features share them in their order, each taking
 * what is left (the effects choose theirs with a memory: src/render/vfx/lightChoice.ts).
 */
export const MAX_LIGHTS = 16;
/** Planetshine receivers: one per frame body plus one for "free space at the camera". */
export const SHINE_RECEIVERS = MAX_BODIES + 1;
export const SHINE_PER_RECEIVER = 2;
