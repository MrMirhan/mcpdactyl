# MCPDactyl — Architecture

MCP server exposing the Pterodactyl Panel API as tools, for both 1.x and 2.0 panels: the Client
API, the Application API, the 2.0 Admin API and the WebSocket console. Dual transport (stdio +
Streamable HTTP) and a Cloudflare Workers variant. Multi-panel: panels are managed at runtime,
persisted to a local file (or Workers KV), and can be overridden per call.

## Goals

- One MCP server that talks to **multiple** Pterodactyl panels, switchable at runtime.
- No panel URL / API key baked into the MCP install config.
- Works over **stdio** (local clients) and **Streamable HTTP** (remote/self-hosted, or on Workers).
- Follows the panel's version: the same tools reach 1.x and 2.0 panels, and tools that exist on one
  version only are offered and checked accordingly.
- Full surface: Client API, Application (admin) API, Admin API (2.0), WebSocket console.

## Stack

- Node 20+, TypeScript (ESM, NodeNext), `@modelcontextprotocol/sdk`, `zod`.
- Pterodactyl calls via native `fetch`. WebSocket console via `ws` (Node only).
- HTTP transport via `express` + `StreamableHTTPServerTransport`.
- Build `tsup` (single-file bin + shebang). Test `vitest`. Lint `biome`. Package manager `pnpm`.

## Layout

```
src/
  index.ts                # parse argv/env, pick transport, start
  server.ts               # build McpServer, register tool groups, probe the default panel
  register.ts             # registerCore(): every tool group except the console; returns the VersionGate
  transports/
    stdio.ts
    http.ts               # Streamable HTTP, per-session server, optional bearer auth, header-seeded sessions
  config/
    store.ts              # config dir resolution, load/save panels.json (0600), env seed
    panels.ts             # PanelRegistry: add/list/remove/use/default/resolve, API version cache
  pterodactyl/
    client.ts             # pteroRequest: fetch wrapper, auth, query, multipart, error map, 429/5xx retry; kinds client|application|admin
    version.ts            # detectApiVersion: 1.x or 2.0 from whether /api/admin exists
    types.ts              # response envelope + pagination
    errors.ts             # PteroApiError
  tools/
    common.ts             # shared zod fragments (panelArg), ok()/fail() result helpers, sealed mode
    panels.ts             # panel_add / panel_list / panel_remove / panel_use / panel_test
    guard.ts              # resolveVersioned / resolveRequiring: probe the panel, refuse the wrong version
    gate.ts               # VersionGate: which tools are listed for 1.x, 2.0 or unknown
    client/               # server_*, files_*, db_*, schedule_*, network_*, backup_*, subuser_*, account_*, console tail
    application/          # admin_* (servers, nodes, users, locations, nests, eggs, tags, db hosts)
    admin/                # adminapi_*: the 2.0 Admin API, generated (definitions.ts) + schema-to-zod + registrar
worker/
  index.ts                # Cloudflare Workers entry: one server per request
  panel-state.ts          # PanelState Durable Object and SharedPanelStore
scripts/
  smoke.mjs               # end-to-end stdio smoke test (no real panel needed)
  smoke-http.mjs          # end-to-end Streamable HTTP smoke test
  gen-admin-api.mjs       # regenerates src/tools/admin/definitions.ts from the 2.0 OpenAPI document
test/                     # vitest: client, registry, version detection, tool behaviour, Admin API
```

## Multi-panel model

**Panel profile:** `{ name, baseUrl, clientKey?, applicationKey?, default?, apiVersion?, detectedApiVersion? }`.
Two key types per panel: Client ops need `clientKey` (`ptlc_`), Application ops need `applicationKey` (`ptla_`).
On a 2.0 panel a root administrator's `clientKey` also serves Application ops, and is the only key the
Admin API takes.

**Storage:** `~/.config/mcpdactyl/panels.json`, mode `0600` (dir `0700`).
- `MCPDACTYL_CONFIG_DIR` overrides the directory.
- `MCPDACTYL_PANELS` (JSON) seeds panels at boot **without** writing to disk (ephemeral / HTTP deploys).
- `MCPDACTYL_STATELESS=1` disables all persistence; every call must carry inline creds.

**Resolution order** (which panel a tool call uses):
1. Inline `baseUrl` + a key in the call args → ephemeral panel, never persisted.
2. Explicit `panel` name arg → registry lookup.
3. Session active panel (`panel_use`). stdio: process-global. HTTP: per session.
4. The profile flagged `default: true`.
5. None → tool returns a clear error (add a panel / set env / pass inline creds).

