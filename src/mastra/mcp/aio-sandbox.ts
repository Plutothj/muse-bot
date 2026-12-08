import { MCPClient } from '@mastra/mcp';

const mcpUrl = process.env.AIO_SANDBOX_MCP_URL ?? 'http://localhost:8080/mcp';
const apiKey = process.env.AIO_SANDBOX_API_KEY;

export const aioSandboxMcp = new MCPClient({
  id: 'aio-sandbox',
  servers: {
    sandbox: {
      url: new URL(mcpUrl),
      requestInit: {
        headers: apiKey
          ? {
              'X-AIO-API-Key': apiKey,
              Authorization: `Bearer ${apiKey}`,
            }
          : {},
      },
      timeout: 60_000,
    },
  },
});

type AioSandboxTools = Awaited<ReturnType<typeof aioSandboxMcp.listTools>>;

export async function getAioSandboxTools(): Promise<AioSandboxTools> {
  try {
    const tools = await aioSandboxMcp.listTools();
    console.log(`[aio-sandbox] connected via ${mcpUrl}, ${Object.keys(tools).length} tools available`);
    return tools;
  } catch (error) {
    console.warn(
      `[aio-sandbox] MCP tools unavailable at ${mcpUrl} — start the AIO Sandbox container and restart the dev server.`,
      error,
    );
    return {} as AioSandboxTools;
  }
}
