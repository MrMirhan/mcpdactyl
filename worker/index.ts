import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { PanelRegistry } from "../src/config/panels.js";
import { normalizeToolsMode, registerCore } from "../src/register.js";
import { SharedPanelStore, type StateEnv } from "./panel-state.js";

export { PanelState } from "./panel-state.js";

interface Env extends StateEnv {
  MCPDACTYL_TOOLS?: string;
  MCPDACTYL_PANELS?: string;
  MCPDACTYL_HTTP_TOKEN?: string;
}

const SESSION = "mcp-session-id";
const SESSION_ID = /^[\x21-\x7e]{1,256}$/;

function rpcError(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status });
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

/**
 * Remote MCP server on Cloudflare Workers. Every request builds its own server, so a session
 * leaves nothing behind; only the active panel is kept, in the shared PanelState object.
 * The WebSocket console tool is omitted (the Node `ws` package is not available on Workers).
 */
async function handleMcp(request: Request, env: Env): Promise<Response> {
  const sent = request.headers.get(SESSION);
  if (sent !== null && !SESSION_ID.test(sent)) return rpcError(400, -32600, "Bad Mcp-Session-Id");
  const stub = env.PANEL_STATE.get(env.PANEL_STATE.idFromName("shared"));

  if (request.method === "DELETE") {
    if (sent) await stub.saveActive(sent, undefined);
    return new Response(null, { status: 200 });
  }
  // No server-initiated stream: there is no server between two requests.
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });
  }

  const registry = new PanelRegistry(new SharedPanelStore(stub, sent, env.MCPDACTYL_PANELS));
  await registry.ensureLoaded();
  const server = new McpServer(
    { name: "mcpdactyl", version: "0.1.0" },
    { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );
  const gate = registerCore(server, registry, normalizeToolsMode(env.MCPDACTYL_TOOLS));
  await gate.refresh(registry);

  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await server.connect(transport);
  const response = await transport.handleRequest(request);
  if (sent) return response;
  const headers = new Headers(response.headers);
  headers.set(SESSION, crypto.randomUUID());
  return new Response(response.body, { status: response.status, headers });
}

/** Optional static bearer gate. If MCPDACTYL_HTTP_TOKEN is set, every request must carry it. */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const token = env.MCPDACTYL_HTTP_TOKEN;
    if (token) {
      const provided = request.headers.get("Authorization") ?? "";
      if (!constantTimeEqual(provided, `Bearer ${token}`)) {
        return rpcError(401, -32001, "Unauthorized");
      }
    }
    if (new URL(request.url).pathname !== "/mcp") return new Response("Not found", { status: 404 });
    return handleMcp(request, env);
  },
};
