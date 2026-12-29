// Builds src/tools/admin/definitions.ts from the Pterodactyl 2.0 OpenAPI document.
//
//   node scripts/gen-admin-api.mjs <openapi-v2.json | URL>
//
// The default source is the published spec in github.com/pterodactyl/documentation (branch v2).
// Only operations under /api/admin are kept. Everything the runtime needs is resolved here, so
// the generated file has no $ref and the runtime stays a small schema-to-zod converter.
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SOURCE =
  "https://raw.githubusercontent.com/pterodactyl/documentation/v2/openapi-v2.json";
const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "src/tools/admin/definitions.ts");
const PREFIX = "/api/admin";
const NAME_OK = /^[A-Za-z0-9_.-]{1,64}$/;
const METHODS = ["get", "post", "put", "patch", "delete"];

// Routes the panel serves to a signed-in browser session only (RequireSessionAuthentication).
// An API key always gets 403 there, so no tool is generated for them.
const SESSION_ONLY = new Set([
  "POST /extensions",
  "DELETE /extensions/{extension}",
  "PATCH /extensions/{extension_id}/settings",
  "POST /extensions/{extension}/enable",
  "POST /extensions/{extension}/disable",
  "GET /nodes/{node_id}/configuration",
  "POST /nodes/{node_id}/deploy-token",
]);

// The spec marks some list filters and paging parameters as required; the panel does not.
const LIST_PARAM = /^(filter\[.+\]|sort|per_page)$/;

const source = process.argv[2] ?? DEFAULT_SOURCE;
const raw = /^https?:/.test(source)
  ? await (await fetch(source)).text()
  : await readFile(source, "utf8");
const doc = JSON.parse(raw);

const refName = (ref) => ref.split("/").pop();
const lookup = (ref) => {
  const name = refName(ref);
  const hit =
    doc.components?.schemas?.[name] ??
    doc.components?.parameters?.[name] ??
    doc.components?.requestBodies?.[name];
  if (!hit) throw new Error(`unresolved ${ref}`);
  return hit;
};

function clip(text, n = 110) {
  if (!text) return undefined;
  const one = String(text).replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/** Resolve $ref and keep only what the runtime reads. */
function slim(schema, depth = 0) {
  if (!schema || typeof schema !== "object") return {};
  if (schema.$ref) return depth > 8 ? { type: "object" } : slim(lookup(schema.$ref), depth + 1);
  const out = {};
  let type = schema.type;
  if (Array.isArray(type)) {
    if (type.includes("null")) out.nullable = true;
    type = type.find((t) => t !== "null");
  }
  if (schema.nullable) out.nullable = true;
  if (schema.allOf?.length === 1) return { ...slim(schema.allOf[0], depth + 1), ...out };
  if (type) out.type = type;
  if (schema.enum) out.enum = schema.enum.filter((v) => v !== null);
  if (schema.format === "binary") out.format = "binary";
  if (schema.minimum !== undefined) out.minimum = schema.minimum;
  if (schema.maximum !== undefined) out.maximum = schema.maximum;
  const d = clip(schema.description);
  if (d) out.description = d;
  if (schema.properties) {
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([k, v]) => [k, slim(v, depth + 1)]),
    );
    if (schema.required?.length) out.required = schema.required;
    if (!out.type) out.type = "object";
  }
  if (schema.items) out.items = slim(schema.items, depth + 1);
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    out.additionalProperties = slim(schema.additionalProperties, depth + 1);
  }
  for (const key of ["oneOf", "anyOf"]) {
    if (schema[key]) out[key] = schema[key].map((s) => slim(s, depth + 1));
  }
  return out;
}

const words = (s) =>
  s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

const toolName = (operationId) => `adminapi_${words(operationId.replace(/^admin/, "")).join("_")}`;

const singular = (seg) => seg.replace(/-/g, "_").replace(/ies$/, "y").replace(/s$/, "");

/** {id} is ambiguous across routes, so name it after the segment before it. */
function pathArgs(path) {
  const segs = path.split("/").filter(Boolean);
  const names = {};
  segs.forEach((seg, i) => {
    const m = /^\{(.+)\}$/.exec(seg);
    if (!m) return;
    const p = m[1];
    let arg = p;
    if (p === "server_admin_identifier") arg = "server";
    else if (p === "id") arg = `${singular(segs[i - 1] ?? "item")}_id`;
    else if (p === "extension_id") arg = "extension";
    else if (p === "databaseHost_id") arg = "database_host_id";
    names[p] = arg;
  });
  return names;
}

