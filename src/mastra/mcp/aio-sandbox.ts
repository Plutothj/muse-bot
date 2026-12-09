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

/**
 * The subset the supervisor keeps for itself.
 *
 * The full set is 32 schemas: real money on every turn, and — worse — it lets
 * the supervisor start driving a browser instead of delegating. It only needs to
 * *look* at things to decide what to do; anything that writes, executes or
 * drives a browser belongs to `builderSubAgent` / `researchSubAgent` via
 * `dispatch_parallel_plan`.
 *
 * Deliberately read-only, so a main-thread turn that needs to change the
 * sandbox filesystem has to delegate — which is what the prompt already asks for.
 */
const SUPERVISOR_TOOL_NAMES = new Set([
  'sandbox_sandbox_get_context',
  'sandbox_sandbox_get_packages',
  'sandbox_sandbox_load_skill',
  'sandbox_sandbox_convert_to_markdown',
  'sandbox_browser_get_text',
  'sandbox_browser_get_markdown',
  'sandbox_browser_get_info',
]);

export async function getSupervisorSandboxTools(): Promise<AioSandboxTools> {
  const tools = await getAioSandboxTools();
  const picked: Record<string, unknown> = {};
  for (const [name, tool] of Object.entries(tools)) {
    if (SUPERVISOR_TOOL_NAMES.has(name)) picked[name] = tool;
  }
  const total = Object.keys(tools).length;
  if (total > 0) {
    console.log(`[aio-sandbox] supervisor gets ${Object.keys(picked).length}/${total} tools`);
  }
  return picked as AioSandboxTools;
}

/**
 * Tools the research lane must not have.
 *
 * Research is a read-only lane: shell, arbitrary code and file writes have no
 * business in it, and a prompt-injected page must not be able to turn "summarize
 * this article" into "write a script and run it". Browser navigation, clicks and
 * form fills stay available because login-walled and dynamically rendered pages
 * cannot be read without them.
 */
const RESEARCH_BLOCKED_TOOL_NAMES = new Set([
  'sandbox_sandbox_execute_bash',
  'sandbox_sandbox_execute_code',
  'sandbox_sandbox_file_operations',
  'sandbox_sandbox_str_replace_editor',
  'sandbox_browser_gui_execute_action',
]);

export function filterResearchSandboxTools(tools: AioSandboxTools): AioSandboxTools {
  const picked: Record<string, unknown> = {};
  for (const [name, tool] of Object.entries(tools)) {
    if (!RESEARCH_BLOCKED_TOOL_NAMES.has(name)) picked[name] = tool;
  }
  return picked as AioSandboxTools;
}
