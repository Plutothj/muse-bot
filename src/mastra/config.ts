export const defaultModel = process.env.MASTRA_MODEL ?? 'tencent-tokenhub/hy4-flash';

/**
 * Cheap tier for gating decisions, notification parsing and routine UI steps.
 * Falls back to the default model when no dedicated fast model is configured, so
 * a single-model deployment still works.
 */
export const fastModel = process.env.MASTRA_FAST_MODEL ?? defaultModel;

/** Vision tier, only used when a compressed UI tree is too small to reason over. */
export const visionModel = process.env.MASTRA_VISION_MODEL ?? defaultModel;
