import { serve } from '@hono/node-server';
import { MastraServer } from '@mastra/hono';

import app, { injectWebSocket } from './app.js';
import { mastra } from './mastra/index.js';
import { stopScheduler } from './services/cronScheduler.js';

const server = new MastraServer({ app, mastra });

await server.init();

const httpServer = serve(
  {
    fetch: app.fetch,
    port: Number(process.env.PORT ?? 3000),
  },
  (info) => {
    console.log(`Server is running on http://localhost:${info.port}`);
    console.log(`[ws] device channel ready at ws://localhost:${info.port}/v1/ws?deviceId=...`);
  },
);

// Attach the WebSocket upgrade handler to the raw HTTP server.
injectWebSocket(httpServer as never);

const shutdown = (signal: string) => {
  console.log(`[server] ${signal} received, stopping scheduler`);
  stopScheduler();
  httpServer.close(() => process.exit(0));
  // Do not hang forever on lingering keep-alive sockets.
  setTimeout(() => process.exit(0), 5000).unref?.();
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
