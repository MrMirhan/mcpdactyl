// End-to-end stdio smoke test. Spawns the built server, lists tools, and exercises
// the panel registry against a throwaway config dir. No real Pterodactyl panel needed.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

const dir = mkdtempSync(join(tmpdir(), "mcpdactyl-smoke-"));
let client;

function assert(cond, msg) {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
}
function textOf(res) {
  return res.content[0].text;
}

try {
  const transport = new StdioClientTransport({
    command: "node",
    args: ["dist/index.js"],
    env: { ...process.env, MCPDACTYL_CONFIG_DIR: dir },
  });
  client = new Client({ name: "smoke", version: "0.0.0" });
  await client.connect(transport);

  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  console.log("tools:", names.join(", "));
  const expected = [
    "panel_add",
    "panel_list",
    "panel_remove",
    "panel_test",
    "panel_use",
    "server_command",
    "server_get",
    "server_list",
    "server_power",
    "server_resources",
    "server_rename",
    "server_console_tail",
    "files_read",
    "files_write",
    "db_create",
    "schedule_create",
    "schedule_task_create",
    "network_list",
    "backup_create",
    "subuser_create",
    "account_get",
    "permissions_list",
  ];
  for (const name of expected) assert(names.includes(name), `tool present: ${name}`);
  assert(names.length >= 60, `full client surface registered, got ${names.length}`);

  const add = await client.callTool({
    name: "panel_add",
    arguments: {
      name: "t1",
      baseUrl: "https://panel.example.com/",
      clientKey: "ptlc_abc1234567",
      test: false,
    },
  });
  console.log("panel_add ->", textOf(add));
  assert(!add.isError, "panel_add not error");

  const list = await client.callTool({ name: "panel_list", arguments: {} });
  const parsed = JSON.parse(textOf(list));
  assert(parsed.count === 1, "one panel listed");
  assert(parsed.panels[0].name === "t1", "panel name t1");
  assert(parsed.panels[0].baseUrl === "https://panel.example.com", "baseUrl normalized");
  assert(parsed.panels[0].clientKey === "ptlc_…4567", `key masked, got ${parsed.panels[0].clientKey}`);
  assert(parsed.panels[0].default === true, "first panel is default");

  const use = await client.callTool({ name: "panel_use", arguments: { name: "t1" } });
  assert(!use.isError, "panel_use ok");

  const unknown = await client.callTool({
    name: "server_list",
    arguments: { panel: "nope" },
  });
  assert(unknown.isError === true, "unknown panel errors");

  const noKeyType = await client.callTool({
    name: "server_get",
    arguments: {
      server: "abc",
      baseUrl: "https://x.example.com",
      applicationKey: "ptla_only",
      // no clientKey -> client tool must complain
    },
  });
  assert(noKeyType.isError === true, "missing client key errors");
  assert(/no client API key/.test(textOf(noKeyType)), "missing-key message");

  assert(!names.some((n) => n.startsWith("admin_")), "default mode excludes admin tools");

  // MCPDACTYL_TOOLS=all exposes the admin surface too.
  const adminClient = new Client({ name: "smoke-admin", version: "0.0.0" });
  await adminClient.connect(
    new StdioClientTransport({
      command: "node",
      args: ["dist/index.js"],
      env: { ...process.env, MCPDACTYL_CONFIG_DIR: dir, MCPDACTYL_TOOLS: "all" },
    }),
  );
  try {
    const adminNames = (await adminClient.listTools()).tools.map((t) => t.name);
    for (const n of ["admin_user_create", "admin_server_create", "admin_node_create", "admin_location_list"]) {
      assert(adminNames.includes(n), `admin tool present in all mode: ${n}`);
    }
    assert(adminNames.length >= 110, `client+admin surface in all mode, got ${adminNames.length}`);
    console.log(`admin mode: ${adminNames.length} tools`);
    assert(!adminNames.some((n) => n.startsWith("adminapi_")), "Admin API hidden while the version is unknown");

    // A panel pinned to 2.0 swaps the 1.x nest tools for the Admin API, and the client is told.
    let changed = false;
    adminClient.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changed = true;
    });
    const pinned = await adminClient.callTool({
      name: "panel_add",
      arguments: { name: "v2", baseUrl: "https://v2.example.com", clientKey: "ptlc_root", apiVersion: "2", makeDefault: true, test: false },
    });
    assert(!pinned.isError, "pinned panel_add ok");
    await new Promise((r) => setTimeout(r, 200));
    const v2Names = (await adminClient.listTools()).tools.map((t) => t.name);
    assert(v2Names.includes("adminapi_get_settings"), "Admin API shown for a 2.0 panel");
    assert(v2Names.filter((n) => n.startsWith("adminapi_")).length === 108, "all 108 Admin API tools");
    assert(!v2Names.includes("admin_nest_list"), "nest tools hidden for a 2.0 panel");
    assert(v2Names.includes("admin_tag_list"), "tag tools shown for a 2.0 panel");
    assert(changed, "client got tools/list_changed");
    console.log(`2.0 panel: ${v2Names.length} tools`);
  } finally {
    await adminClient.close().catch(() => {});
  }

  console.log("SMOKE OK");
} finally {
  if (client) await client.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
