import { describe, expect, it } from "vitest";
import {
  PanelRegistry,
  type PanelProfile,
  type PanelStore,
} from "../src/config/panels.js";

class MemStore implements PanelStore {
  private panels: PanelProfile[] = [];
  async load(): Promise<PanelProfile[]> {
    return this.panels.map((p) => ({ ...p }));
  }
  async save(panels: PanelProfile[]): Promise<void> {
    this.panels = panels.map((p) => ({ ...p }));
  }
}

const reg = () => new PanelRegistry(new MemStore());

describe("PanelRegistry", () => {
  it("makes the first added panel default and resolves it", async () => {
    const r = reg();
    await r.add({
      name: "a",
      baseUrl: "https://a.example.com/",
      clientKey: "ptlc_a",
    });
    const res = await r.resolve({});
    expect(res.name).toBe("a");
    expect(res.baseUrl).toBe("https://a.example.com");
  });

  it("normalizes the base url by stripping /api", async () => {
    const r = reg();
    await r.add({
      name: "a",
      baseUrl: "https://a.example.com/api/client",
      clientKey: "ptlc_a",
    });
    expect(r.get("a")?.baseUrl).toBe("https://a.example.com");
  });

  it("resolves in order: explicit > active > default", async () => {
    const r = reg();
    await r.add({
      name: "a",
      baseUrl: "https://a",
      clientKey: "k",
      default: true,
    });
    await r.add({ name: "b", baseUrl: "https://b", clientKey: "k" });
    expect((await r.resolve({})).name).toBe("a");
    await r.setActive("b");
    expect((await r.resolve({})).name).toBe("b");
    expect((await r.resolve({ panel: "a" })).name).toBe("a");
  });

  it("treats inline creds as an ephemeral panel that wins", async () => {
    const r = reg();
    await r.add({
      name: "a",
      baseUrl: "https://a",
      clientKey: "k",
      default: true,
    });
    const res = await r.resolve({
      panel: "a",
      inline: { baseUrl: "https://inline", clientKey: "ptlc_inline" },
    });
    expect(res.name).toBe("(inline)");
    expect(res.ephemeral).toBe(true);
    expect(res.baseUrl).toBe("https://inline");
  });

  it("throws on an unknown panel", async () => {
    const r = reg();
    await expect(r.resolve({ panel: "nope" })).rejects.toThrow(/unknown panel/);
  });

  it("throws when no panel is selected", async () => {
    const r = reg();
    await expect(r.resolve({})).rejects.toThrow(/no panel selected/);
  });

  it("reassigns default after removing the default panel", async () => {
    const r = reg();
    await r.add({ name: "a", baseUrl: "https://a", clientKey: "k" });
    await r.add({ name: "b", baseUrl: "https://b", clientKey: "k" });
    expect(await r.remove("a")).toBe(true);
    expect((await r.resolve({})).name).toBe("b");
  });
});

describe("a registry locked to one session", () => {
  const seeded = {
    name: "(session)",
    baseUrl: "https://panel.example.com",
    clientKey: "ptlc_belongs_to_this_person",
  };

  it("resolves to the seeded panel with no arguments", async () => {
    const registry = new PanelRegistry(new MemStore());
    registry.lockTo(seeded);

    const resolved = await registry.resolve({});
    expect(resolved.clientKey).toBe("ptlc_belongs_to_this_person");
    expect(registry.isLocked()).toBe(true);
  });

  it("ignores credentials passed in a tool call", async () => {
    // The whole point: a model that names a key changes nothing.
    const registry = new PanelRegistry(new MemStore());
    registry.lockTo(seeded);

    const resolved = await registry.resolve({
      inline: {
        baseUrl: "https://elsewhere.example",
        clientKey: "ptlc_somebody_else",
      },
    });

    expect(resolved.baseUrl).toBe("https://panel.example.com");
    expect(resolved.clientKey).toBe("ptlc_belongs_to_this_person");
  });

  it("ignores a panel named in a tool call", async () => {
    const registry = new PanelRegistry(new MemStore());
    registry.lockTo(seeded);

    const resolved = await registry.resolve({ panel: "some-other-panel" });
    expect(resolved.clientKey).toBe("ptlc_belongs_to_this_person");
  });

  it("never writes a session key to the shared store", async () => {
    const store = new MemStore();
    const registry = new PanelRegistry(store);
    registry.lockTo(seeded);

    await registry.add({
      name: "x",
      baseUrl: "https://x.example",
      clientKey: "ptlc_x",
    });

    expect(await store.load()).toEqual([]);
  });

  it("does not read panels somebody else saved", async () => {
    const store = new MemStore();
    await store.save([
      {
        name: "shared",
        baseUrl: "https://shared.example",
        clientKey: "ptlc_shared",
        default: true,
      },
    ]);
    const registry = new PanelRegistry(store);
    registry.lockTo(seeded);

    expect(registry.list()).toHaveLength(1);
    expect((await registry.resolve({})).clientKey).toBe(
      "ptlc_belongs_to_this_person",
    );
  });
});