**Key-type routing:** a Client tool on a panel with no `clientKey`, or an Application tool with no
usable key, fails with an explicit message naming the missing key type.

**Security:**
- Config file `0600`. Keys masked everywhere they surface (`ptlc_…last4`).
- Inline keys are never persisted and never echoed back.
- HTTP exposed publicly shares the registry across clients → README warns; use `MCPDACTYL_STATELESS=1`
  or per-session scoping for multi-tenant HTTP.
- **Session-seeded panels:** an HTTP client can send `x-ptero-base-url` plus `x-ptero-client-key` and/or
  `x-ptero-application-key` on `initialize`. That session's registry is then locked to that one panel
  (`PanelRegistry.lockTo`): nothing is read from or written to the shared store, and a panel or key named
  in a tool argument is ignored.
- **Sealed mode** (`MCPDACTYL_SEALED=1`): tool arguments no longer carry `baseUrl`/`clientKey`/`applicationKey`,
  and `panel_add`, `panel_remove` and `panel_use` are not registered. A key can then never pass through
  the model.

## Panel versions

Pterodactyl 2.0 changes the API in three ways that matter here: nests are gone (eggs are grouped by
tags, `/api/application/nests` is a 404), a new Admin API lives at `/api/admin`, and the Application
API gains routes such as `/tags`, `/eggs` and `/nodes/deployable`. The Client API is the same.

- **Detection** (`pterodactyl/version.ts`): `GET /api/admin/version` with the client key. A 404 means 1.x;
  200, 401 or 403 mean the route exists, so 2.0. With only an application key it asks `/api/application/tags`
  instead. A network error or 5xx gives no answer rather than a guess.
- **Cache** (`PanelRegistry.ensureVersion`): the answer is kept in memory and written to the panel profile
  as `detectedApiVersion`. `apiVersion: "1" | "2"` on a profile pins it and skips detection. `panel_test`
  probes again.
- **Guard** (`tools/guard.ts`): `resolveVersioned` fills in the version for tools that route on it (the egg
  tools). `resolveRequiring` is for tools that exist on one version only; it re-probes a cached mismatch once,
  since the panel may have been upgraded, then fails with a message naming the version the panel runs.
- **Gate** (`tools/gate.ts`): `registerCore` wraps the server so every registered tool is remembered, and
  `VersionGate.apply(version)` enables or disables them: nest tools on 1.x, tag tools, `admin_node_deployable`
  and the 115 `adminapi_*` tools on 2.0. While the version is unknown the small 1.x and 2.0 sets are listed
  and the Admin API is not. The SDK sends `tools/list_changed` when a tool is enabled or disabled. The gate
  is a courtesy to the model's context; the guard is what keeps a call correct, because a call can name
  any panel.
- **Triggers:** `buildServer` and the Worker's `init` probe the default panel once; `panel_use`, `panel_add`
  and `panel_test` re-apply the gate for the panel they touch.

## Admin API generation

`src/tools/admin/definitions.ts` is generated by `scripts/gen-admin-api.mjs` from the OpenAPI document that
backs the 2.0 docs (`openapi-v2.json` in `pterodactyl/documentation`, branch `v2`). It keeps the operations
under `/api/admin`, resolves every `$ref`, and records for each one the path parameters, query parameters
and body schema. `admin/register.ts` turns each entry into one tool; `admin/schema.ts` converts the schema
subset to zod. Choices made on the way:

- Tool names are `adminapi_` plus the snake-cased operation id.
- A property name an LLM API rejects (brackets, colons) cannot be a tool argument: `filter[name]` becomes
  `filter_name`, and a body whose keys cannot be names (the advanced settings) is passed as one `body` object.
- A path parameter that the spec calls `{id}` is named after the segment before it; `server_admin_identifier`
  is `server`.
- Multipart bodies (`adminapi_install_extension`, `adminapi_import_egg`, `adminapi_update_egg_from_import`)
  take the file as base64, or as JSON text for an egg.
- GET tools are marked read-only and DELETE tools destructive through tool annotations.

The hand-written Client and Application tools are checked against the 1.x and 2.0 documents by hand;
only the Admin API is generated.

## Transports

- **stdio** (default): `mcpdactyl`. All logs go to stderr (stdout is the JSON-RPC channel).
- **Streamable HTTP**: `mcpdactyl --http [--port 3000] [--host 127.0.0.1]`.
  `StreamableHTTPServerTransport` with `mcp-session-id`; `POST/GET/DELETE /mcp`.
  Optional `MCPDACTYL_HTTP_TOKEN` bearer auth. Each session gets its own server, so the active panel is per session.