const safeArg = (name) =>
  name
    .replace(/\[\*\]/g, "_any")
    .replace(/\[\]$/, "")
    .replace(/\[([^\]]+)\]/g, "_$1")
    .replace(/[^A-Za-z0-9_.-]/g, "_");

const ops = [];
const seen = new Set();

for (const [rawPath, item] of Object.entries(doc.paths)) {
  if (!rawPath.startsWith(`${PREFIX}/`)) continue;
  for (const method of METHODS) {
    const op = item[method];
    if (!op) continue;
    const path = rawPath.slice(PREFIX.length);
    if (SESSION_ONLY.has(`${method.toUpperCase()} ${path}`)) continue;
    const tool = toolName(op.operationId);
    if (seen.has(tool)) throw new Error(`duplicate tool ${tool}`);
    seen.add(tool);
    if (tool.length > 64) throw new Error(`tool name too long: ${tool}`);

    const names = pathArgs(path);
    const params = [...(item.parameters ?? []), ...(op.parameters ?? [])].map((p) =>
      p.$ref ? lookup(p.$ref) : p,
    );
    const taken = new Set(["panel", "baseUrl", "clientKey", "applicationKey"]);
    const claim = (arg, where) => {
      if (taken.has(arg)) throw new Error(`${tool}: argument ${arg} (${where}) is taken`);
      taken.add(arg);
      return arg;
    };

    const pathParams = [];
    for (const m of path.matchAll(/\{([^}]+)\}/g)) {
      const name = m[1];
      const spec = params.find((p) => p.in === "path" && p.name === name);
      pathParams.push({
        name,
        arg: claim(names[name] ?? name, "path"),
        type: slim(spec?.schema ?? { type: "string" }).type ?? "string",
        description: clip(spec?.description),
      });
    }

    const query = [];
    for (const p of params.filter((x) => x.in === "query")) {
      const schema = slim(p.schema ?? { type: "string" });
      const entry = { name: p.name, arg: claim(safeArg(p.name), "query"), schema };
      const d = clip(p.description);
      if (d) entry.description = d;
      if (p.required && !LIST_PARAM.test(p.name)) entry.required = true;
      query.push(entry);
    }
    if (query.some((q) => q.name === "per_page") && !query.some((q) => q.name === "page")) {
      query.push({
        name: "page",
        arg: claim("page", "query"),
        schema: { type: "integer", minimum: 1 },
        description: "Page number.",
      });
    }

    let body;
    const content =
      op.requestBody &&
      (op.requestBody.$ref ? lookup(op.requestBody.$ref) : op.requestBody).content;
    if (content) {
      const kind = content["application/json"] ? "json" : "form";
      const schema = slim((content["application/json"] ?? content["multipart/form-data"]).schema);
      const props = schema.properties ?? {};
      const flat = schema.type === "object" && Object.keys(props).every((k) => NAME_OK.test(k));
      body = { kind, required: Boolean(op.requestBody.required), schema };
      if (flat) {
        for (const k of Object.keys(props)) claim(k, "body");
      } else {
        body.wrapped = claim("body", "body");
      }
    }

    const summary = clip(op.summary, 80) ?? tool;
    const detail = clip(op.description, 140);
    const definition = {
      tool,
      method: method.toUpperCase(),
      path,
      description: detail && detail !== summary ? `${summary}. ${detail}` : summary,
      pathParams,
      ...(query.length ? { query } : {}),
      ...(body ? { body } : {}),
    };
    ops.push(definition);
  }
}

ops.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));

const header = `// Generated by scripts/gen-admin-api.mjs from the Pterodactyl 2.0 OpenAPI document. Do not edit.
// Regenerate with: node scripts/gen-admin-api.mjs [openapi-v2.json | URL]
import type { AdminOp } from "./types.js";

export const ADMIN_OPS: AdminOp[] = `;

await writeFile(OUT, `${header}${JSON.stringify(ops, null, 2)};\n`);
process.stdout.write(`${ops.length} operations -> ${OUT}\n`);
