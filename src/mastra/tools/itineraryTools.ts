import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import {
  amapEnabled,
  estimateRoute,
  geocodeAddress,
  searchNearby,
  toGcj02,
} from '../../services/amap.js';
import { getUsableCoordinate } from '../../services/liveContext.js';
import { findPlace, listPlaces, savePlace, PLACE_KEYS } from '../../storage/places.js';
import { upsertFeed } from '../../storage/spaces.js';

/**
 * Itinerary tools.
 *
 * These exist for the planner agent, not for the chat model. Each one answers a
 * question the planner needs while reasoning about a trip:
 *
 *   resolve_place  — "where is X" (cached in the place store after the first ask)
 *   plan_leg       — "how long from here to there right now"
 *   save_place     — remember a destination so the next trip needs no geocode
 *   publish_itinerary — hand the finished plan to the user as a Feed edition
 *
 * The planner is what does the reasoning (leave-by time, ordering, alarms); these
 * tools only supply facts.
 */

export const resolvePlace = createTool({
  id: 'resolve_place',
  description:
    'Resolve a place name or saved alias (home/office/gym) into coordinates. Checks the saved place store first, then geocodes. Use this before planning any leg.',
  inputSchema: z.object({
    query: z.string().describe('Place name, address, or saved alias like home/office'),
  }),
  outputSchema: z.object({
    found: z.boolean(),
    label: z.string().optional(),
    lat: z.number().optional(),
    lng: z.number().optional(),
    address: z.string().optional(),
    /** True when it came from the saved store rather than a fresh geocode. */
    cached: z.boolean().optional(),
    note: z.string().optional(),
  }),
  execute: async (input) => {
    const saved = await findPlace(input.query).catch(() => null);
    if (saved) {
      return {
        found: true,
        label: saved.label,
        lat: saved.lat,
        lng: saved.lng,
        address: saved.address,
        cached: true,
      };
    }

    if (!amapEnabled) {
      return { found: false, note: '高德服务未配置：需要 AMAP_WEB_KEY' };
    }

    try {
      const place = await geocodeAddress(input.query);
      if (!place) return { found: false, note: `找不到「${input.query}」` };
      return {
        found: true,
        label: input.query,
        lat: place.lat,
        lng: place.lng,
        address: place.address,
        cached: false,
      };
    } catch (error) {
      return {
        found: false,
        note: `解析失败：${error instanceof Error ? error.message : '未知错误'}`,
      };
    }
  },
});

export const planLeg = createTool({
  id: 'plan_leg',
  description:
    'Travel time for one leg of a trip, using live traffic. Returns duration and distance. Call once per leg.',
  inputSchema: z.object({
    fromLabel: z.string().optional().describe('Human label for the origin, for the plan text'),
    toLabel: z.string().optional().describe('Human label for the destination'),
    toLat: z.number(),
    toLng: z.number(),
    /** Start from the live device position. Ignored when fromLat/fromLng are given. */
    fromCurrentLocation: z.boolean().default(true),
    fromLat: z.number().optional(),
    fromLng: z.number().optional(),
    mode: z.enum(['driving', 'walking', 'transit']).default('driving'),
  }),
  outputSchema: z.object({
    ok: z.boolean(),
    minutes: z.number().optional(),
    distanceKm: z.number().optional(),
    summary: z.string().optional(),
    note: z.string().optional(),
  }),
  execute: async (input) => {
    if (!amapEnabled) return { ok: false, note: '高德服务未配置' };

    // Resolve the origin once, with an explicit chain of fallbacks. Previously
    // this always preferred the live coordinate, so a planner that *knew* the
    // start (e.g. home) still failed when the phone had no fix and had to burn a
    // whole extra turn retrying with coordinates it already had.
    //
    // Explicit fromLat/fromLng come from `resolve_place` (already GCJ-02), but
    // the live snapshot holds the phone's raw WGS-84 coordinate, so only that
    // branch is converted before it reaches Amap.
    const liveOrigin = getUsableCoordinate();
    const origin =
      input.fromLat !== undefined && input.fromLng !== undefined
        ? { lat: input.fromLat, lng: input.fromLng }
        : liveOrigin
          ? toGcj02(liveOrigin.lat, liveOrigin.lng)
          : null;

    if (!origin) {
      return {
        ok: false,
        note: '没有可用起点坐标。如果是已知地点（如家），请用 resolve_place 拿到坐标后以 fromLat/fromLng 传入。',
      };
    }

    // Amap's walking endpoint exists, but transit needs a different API and city
    // codes; fall back to driving so the planner still gets a number instead of
    // an error it has to explain to the user.
    const mode = input.mode === 'walking' ? 'walking' : 'driving';

    try {
      const route = await estimateRoute({
        from: origin,
        to: { lat: input.toLat, lng: input.toLng },
        mode,
      });
      if (!route) return { ok: false, note: '高德未返回可用路线' };

      return {
        ok: true,
        minutes: Math.round(route.durationSeconds / 60),
        distanceKm: Math.round((route.distanceMeters / 1000) * 10) / 10,
        summary: route.summary,
      };
    } catch (error) {
      return {
        ok: false,
        note: `路线规划失败：${error instanceof Error ? error.message : '未知错误'}`,
      };
    }
  },
});

