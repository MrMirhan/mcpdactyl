import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/server.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("buildServer", () => {
  it("lists the 2.0 tools on the very first tools/list, even from a slow panel", async () => {
    vi.stubEnv("MCPDACTYL_TOOLS", "all");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return new Response("{}", { status: 200 });
      }),
    );
    const server = await buildServer({
      name: "p",
      baseUrl: "https://p.example.com",
      clientKey: "ptlc_x",
    });
    const client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);

    const names = (await client.listTools()).tools.map((t) => t.name);

    expect(names).toContain("adminapi_get_settings");
    expect(names).not.toContain("admin_nest_list");
    await client.close();
  });
});
