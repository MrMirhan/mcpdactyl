import { detectApiVersion } from "../pterodactyl/version.js";

/** Major version of the Pterodactyl Panel API a panel speaks. */
export type ApiVersion = "1" | "2";

export interface PanelProfile {
  name: string;
  baseUrl: string;
  clientKey?: string;
  applicationKey?: string;
  default?: boolean;
  /** Pin the version instead of detecting it. "auto" (or unset) detects. */
  apiVersion?: ApiVersion | "auto";
  /** Last detected version, kept so a restart does not probe again. */
  detectedApiVersion?: ApiVersion;
}

/** Pluggable persistence for panels. Node uses a file; Cloudflare Workers uses KV. */
export interface PanelStore {
  load(): Promise<PanelProfile[]>;
  save(panels: PanelProfile[]): Promise<void>;
  /** Only for a store that outlives the registry: the Worker builds a new registry per request. */
  loadActive?(): Promise<string | undefined>;
  saveActive?(name: string | undefined): Promise<void>;
}

export interface ResolvedPanel {
  name: string;
  baseUrl: string;
  clientKey?: string;
  applicationKey?: string;
  ephemeral: boolean;
  /** Pinned or detected API version; undefined until known. */
  apiVersion?: ApiVersion;
}

function versionOf(
  p: Pick<PanelProfile, "apiVersion" | "detectedApiVersion">,
): ApiVersion | undefined {
  return p.apiVersion === "1" || p.apiVersion === "2" ? p.apiVersion : p.detectedApiVersion;
}

export interface InlineCreds {
  baseUrl?: string;
  clientKey?: string;
  applicationKey?: string;
}

/** Strip trailing slashes and a trailing /api(/client|/application) so callers can paste any form. */
function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/api(\/(client|application))?$/, "");
}

export class PanelRegistry {
  private panels: PanelProfile[] = [];
  private active?: string;
  private loaded = false;
  private locked = false;
  private readonly seen = new Map<string, ApiVersion>();

  constructor(private readonly store: PanelStore) {}

  /**
   * Pins this registry to one panel for the life of a session, and stops it
   * reading or writing the shared store.
   *
   * Used when the caller supplies credentials per session, so that one person's
   * key can never be persisted to disk, offered to another session, or overridden
   * by a tool argument the model wrote.
   */
  lockTo(profile: PanelProfile): void {
    this.panels = [{ ...profile, baseUrl: normalizeBaseUrl(profile.baseUrl), default: true }];
    this.active = profile.name;
    this.loaded = true;
    this.locked = true;
  }

  isLocked(): boolean {
    return this.locked;
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.panels = await this.store.load();
    this.active = await this.store.loadActive?.();
    this.loaded = true;
  }

  list(): PanelProfile[] {
    return this.panels.map((p) => ({ ...p }));
  }

  get(name: string): PanelProfile | undefined {
    return this.panels.find((p) => p.name === name);
  }

  getActive(): string | undefined {
    return this.active;
  }

  async setActive(name: string): Promise<void> {
    if (!this.locked) await this.store.saveActive?.(name);
    this.active = name;
  }

  async add(profile: PanelProfile): Promise<void> {
    await this.ensureLoaded();
    const entry: PanelProfile = {
      ...profile,
      baseUrl: normalizeBaseUrl(profile.baseUrl),
    };
    if (entry.default) {
      for (const p of this.panels) p.default = false;
    }
    const idx = this.panels.findIndex((p) => p.name === entry.name);
    if (idx >= 0) this.panels[idx] = entry;
    else this.panels.push(entry);
    if (this.panels.length === 1) {
      const only = this.panels[0];
      if (only) only.default = true;
    }
    await this.persist();
  }

  async remove(name: string): Promise<boolean> {
    await this.ensureLoaded();
    const wasDefault = this.get(name)?.default ?? false;
    const before = this.panels.length;
    this.panels = this.panels.filter((p) => p.name !== name);
    if (this.active === name) {
      await this.store.saveActive?.(undefined);
      this.active = undefined;
    }
    const first = this.panels[0];
    if (wasDefault && first) first.default = true;
    const changed = this.panels.length !== before;
    if (changed) await this.persist();
    return changed;
  }

  async setDefault(name: string): Promise<void> {
    await this.ensureLoaded();
    let found = false;
    for (const p of this.panels) {
      p.default = p.name === name;
      if (p.default) found = true;
    }
    if (!found) throw new Error(`unknown panel: ${name}`);
    await this.persist();
  }

  /** Resolution order: inline creds > explicit name > active > default. */
  async resolve(opts: {
    panel?: string;
    inline?: InlineCreds;
  }): Promise<ResolvedPanel> {
    await this.ensureLoaded();
    if (this.locked) {
      // Credentials belong to the session, not to whoever wrote the tool call.
      // Anything inline is ignored rather than merged, so a model that names a
      // key changes nothing.
      const only = this.panels[0];
      if (!only) throw new Error("registry is locked to no panel");
      return {
        ...only,
        ephemeral: true,
        apiVersion: versionOf(only) ?? this.seen.get(only.baseUrl),
      };
    }
    const inline = opts.inline;
    if (inline?.baseUrl && (inline.clientKey || inline.applicationKey)) {
      const baseUrl = normalizeBaseUrl(inline.baseUrl);
      return {
        name: "(inline)",
        baseUrl,
        clientKey: inline.clientKey,
        applicationKey: inline.applicationKey,
        ephemeral: true,
        apiVersion: this.seen.get(baseUrl),
      };
    }
    const name = opts.panel ?? this.active ?? this.panels.find((p) => p.default)?.name;
    if (!name) {
      throw new Error(
        "no panel selected. add one with panel_add, set MCPDACTYL_PANELS, or pass baseUrl + a key inline.",
      );
    }
    const profile = this.get(name);
    if (!profile) throw new Error(`unknown panel: ${name}`);
    return {
      ...profile,
      ephemeral: false,
      apiVersion: versionOf(profile) ?? this.seen.get(profile.baseUrl),
    };
  }

  /** Version of the panel a call would use, without any network access. */
  cachedVersion(opts: { panel?: string } = {}): ApiVersion | undefined {
    const name = opts.panel ?? this.active ?? this.panels.find((p) => p.default)?.name;
    const profile = name ? this.get(name) : undefined;
    return profile ? (versionOf(profile) ?? this.seen.get(profile.baseUrl)) : undefined;
  }

  /**
   * Returns the panel with its API version filled in, probing the panel when the version
   * is not pinned and not yet known (or when `refresh` is set). The answer is remembered
   * for the process and, for a saved panel, written back to the store.
   */
  async ensureVersion(
    panel: ResolvedPanel,
    opts: { refresh?: boolean } = {},
  ): Promise<ResolvedPanel> {
    const profile = this.get(panel.name);
    if (profile && (profile.apiVersion === "1" || profile.apiVersion === "2")) {
      return { ...panel, apiVersion: profile.apiVersion };
    }
    if (panel.apiVersion && !opts.refresh) return panel;

    const found = await detectApiVersion(panel);
    if (!found) return panel;

    this.seen.set(panel.baseUrl, found);
    const stored = this.get(panel.name);
    if (stored && !this.locked && stored.detectedApiVersion !== found) {
      stored.detectedApiVersion = found;
      await this.persist();
    }
    return { ...panel, apiVersion: found };
  }

  private async persist(): Promise<void> {
    // A session's own credentials must never reach the shared store.
    if (this.locked) return;
    await this.store.save(this.panels);
  }
}
