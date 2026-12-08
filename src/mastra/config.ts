export const defaultModel = process.env.MASTRA_MODEL ?? 'tencent-tokenhub/hy4-flash';

/**
 * Cheap tier for gating decisions, notification parsing and routine UI steps.
 * Falls back to the default model when no dedicated fast model is configured, so
 * a single-model deployment still works.
 */
export const fastModel = process.env.MASTRA_FAST_MODEL ?? defaultModel;

/**
 * Front-tier model used for intent routing itself.
 *
 * Routing must be cheaper than the work it dispatches, otherwise classifying a
 * one-line greeting costs as much as answering it. Defaults to the fast tier.
 */
export const routerModel = process.env.MASTRA_ROUTER_MODEL ?? fastModel;

/**
 * Frontier tier for multi-tool planning, long research and A2UI/artifact work.
 * Falls back to the default model when unset.
 */
export const heavyModel = process.env.MASTRA_HEAVY_MODEL ?? defaultModel;

/** Vision tier, only used when a compressed UI tree is too small to reason over. */
export const visionModel = process.env.MASTRA_VISION_MODEL ?? defaultModel;
