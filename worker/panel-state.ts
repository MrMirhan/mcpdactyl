import { DurableObject } from "cloudflare:workers";
import type { PanelProfile, PanelStore } from "../src/config/panels.js";

const PANELS = "panels";
const ACTIVE = "active:";
const DAY = 24 * 60 * 60 * 1000;
const IDLE_LIMIT = 30 * DAY;

export interface StateEnv {
  PANEL_STATE: DurableObjectNamespace<PanelState>;
  PANELS: KVNamespace;
}

/** A corrupt payload must not take down every session: fall back to an empty list. */
export function parsePanels(raw: string): PanelProfile[] {
  try {
    const parsed = JSON.parse(raw) as PanelProfile[] | { panels?: PanelProfile[] };
    if (Array.isArray(parsed)) return parsed;
    return parsed?.panels ?? [];
  } catch {
    return [];
  }
}

/**
 * The one Durable Object of a deployment: the saved panels and each session's active panel.
 * KV alone is not enough, because a read shortly after `panel_use` can return the old value and
 * send a command to the wrong panel. KV keeps a copy of the panels.
 */
export class PanelState extends DurableObject<StateEnv> {
  constructor(ctx: DurableObjectState, env: StateEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.get(PANELS)) !== undefined) return;
      const raw = await env.PANELS.get(PANELS);
      await ctx.storage.put(PANELS, raw ? parsePanels(raw) : []);
    });
  }

  async load(session: string | null): Promise<{ panels: PanelProfile[]; active?: string }> {
    const panels = (await this.ctx.storage.get<PanelProfile[]>(PANELS)) ?? [];
    if (!session) return { panels };
    const key = ACTIVE + session;
    const entry = await this.ctx.storage.get<{ name: string; at: number }>(key);
    if (!entry) return { panels };
    if (Date.now() - entry.at > DAY) {
      await this.ctx.storage.put(key, { name: entry.name, at: Date.now() });
    }
    return { panels, active: entry.name };
  }

  async savePanels(panels: PanelProfile[]): Promise<void> {
    await this.ctx.storage.put(PANELS, panels);
    await this.env.PANELS.put(PANELS, JSON.stringify(panels));
  }

  async saveActive(session: string, name: string | undefined): Promise<void> {
    if (name === undefined) {
      await this.ctx.storage.delete(ACTIVE + session);
      return;
    }
    await this.ctx.storage.put(ACTIVE + session, { name, at: Date.now() });
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + DAY);
    }
  }

  /** Forgets the active panel of sessions nobody used for 30 days. */
  override async alarm(): Promise<void> {
    const entries = await this.ctx.storage.list<{ at: number }>({ prefix: ACTIVE });
    let left = 0;
    for (const [key, { at }] of entries) {
      if (Date.now() - at > IDLE_LIMIT) await this.ctx.storage.delete(key);
      else left++;
    }
    if (left > 0) await this.ctx.storage.setAlarm(Date.now() + DAY);
  }
}

/** One request's view of the shared state. With a seed the panels are read-only. */
export class SharedPanelStore implements PanelStore {
  private state?: Promise<{ panels: PanelProfile[]; active?: string }>;

  constructor(
    private readonly stub: DurableObjectStub<PanelState>,
    private readonly session: string | null,
    private readonly seed?: string,
  ) {}

  private read(): Promise<{ panels: PanelProfile[]; active?: string }> {
    this.state ??= this.stub.load(this.session) as Promise<{
      panels: PanelProfile[];
      active?: string;
    }>;
    return this.state;
  }

  async load(): Promise<PanelProfile[]> {
    return this.seed ? parsePanels(this.seed) : (await this.read()).panels;
  }

  async save(panels: PanelProfile[]): Promise<void> {
    if (!this.seed) await this.stub.savePanels(panels);
  }

  async loadActive(): Promise<string | undefined> {
    return this.session ? (await this.read()).active : undefined;
  }

  async saveActive(name: string | undefined): Promise<void> {
    if (!this.session) {
      throw new Error(
        "this client sent no Mcp-Session-Id, so the choice cannot be kept. Pass `panel` on each call.",
      );
    }
    await this.stub.saveActive(this.session, name);
  }
}
