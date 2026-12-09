import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import {
  AMAP_TYPES,
  amapEnabled,
  estimateRoute,
  getLocalWeather,
  geocodeAddress,
  reverseGeocode,
  searchNearby,
  toGcj02,
} from '../../services/amap.js';
import { getLiveSnapshot } from '../../services/liveContext.js';
import { inferPlaceTag } from '../../services/placeTag.js';

/**
 * Location and local-life tools.
 *
 * These are what make "帮我找附近评分高的火锅" or "去机场要多久" answerable: the
 * model needs coordinates, Amap needs a key, and neither side should guess.
 *
 * Coordinates come from the live snapshot by default, so the model does not have
 * to ask the user where they are — the phone already reported it.
 */

/** Falls back to the device snapshot when the model omits a coordinate. */
function resolveOrigin(input?: { lat?: number; lng?: number }): { lat: number; lng: number } | null {
  if (input?.lat !== undefined && input?.lng !== undefined) {
    return { lat: input.lat, lng: input.lng };
  }
  const snapshot = getLiveSnapshot();
  const lat = snapshot?.location?.lat;
  const lng = snapshot?.location?.lng;
  if (lat !== undefined && lng !== undefined) return { lat, lng };
  return null;
}

/**
 * Explains *why* the snapshot has no coordinate instead of blaming a permission
 * the user already granted. `locationPrecision: 'city'` keeps the resolved city
 * and deliberately drops lat/lng, which used to be reported as "未授权定位" and
 * sent the model chasing a permission that was never the problem.
 */
function missingOriginNote(tool: 'resolve' | 'nearby' | 'route'): string {
  const snapshot = getLiveSnapshot();
  const city = snapshot?.location?.city;
  const locPerm = snapshot?.permissions?.location;

  if (city) {
    const prefix = `快照只有城市级位置（${city}），App 的位置精度是「仅城市」，没有上报经纬度。`;
    return tool === 'resolve'
      ? `${prefix}需要街道级位置时，先调用 device.get_precise_location 取当前坐标，再带 lat/lng 重试；也可以请用户在「感知设置」里把位置精度切到「精确」。`
      : `${prefix}先调用 device.get_precise_location 取得坐标后再重试。`;
  }
  if (locPerm === 'always' || locPerm === 'foreground') {
    return tool === 'resolve'
      ? '手机已授权定位，但最新快照暂未携带坐标。请直接调用 call_android_device(device.get_precise_location) 实时取坐标后再解析。'
      : '手机已授权定位，但快照暂未携带坐标。请先调用 call_android_device(device.get_precise_location) 取得坐标后再重试。';
  }
  return tool === 'resolve'
    ? '没有可用坐标：手机可能尚未授权定位或尚未同步位置。请先调用 call_android_device(device.get_precise_location)（未授权时手机会自动弹出权限引导卡），或询问用户所在位置。'
    : '没有可用坐标：请先调用 call_android_device(device.get_precise_location) 获取当前坐标（未授权时会自动引导开启）。';
}

export const resolveLocation = createTool({
  id: 'resolve_location',
  description:
    'Turn the current device coordinates into a human address: city, district, street and the nearest named place. Use this whenever the user asks "where am I" or context about their surroundings is needed.',
  inputSchema: z.object({
    lat: z
      .number()
      .optional()
      .describe(
        'Latitude in WGS-84 (the phone’s native coordinate); omit to use the device snapshot. Converted to GCJ-02 before querying Amap.',
      ),
    lng: z
      .number()
      .optional()
      .describe(
        'Longitude in WGS-84 (the phone’s native coordinate); omit to use the device snapshot. Converted to GCJ-02 before querying Amap.',
      ),
  }),
  outputSchema: z.object({
    found: z.boolean(),
    address: z.string().optional(),
    city: z.string().optional(),
    district: z.string().optional(),
    poiName: z.string().optional(),
    placeTag: z.string().optional(),
    tagReason: z.string().optional(),
    note: z.string().optional(),
  }),
  execute: async (input) => {
    if (!amapEnabled) {
      return { found: false, note: '高德服务未配置：需要设置 AMAP_WEB_KEY。不要编造用户的位置。' };
    }

    const origin = resolveOrigin(input);
    if (!origin) return { found: false, note: missingOriginNote('resolve') };

    // Android reports WGS-84; Amap expects GCJ-02. Skipping this lands the
    // address 300–600m away in mainland China.
    const coord = toGcj02(origin.lat, origin.lng);

    try {
      const place = await reverseGeocode(coord);
      if (!place) return { found: false, note: '高德未返回该坐标的地址' };

      const tag = await inferPlaceTag({
        ...coord,
        poiType: place.poiType,
        poiName: place.poiName,
      });

      return {
        found: true,
        address: place.address,
        city: place.city,
        district: place.district,
        poiName: place.poiName,
        placeTag: tag.tag,
        tagReason: tag.reason,
      };
    } catch (error) {
      return {
        found: false,
        note: `地址解析失败：${error instanceof Error ? error.message : '未知错误'}`,
      };
    }
  },
});

