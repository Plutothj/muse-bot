import type { Hono } from 'hono';
import type { HonoBindings, HonoVariables } from '@mastra/hono';
import { createNodeWebSocket } from '@hono/node-ws';

import {
  handleDeviceFrame,
  registerDeviceSocket,
  unregisterDeviceSocket,
} from './deviceHub.js';

/**
 * Registers `GET /v1/ws` on the Hono app.
 *
 * Auth mirrors the REST routes: `Authorization: Bearer <BOT_API_TOKEN>` or a
 * `token` query parameter (browsers cannot set headers on a WebSocket).
 */
export function createDeviceUpgrade(app: Hono<{ Bindings: HonoBindings; Variables: HonoVariables }>) {
  const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });
  const apiToken = process.env.BOT_API_TOKEN;

  app.get(
    '/v1/ws',
    upgradeWebSocket((c) => {
      if (apiToken) {
        const header = c.req.header('Authorization');
        const token = c.req.query('token');
        if (header !== `Bearer ${apiToken}` && token !== apiToken) {
          // Returning no handlers lets the server reject the upgrade body.
          return {};
        }
      }

      const deviceId = c.req.query('deviceId') ?? `anon-${crypto.randomUUID()}`;
      const platform = c.req.query('platform') ?? 'android';
      const userId = c.req.query('userId') ?? 'owner';

      return {
        onOpen(_event, ws) {
          registerDeviceSocket({ deviceId, platform, userId, ws });
        },
        onMessage(event, _ws) {
          handleDeviceFrame(deviceId, String(event.data));
        },
        onClose() {
          unregisterDeviceSocket(deviceId);
        },
        onError(error) {
          console.warn(`[ws] ${deviceId} error`, error);
          unregisterDeviceSocket(deviceId);
        },
      };
    }),
  );

  return { injectWebSocket };
}
