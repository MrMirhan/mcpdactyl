import { afterEach, describe, expect, it, vi } from "vitest";
import { ADMIN_OPS } from "../src/tools/admin/definitions.js";
import { registerAdminApiTools } from "../src/tools/admin/register.js";
import { fakeServer, registryWith, routeFetch } from "./helpers.js";

const NAME_OK = /^[A-Za-z0-9_.-]{1,64}$/;
const panel = {
  name: "p",
  baseUrl: "https://p.example.com",
  clientKey: "ptlc_root",
  apiVersion: "2" as const,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

function setup() {
  const { server, tools } = fakeServer();
  const { registry } = registryWith(panel);
  registerAdminApiTools(server, registry);
  return tools;
}

/** Every property name a zod schema would put into the tool's JSON schema. */
function keysOf(type: unknown, found: string[] = []): string[] {
  const t = type as { _def?: Record<string, unknown>; shape?: Record<string, unknown> };
  const def = t._def ?? {};
  const shape =
    typeof def.shape === "function" ? (def.shape as () => Record<string, unknown>)() : undefined;
  if (shape) {
    for (const [k, v] of Object.entries(shape)) {
      found.push(k);
      keysOf(v, found);
    }
  }
  for (const inner of [
    def.innerType,
    def.type,
    def.valueType,
    ...(Array.isArray(def.options) ? def.options : []),
  ]) {
    if (inner) keysOf(inner, found);
  }
  return found;
}

describe("Admin API tools", () => {
  it("registers one tool per operation of the 2.0 Admin API", () => {
    const tools = setup();
    expect(ADMIN_OPS).toHaveLength(108);
    expect(tools.size).toBe(108);
    expect(new Set(ADMIN_OPS.map((o) => `${o.method} ${o.path}`)).size).toBe(108);
  });

  it("leaves out the routes that only accept a panel session", () => {
    const names = ADMIN_OPS.map((o) => o.tool);
    expect(names).not.toContain("adminapi_get_node_configuration");
    expect(names).not.toContain("adminapi_create_node_deploy_token");
    expect(names).not.toContain("adminapi_install_extension");
  });

  it("does not require list filters or paging", () => {
    const required = ADMIN_OPS.flatMap((o) => o.query ?? []).filter(
      (q) => q.required && /^(filter\[|sort$|per_page$)/.test(q.name),
    );
    expect(required).toEqual([]);
  });

  it("only uses tool and property names an LLM API accepts", () => {
    const tools = setup();
    for (const [name, tool] of tools) {
      expect(name, name).toMatch(NAME_OK);
      for (const key of Object.keys(tool.config.inputSchema ?? {}))
        expect(key, `${name}.${key}`).toMatch(NAME_OK);
      for (const key of keysOf({ _def: { shape: () => tool.config.inputSchema } })) {
        expect(key, `${name} nested ${key}`).toMatch(NAME_OK);
      }
    }
  });

  it("sends a path parameter, a query filter and the root key to /api/admin", async () => {
    const calls = routeFetch({ "GET /api/admin/servers/abc/databases": () => ({ data: [] }) });
    const res = await setup()
      .get("adminapi_list_server_databases")
      ?.handler({ server: "abc", include: "host" });
    expect(res?.isError).toBeUndefined();
    expect(calls[0]?.url).toBe(
      "https://p.example.com/api/admin/servers/abc/databases?include=host",
    );
    expect(calls[0]?.headers.Authorization).toBe("Bearer ptlc_root");
  });

  it("maps bracketed filters to plain argument names", async () => {
    const calls = routeFetch({ "GET /api/admin/users": () => ({ data: [] }) });
    const tool = setup().get("adminapi_list_users");
    expect(Object.keys(tool?.config.inputSchema ?? {})).toContain("filter_email");
    await tool?.handler({ filter_email: "a@b.c", per_page: 5, page: 2 });
    const url = new URL(calls[0]?.url ?? "");
    expect(url.searchParams.get("filter[email]")).toBe("a@b.c");
    expect(url.searchParams.get("per_page")).toBe("5");
    expect(url.searchParams.get("page")).toBe("2");
  });

  it("flattens a JSON body into arguments", async () => {
    const calls = routeFetch({ "PUT /api/admin/servers/7/build": () => ({}) });
    await setup()
      .get("adminapi_update_server_build")
      ?.handler({ server: "7", allocation_id: 3, memory: 2048 });
    expect(calls[0]?.body).toEqual({ allocation_id: 3, memory: 2048 });
  });

  it("carries a body with colon keys as one object", async () => {
    const calls = routeFetch({ "PUT /api/admin/settings/advanced": () => ({}) });
    const tool = setup().get("adminapi_update_advanced_settings");
    expect(Object.keys(tool?.config.inputSchema ?? {})).toContain("body");
    await tool?.handler({ body: { "recaptcha:enabled": true } });
    expect(calls[0]?.body).toEqual({ "recaptcha:enabled": true });
  });

  it("uploads a file as multipart, decoding base64", async () => {
    const calls = routeFetch({ "POST /api/admin/eggs/import": () => ({}) });
    await setup()
      .get("adminapi_import_egg")
      ?.handler({ import_file: btoa("filebytes") });
    const form = calls[0]?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    const file = form.get("import_file") as File;
    expect(await file.text()).toBe("filebytes");
  });

  it("sends an egg file given as JSON text without decoding it", async () => {
    const calls = routeFetch({ "POST /api/admin/eggs/import": () => ({}) });
    await setup().get("adminapi_import_egg")?.handler({ import_file: '{"name":"x"}' });
    const file = (calls[0]?.body as FormData).get("import_file") as File;
    expect(await file.text()).toBe('{"name":"x"}');
    expect(file.type).toBe("application/json");
  });

  it("refuses to run against a 1.x panel", async () => {
    routeFetch({});
    const { server, tools } = fakeServer();
    const { registry } = registryWith({ ...panel, apiVersion: "1" });
    registerAdminApiTools(server, registry);
    const res = await tools.get("adminapi_get_settings")?.handler({});
    expect(res?.isError).toBe(true);
    expect(res?.content[0]?.text).toMatch(/needs Pterodactyl 2\.0/);
  });

  it("reports an empty answer as done", async () => {
    routeFetch({ "DELETE /api/admin/tags/4": () => new Response(null, { status: 204 }) });
    const res = await setup().get("adminapi_delete_tag")?.handler({ tag_id: 4 });
    expect(JSON.parse(res?.content[0]?.text ?? "{}")).toEqual({ done: true });
  });
});

describe("the name check", () => {
  it("really walks nested schemas", () => {
    const tool = setup().get("adminapi_create_egg");
    const keys = keysOf({ _def: { shape: () => tool?.config.inputSchema } });
    expect(keys.length).toBeGreaterThan(15);
    expect(keys).toContain("config_stop");
  });
});
