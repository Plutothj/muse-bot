import { z } from 'zod';

import { defaultModel, fastModel, heavyModel } from '../mastra/config.js';
import { intentRouterSchema } from '../mastra/agents/intent-router.js';

/**
 * Intent router.
 *
 * Purpose: stop sending every turn through the heaviest path. A one-line
 * greeting should not pay for a frontier model plus 10 steps, and a multi-part
 * research request should not be capped at the fast tier's 4 steps.
 *
 * The decision comes from a cheap classifier model, not keyword matching.
 * Heuristics looked tempting because they are free, but they misfire constantly
 * ("帮我查一下今天天气" is short yet needs tools). Classification runs on the
 * router tier, which costs a fraction of the turn it dispatches.
 *
 * The classifier is a dedicated memory-free agent (`intentRouterAgent`). Routing
 * through `museAgent` failed every time once Observational Memory required a
 * threadId, silently degrading all traffic to `standard`.
 */

export type RunTier = 'fast' | 'standard' | 'heavy' | 'android';

export type RouteDecision = {
  tier: RunTier;
  model: string;
  /** Whether the turn should be prefaced with a parallel-plan hint. */
  suggestPlan: boolean;
  /** Short human-readable rationale, for logs and debugging. */
  reason: string;
  /** True when the model produced the decision, false on fallback. */
  classifiedByModel: boolean;
};

const TIER_MODEL: Record<RunTier, string> = {
  fast: fastModel,
  standard: defaultModel,
  heavy: heavyModel,
  android: defaultModel,
};

type RouterAgent = {
  generate: (
    input: string,
    options?: { structuredOutput?: { schema: typeof intentRouterSchema } },
  ) => Promise<{ object?: unknown; text?: string }>;
};

let cachedAgent: RouterAgent | null = null;

async function getRouterAgent(): Promise<RouterAgent | null> {
  if (cachedAgent) return cachedAgent;
  try {
    const { mastra } = await import('../mastra/index.js');
    cachedAgent = (mastra as unknown as { getAgent: (id: string) => RouterAgent }).getAgent(
      'intentRouterAgent',
    );
    return cachedAgent;
  } catch (error) {
    console.warn('[intentRouter] router agent unavailable', error);
    return null;
  }
}

/** Pulls a JSON object out of free-form text when structured output fails. */
function parseLooseObject(text: string): z.infer<typeof intentRouterSchema> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return intentRouterSchema.parse(JSON.parse(text.slice(start, end + 1)));
  } catch {
    return null;
  }
}

function fallback(reason: string): RouteDecision {
  return {
    tier: 'standard',
    model: TIER_MODEL.standard,
    suggestPlan: false,
    reason,
    classifiedByModel: false,
  };
}

/**
 * Classifies a user turn. Never throws: a routing miss may only cost
 * efficiency, never correctness, so failures fall back to `standard`.
 */
export async function routeIntent(text: string): Promise<RouteDecision> {
  const trimmed = text.trim();
  if (!trimmed) return fallback('empty_message');

  const agent = await getRouterAgent();
  if (!agent) return fallback('router_unavailable');

  try {
    const result = await agent.generate(trimmed, {
      structuredOutput: { schema: intentRouterSchema },
    });

    const parsed =
      (result.object as z.infer<typeof intentRouterSchema> | undefined) ??
      (result.text ? parseLooseObject(String(result.text)) : null);

    if (!parsed) return fallback('router_unparsable');

    return {
      tier: parsed.tier,
      model: TIER_MODEL[parsed.tier],
      suggestPlan: parsed.suggestPlan,
      reason: parsed.reason,
      classifiedByModel: true,
    };
  } catch (error) {
    console.warn('[intentRouter] classification failed, defaulting to standard', error);
    return fallback('router_failed');
  }
}

/** Exposed so tests can assert tier→model mapping without calling a model. */
export function modelForTier(tier: RunTier): string {
  return TIER_MODEL[tier];
}
