import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { PanelRegistry } from "../config/panels.js";
import { pteroRequest } from "../pterodactyl/client.js";
import { fail, ok, sealed } from "./common.js";
import type { VersionGate } from "./gate.js";

function mask(key?: string): string | null {
  if (!key) return null;
  if (key.length <= 9) return "…";
  return `${key.slice(0, 5)}…${key.slice(-4)}`;
}

async function probe(fn: () => Promise<unknown>): Promise<{ ok: boolean; error?: string }> {
  try {
    await fn();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function testPanel(
  registry: PanelRegistry,
  gate: VersionGate,
  name: string,
): Promise<Record<string, unknown>> {
  const resolved = await registry.resolve({ panel: name });
  const panel = await registry.ensureVersion(resolved, { refresh: true });
  const out: Record<string, unknown> = { panel: name, baseUrl: panel.baseUrl };
  out.apiVersion = panel.apiVersion ?? "unknown";
  if (name === (registry.getActive() ?? registry.list().find((p) => p.default)?.name)) {
    gate.apply(panel.apiVersion);
  }
  if (panel.clientKey) {
    out.client = await probe(() =>
      pteroRequest(panel, "client", "GET", "", { query: { per_page: 1 } }),
    );
  }
  if (panel.applicationKey) {
    out.application = await probe(() =>
      pteroRequest(panel, "application", "GET", "/users", { query: { per_page: 1 } }),
    );
  }
  if (!panel.clientKey && !panel.applicationKey) out.note = "panel has no API keys";
  return out;
}

export function registerPanelTools(
  server: McpServer,
  registry: PanelRegistry,
  gate: VersionGate,
): void {
  // A sealed process is handed one identity per session and keeps it: adding a
  // panel, removing one, or switching the active one all change whose key the
  // next call carries, which is not the model's decision to make.
  if (!sealed) {
    registerPanelWriteTools(server, registry, gate);
    registerPanelSwitchTools(server, registry, gate);
  }
  registerPanelReadTools(server, registry, gate);
}

/** The tools that hand this process a key, or change which one it uses. */
function registerPanelWriteTools(
  server: McpServer,
  registry: PanelRegistry,
  gate: VersionGate,
): void {
  server.registerTool(
    "panel_add",
    {
      title: "Add or update a panel",
      description:
        "Register a Pterodactyl panel by name with its base URL and API key(s). Persisted locally (chmod 600). Re-adding the same name updates it.",
      inputSchema: {
        name: z.string().min(1),
        baseUrl: z.string().url(),
        clientKey: z.string().optional().describe("Client API key, starts with ptlc_"),
        applicationKey: z
          .string()
          .optional()
          .describe("Application (admin) API key, starts with ptla_"),
        makeDefault: z.boolean().optional(),
        apiVersion: z
          .enum(["auto", "1", "2"])
          .optional()
          .describe(
            "Panel API major version: 1 (Pterodactyl 1.x) or 2 (2.0). Default auto detects it.",
          ),
        test: z
          .boolean()
          .optional()
          .describe("Validate the key(s) against the panel before returning (default true)."),
      },
    },
    async (args) => {
      try {
        if (!args.clientKey && !args.applicationKey) {
          return fail("provide at least one of clientKey (ptlc_) or applicationKey (ptla_).");
        }
        await registry.add({
          name: args.name,
          baseUrl: args.baseUrl,
          clientKey: args.clientKey,
          applicationKey: args.applicationKey,
          default: args.makeDefault,
          apiVersion: args.apiVersion,
        });
        const result: Record<string, unknown> = { added: args.name };
        if (args.test !== false) result.test = await testPanel(registry, gate, args.name);
        else await gate.refresh(registry);
        return ok(result);
      } catch (e) {
        return fail(e);
      }
    },
  );
}

/** Reporting only: what is configured, and whether it answers. */
function registerPanelReadTools(
  server: McpServer,
  registry: PanelRegistry,
  gate: VersionGate,
): void {
  server.registerTool(
    "panel_list",
    {
      title: "List panels",
      description: "List registered panels. API keys are masked.",
      inputSchema: {},
    },
    async () => {
      try {
        const active = registry.getActive();
        const panels = registry.list().map((p) => ({
          name: p.name,
          baseUrl: p.baseUrl,
          clientKey: mask(p.clientKey),
          applicationKey: mask(p.applicationKey),
          default: p.default ?? false,
          active: p.name === active,
          apiVersion:
            p.apiVersion && p.apiVersion !== "auto"
              ? p.apiVersion
              : (p.detectedApiVersion ?? "unknown"),
        }));
        return ok({ count: panels.length, active: active ?? null, panels });
      } catch (e) {
        return fail(e);
      }
    },
  );

  registerPanelTestTool(server, registry, gate);
}

/** Changing which saved panel is in use. */
function registerPanelSwitchTools(
  server: McpServer,
  registry: PanelRegistry,
  gate: VersionGate,
): void {
  server.registerTool(
    "panel_remove",
    {
      title: "Remove a panel",
      description: "Delete a registered panel by name.",
      inputSchema: { name: z.string() },
    },
    async ({ name }) => {
      try {
        const removed = await registry.remove(name);
        return ok(
          removed ? { removed: name } : { removed: null, message: `no panel named '${name}'` },
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "panel_use",
    {
      title: "Set active panel",
      description:
        "Set the active panel for this session. Tools called without an explicit panel arg use it.",
      inputSchema: { name: z.string() },
    },
    async ({ name }, extra) => {
      try {
        if (!registry.get(name)) return fail(`unknown panel: ${name}`);
        const before = registry.cachedVersion();
        await registry.setActive(name);
        const apiVersion = await gate.refresh(registry);
        // Sent with this response too: the Worker has no open stream for the gate's own notice.
        if (apiVersion !== before) {
          await extra.sendNotification({ method: "notifications/tools/list_changed" });
        }
        return ok({ active: name, apiVersion: apiVersion ?? "unknown" });
      } catch (e) {
        return fail(e);
      }
    },
  );
}

function registerPanelTestTool(
  server: McpServer,
  registry: PanelRegistry,
  gate: VersionGate,
): void {
  server.registerTool(
    "panel_test",
    {
      title: "Test panel credentials",
      description:
        "Check which API keys work for a panel by making a lightweight request to each API.",
      inputSchema: { name: z.string().optional() },
    },
    async ({ name }) => {
      try {
        const target = name ?? registry.getActive() ?? registry.list().find((p) => p.default)?.name;
        if (!target) return fail("no panel specified and no active or default panel.");
        return ok(await testPanel(registry, gate, target));
      } catch (e) {
        return fail(e);
      }
    },
  );
}