export const savePlaceTool = createTool({
  id: 'save_place',
  description:
    'Remember a destination so future trips need no geocode. Use for places the user will return to (office, gym, a regular restaurant), not one-off addresses.',
  inputSchema: z.object({
    key: z.string().describe('Short alias, e.g. office / gym / client_acme'),
    label: z.string().describe('Display name'),
    lat: z.number(),
    lng: z.number(),
    address: z.string().optional(),
  }),
  outputSchema: z.object({ saved: z.boolean(), key: z.string() }),
  execute: async (input) => {
    await savePlace({ ...input, source: 'geocoded' });
    const { pushToClients } = await import('../../services/serverPush.js');
    pushToClients({ type: 'places_updated', updatedAt: new Date().toISOString() });
    return { saved: true, key: input.key };
  },
});

export const publishItinerary = createTool({
  id: 'publish_itinerary',
  description:
    'Publish the finished trip plan to the Feed so the user can check it later, and return a short summary for chat.',
  inputSchema: z.object({
    title: z.string().describe('e.g. 明天去首都机场'),
    leaveBy: z.string().describe('ISO timestamp or HH:mm — when the user must leave'),
    legs: z
      .array(
        z.object({
          from: z.string(),
          to: z.string(),
          minutes: z.number(),
          arriveBy: z.string().optional(),
        }),
      )
      .min(1),
    notes: z.array(z.string()).default([]).describe('Warnings: traffic, weather, buffer advice'),
  }),
  outputSchema: z.object({ feedId: z.string(), summary: z.string() }),
  execute: async (input) => {
    const bullets = [
      `出发时间：${input.leaveBy}`,
      ...input.legs.map(
        (leg) => `${leg.from} → ${leg.to}：约 ${leg.minutes} 分钟${leg.arriveBy ? `（${leg.arriveBy} 前到）` : ''}`,
      ),
      ...input.notes,
    ];

    const feedId = `feed-trip-${Date.now()}`;
    await upsertFeed({
      id: feedId,
      title: input.title,
      editionLabel: '行程规划',
      summaryBullets: bullets,
    });

    return {
      feedId,
      summary: bullets.slice(0, 3).join('；'),
    };
  },
});

/** Places the planner can reference by alias without a geocode. */
export const listSavedPlaces = createTool({
  id: 'list_saved_places',
  description: 'List places already saved (home, office, gym, …) with their coordinates.',
  inputSchema: z.object({}),
  outputSchema: z.object({
    places: z.array(
      z.object({ key: z.string(), label: z.string(), address: z.string().optional() }),
    ),
  }),
  execute: async () => {
    const places = await listPlaces();
    return {
      places: places.map((place) => ({
        key: place.key,
        label: place.label,
        address: place.address,
      })),
    };
  },
});

/** Nearby search, exposed to the planner for "stop for coffee on the way" style asks. */
export const searchAlongRoute = createTool({
  id: 'search_along_route',
  description: 'Find places near a coordinate, e.g. a coffee shop near the destination.',
  inputSchema: z.object({
    lat: z.number(),
    lng: z.number(),
    keywords: z.string(),
    radiusMeters: z.number().min(100).max(10000).default(1000),
  }),
  outputSchema: z.object({
    results: z.array(
      z.object({ name: z.string(), distanceMeters: z.number(), address: z.string() }),
    ),
  }),
  execute: async (input) => {
    if (!amapEnabled) return { results: [] };
    const places = await searchNearby({
      lat: input.lat,
      lng: input.lng,
      keywords: input.keywords,
      radius: input.radiusMeters,
      limit: 5,
    });
    return {
      results: places.map((place) => ({
        name: place.name,
        distanceMeters: Math.round(place.distance),
        address: place.address,
      })),
    };
  },
});

export const itineraryTools = {
  resolve_place: resolvePlace,
  plan_leg: planLeg,
  save_place: savePlaceTool,
  publish_itinerary: publishItinerary,
  list_saved_places: listSavedPlaces,
  search_along_route: searchAlongRoute,
};

/** Re-exported so the agent can document the reserved aliases. */
export { PLACE_KEYS };