- Env alternative: `MCPDACTYL_TRANSPORT=http|stdio`.

## Pterodactyl client

`pteroRequest(panel, 'client'|'application'|'admin', method, path, { query, body, rawBody, formData, timeoutMs, maxRetries })`:
- Headers: `Authorization: Bearer <key>`, `Accept: Application/vnd.pterodactyl.v1+json`, JSON content-type on a JSON body.
  `rawBody` sends text (file writes); `formData` sends multipart and leaves the boundary header to `fetch`.
- The `admin` kind addresses `/api/admin` and uses the client key.
- Query builder: `include`, `filter[x]`, `sort`, `page`, `per_page` (arrays joined by comma).
- `204`/empty → `undefined`. Non-2xx → parse `{errors:[...]}` → `PteroApiError`.
- Retry: `429` honors `Retry-After` (capped) with backoff; transient `5xx` backoff. Bounded by `maxRetries`.
- `AbortController` timeout (default 30s).

## WebSocket console

Sending commands and reading current stats use **REST** (`POST /servers/{id}/command`,
`GET /servers/{id}/resources`). WebSocket is only for reading live console output, which MCP cannot
stream — exposed as `server_console_tail { server, seconds? }`: fetch ws token via
`GET /servers/{id}/websocket`, connect, collect `console output` events until idle/timeout, return joined text.
It needs the Node-only `ws` package, so it is registered by `server.ts` and not by `registerCore`.

## Files

`files_read` / `files_write` use the raw content endpoints (the useful path for an LLM).
`files_download_url` / `files_upload_url` return Pterodactyl's one-time signed URLs rather than streaming
binaries through the model context. The panel's upload response ignores a target folder, but Wings reads
`directory` from the signed URL's query, so `files_upload_url` appends it there.

## Tool surface

About 120 hand-written tools plus the 115 generated ones. To avoid flooding clients:
- Client ops are first-class tools, prefixed by domain (`server_`, `files_`, `db_`, …).
- Application tools are prefixed `admin_`, and the Admin API `adminapi_`. Both are **opt-in** via
  `MCPDACTYL_TOOLS=client|admin|all` (default `client`); `admin` and `all` include the Admin API, which the
  gate then shows only for a 2.0 panel.
- Panel management tools are always registered.

## Cloudflare Workers variant

A second entry, `worker/index.ts`, runs the server as a remote MCP server on Cloudflare Workers
(free tier). It reuses everything portable and swaps only the runtime edges:

- `PanelRegistry` takes a `PanelStore` (interface in `config/panels.ts`). Node uses `FilePanelStore`
  (the `panels.json` file); Workers uses `worker/panel-state.ts` `SharedPanelStore` (one `PanelState`
  Durable Object shared by all sessions, with a copy in Workers KV; `MCPDACTYL_PANELS` seed makes the
  panels read-only).
- Tool registration is shared via `register.ts` `registerCore()`, which registers every group except
  the WebSocket console (the `ws` package is Node-only, so it never enters the Worker bundle). The
  Node entry adds `console` on top; the Worker does not.
- Transport: the SDK's `WebStandardStreamableHTTPServerTransport`, stateless: every request builds its
  own server, registry and transport. The first response issues an `Mcp-Session-Id`; `panel_use` saves
  the choice under it. KV is not used for that, because a stale read would send a command to the wrong
  panel. A Durable Object per session is not used either, because those objects are never deleted.
- `pteroRequest` is pure `fetch`/Web APIs, so it runs unchanged on workerd. Multipart uses the global
  `FormData` and `Blob`.
- Config: `wrangler.jsonc` (DO binding `PANEL_STATE` → class `PanelState`, migrations, KV binding `PANELS`, `nodejs_compat`). `pnpm cf:check` validates the build (dry-run).

`PanelProfile` lives in `config/panels.ts` (not `store.ts`) so the Worker's type/import graph never
pulls in the Node-only `store.ts` (`node:fs`).

## Verification

CI runs lint, typecheck (Node and Worker), build, the vitest suite, both smoke tests and the Worker
dry-run. The suite mocks `fetch`; it covers version detection and caching, the guard and the gate,
the routing of the egg tools on both versions, the request each fixed tool sends, and the Admin API
tools (names, argument names, path/query/body/multipart building). The smoke test drives a real stdio
session and checks that a panel pinned to 2.0 swaps the tool list and notifies the client. Live calls
against a real Pterodactyl panel need credentials and are not part of CI; 2.0 support follows the 2.0
beta documentation and has not been run against a live 2.0 panel.