export const searchNearbyPlaces = createTool({
  id: 'search_nearby_places',
  description:
    'Find places near the user (restaurants, coffee, supermarkets, pharmacies, subway, parking, hotels…). Returns name, address, distance and phone, sorted by distance. Use this for any "附近/最近/找个" request instead of guessing.',
  inputSchema: z.object({
    keywords: z.string().optional().describe('Free text, e.g. 火锅 / 咖啡 / 药店'),
    category: z
      .enum(['dining', 'coffee', 'supermarket', 'convenience', 'gym', 'hospital', 'pharmacy', 'subway', 'bus', 'parking', 'bank', 'hotel', 'cinema'])
      .optional()
      .describe('Category shortcut when the user names a type rather than a dish'),
    radiusMeters: z.number().min(100).max(50000).default(2000),
    limit: z.number().min(1).max(20).default(8),
  }),
  outputSchema: z.object({
    results: z.array(
      z.object({
        name: z.string(),
        address: z.string(),
        distanceMeters: z.number(),
        type: z.string(),
        phone: z.string().optional(),
      }),
    ),
    note: z.string().optional(),
  }),
  execute: async (input) => {
    if (!amapEnabled) {
      return { results: [], note: '高德服务未配置：需要设置 AMAP_WEB_KEY。请如实告知用户无法搜索附近。' };
    }
    if (!input.keywords && !input.category) {
      return { results: [], note: '需要关键词或分类才能搜索' };
    }

    const origin = resolveOrigin();
    if (!origin) return { results: [], note: missingOriginNote('nearby') };

    const coord = toGcj02(origin.lat, origin.lng);

    try {
      const places = await searchNearby({
        lat: coord.lat,
        lng: coord.lng,
        keywords: input.keywords,
        types: input.category ? AMAP_TYPES[input.category] : undefined,
        radius: input.radiusMeters,
        limit: input.limit,
      });

      return {
        results: places.map((place) => ({
          name: place.name,
          address: place.address,
          distanceMeters: Math.round(place.distance),
          type: place.type,
          phone: place.tel,
        })),
        note: places.length === 0 ? '附近没有找到匹配的地点' : undefined,
      };
    } catch (error) {
      return {
        results: [],
        note: `搜索失败：${error instanceof Error ? error.message : '未知错误'}`,
      };
    }
  },
});

export const routeEstimate = createTool({
  id: 'estimate_route',
  description:
    'Estimate travel distance and time from the user to a destination address or place name. Use before scheduling anything ("leaving in 30 min") or answering "去 X 要多久".',
  inputSchema: z.object({
    destination: z.string().describe('Address or place name, e.g. 首都机场T3 / 上海市静安区南京西路1266号'),
    mode: z.enum(['driving', 'walking']).default('driving'),
  }),
  outputSchema: z.object({
    found: z.boolean(),
    summary: z.string().optional(),
    distanceMeters: z.number().optional(),
    durationMinutes: z.number().optional(),
    note: z.string().optional(),
  }),
  execute: async (input) => {
    if (!amapEnabled) {
      return { found: false, note: '高德服务未配置：需要设置 AMAP_WEB_KEY' };
    }

    const origin = resolveOrigin();
    if (!origin) return { found: false, note: missingOriginNote('route') };

    const coord = toGcj02(origin.lat, origin.lng);

    try {
      const target = await geocodeAddress(input.destination);
      if (!target) return { found: false, note: `找不到「${input.destination}」这个地点` };

      const route = await estimateRoute({
        from: coord,
        to: { lat: target.lat, lng: target.lng },
        mode: input.mode,
      });
      if (!route) return { found: false, note: '高德未返回可用路线' };

      return {
        found: true,
        summary: route.summary,
        distanceMeters: route.distanceMeters,
        durationMinutes: Math.round(route.durationSeconds / 60),
      };
    } catch (error) {
      return {
        found: false,
        note: `路线规划失败：${error instanceof Error ? error.message : '未知错误'}`,
      };
    }
  },
});

export const localWeather = createTool({
  id: 'local_weather',
  description:
    'Current local weather by city (temperature, condition, wind, humidity). For "外面冷吗" / "要带伞吗" style questions about right now.',
  inputSchema: z.object({
    city: z.string().optional().describe('City name; omit to use the device snapshot city'),
  }),
  outputSchema: z.object({
    found: z.boolean(),
    city: z.string().optional(),
    weather: z.string().optional(),
    temperature: z.string().optional(),
    wind: z.string().optional(),
    humidity: z.string().optional(),
    note: z.string().optional(),
  }),
  execute: async (input) => {
    if (!amapEnabled) {
      return { found: false, note: '高德服务未配置：需要设置 AMAP_WEB_KEY' };
    }

    const snapshot = getLiveSnapshot();
    const city = input.city ?? snapshot?.location?.city;
    if (!city) return { found: false, note: '不知道城市：请先确认用户在哪个城市' };

    try {
      const weather = await getLocalWeather({ city });
      if (!weather) return { found: false, note: `高德没有「${city}」的天气数据` };
      return {
        found: true,
        city: weather.city,
        weather: weather.weather,
        temperature: weather.temperature,
        wind: `${weather.windDirection}风 ${weather.windPower}级`,
        humidity: weather.humidity,
      };
    } catch (error) {
      return {
        found: false,
        note: `天气查询失败：${error instanceof Error ? error.message : '未知错误'}`,
      };
    }
  },
});

export const locationTools = {
  resolve_location: resolveLocation,
  search_nearby_places: searchNearbyPlaces,
  estimate_route: routeEstimate,
  local_weather: localWeather,
};
