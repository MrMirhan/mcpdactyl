import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PanelProfile } from "./config/panels.js";
import { PanelRegistry } from "./config/panels.js";
import { FilePanelStore } from "./config/store.js";
import { normalizeToolsMode, registerCore } from "./register.js";
import { registerClientConsoleTools } from "./tools/client/console.js";

/**
 * @param seed credentials belonging to one session. When given, this server talks
 *   to that panel and only that one: nothing is read from or written to the shared
 *   store, and a panel named in a tool argument is ignored. It is how a caller acts
 *   as one particular person without their key passing through the model.
 */
export async function buildServer(seed?: PanelProfile): Promise<McpServer> {
  const server = new McpServer({ name: "mcpdactyl", version: "0.1.0" });
  const registry = new PanelRegistry(new FilePanelStore());
  if (seed) {
    registry.lockTo(seed);
  } else {
    await registry.ensureLoaded();
  }

  const mode = normalizeToolsMode(process.env.MCPDACTYL_TOOLS);
  const gate = registerCore(server, registry, mode);
  // Probe before the transport connects: a client lists tools right after initialize, and
  // many never list again, so a later tools/list_changed would come too late for them.
  // The probe gives up on its own after a few seconds.
  await gate.refresh(registry);
  // Console tail uses the Node-only `ws` package, so it lives only in the Node entry.
  if (mode === "client" || mode === "all") registerClientConsoleTools(server, registry);

  return server;
}
