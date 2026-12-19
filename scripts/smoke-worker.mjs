// Smoke test for the Cloudflare Worker entry, against `wrangler dev`: node scripts/smoke-worker.mjs <url> [token]
// Checks that the active panel stays with its session although every request builds a new server.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

const url = new URL(process.argv[2] ?? "http://127.0.0.1:8787/mcp");
const token = process.argv[3];
const init = token ? { headers: { Authorization: `Bearer ${token}` } } : {};

function assert(cond, msg) {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
}

async function open() {
  const client = new Client({ name: "smoke-worker", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(url, { requestInit: init });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    assert(!r.isError, `${name}: ${JSON.stringify(r.content)}`);
    return JSON.parse(r.content[0].text);
  };
  return { client, transport, call };
}

const a = await open();
const b = await open();
assert(a.transport.sessionId && a.transport.sessionId !== b.transport.sessionId, "own session ids");

await a.call("panel_add", { name: "one", baseUrl: "https://one.invalid", clientKey: "ptlc_x", apiVersion: "1", test: false, makeDefault: true });
await a.call("panel_add", { name: "two", baseUrl: "https://two.invalid", clientKey: "ptlc_y", apiVersion: "2", test: false });

let changed = 0;
a.client.setNotificationHandler(ToolListChangedNotificationSchema, () => void changed++);
const names = async (c) => (await c.client.listTools()).tools.map((t) => t.name);
assert(!(await names(a)).some((n) => n.startsWith("adminapi_")), "1.x panel hides the Admin API");
await a.call("panel_use", { name: "two" });
assert(changed > 0, "the client is told that the tool list changed");
assert((await names(a)).some((n) => n.startsWith("adminapi_")), "2.0 panel shows the Admin API");

for (let i = 0; i < 5; i++) assert((await a.call("panel_list")).active === "two", "active panel kept");
const other = await b.call("panel_list");
assert(other.active === null && other.count === 2, "another session shares panels, not the choice");

const bad = await a.client.callTool({ name: "panel_use", arguments: { name: "none" } });
assert(bad.isError, "unknown panel is refused");
await a.call("panel_remove", { name: "two" });
assert((await a.call("panel_list")).active === null, "removing the active panel clears the choice");
await a.call("panel_remove", { name: "one" });
assert((await fetch(url, init)).status === 405, "no stream on GET");
await a.transport.terminateSession();
await a.client.close();
await b.client.close();
console.log("worker smoke test passed");
