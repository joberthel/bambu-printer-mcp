#!/usr/bin/env node
// Authenticated HTTP gateway in front of the stdio MCP server.
//
// Claude -> Cloudflare Access (login) -> cloudflared -> this gateway -> bambu-printer-mcp -> printer
//
// - Every MCP request needs a valid Cloudflare Access JWT. Without that configuration the gateway does not start.
// - Only the tools and arguments listed below are reachable. In particular `host` and `bambu_token` are never
//   accepted: a caller could otherwise send the printer's access code to another machine.
// - HTTP is stateless, while one long-lived MCP process keeps the printer connection and resume state.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const env = (name) => process.env[name]?.trim() || undefined;
function required(name) {
  const value = env(name);
  if (!value) {
    console.error(`[gateway] ${name} is not set. Refusing to start.`);
    process.exit(1);
  }
  return value;
}
const enabled = (name) => ["1", "true", "yes", "on"].includes(env(name)?.toLowerCase());

const TEAM_DOMAIN = required("CF_ACCESS_TEAM_DOMAIN").replace(/^https?:\/\//, "").replace(/\/+$/, "");
const AUDIENCE = required("CF_ACCESS_AUD");
const ALLOWED_EMAILS = new Set((env("ALLOWED_EMAILS") ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean));
const ALLOW_PRINT = enabled("ALLOW_PRINT");
const MODEL = required("BAMBU_MODEL");
// Folder names a caller sees, and where they are. Models are the user's files; sliced files come from slice_model.
const FOLDERS = { models: path.resolve(env("MODELS_DIR") ?? "/models"), sliced: path.resolve(env("SLICED_DIR") ?? "/sliced") };
const SLICER = env("SLICER_SCRIPT") ?? fileURLToPath(new URL("./slicer/slice.py", import.meta.url));
const PYTHON = env("PYTHON") ?? "python3";
const PORT = Number(env("PORT") ?? 3000);
const HOST = env("HOST") ?? "0.0.0.0";
const SERVER_ENTRY = env("MCP_SERVER_ENTRY") ?? fileURLToPath(new URL("../dist/index.js", import.meta.url));
const MAX_BODY = 1024 * 1024;
const CALL_TIMEOUT_MS = 15 * 60 * 1000;

const ISSUER = `https://${TEAM_DOMAIN}`;
// ACCESS_CERTS_URL exists for tests only.
const jwks = createRemoteJWKSet(new URL(env("ACCESS_CERTS_URL") ?? `${ISSUER}/cdn-cgi/access/certs`));

/** Tool name -> arguments a remote caller may use. */
const TOOLS = new Map([
  ["get_printer_status", []],
  ["get_printer_filaments", []],
  ["camera_snapshot", []],
  ["list_printer_files", []],
  ["set_light", ["light", "mode"]],
  ["pause_print", []],
  ["resume_print", []],
  ["cancel_print", []],
  ["skip_objects", ["object_ids"]],
]);
if (ALLOW_PRINT) {
  TOOLS.set("inspect_print_file", ["file_path", "plate_index"]);
  TOOLS.set("print_3mf", ["three_mf_path", "plate_index", "bed_type", "use_ams", "ams_mapping", "bed_leveling",
    "flow_calibration", "vibration_calibration", "timelapse", "pause_at_layers"]);
}
const PATH_ARGUMENTS = { inspect_print_file: "file_path", print_3mf: "three_mf_path" };
const NEEDS_MODEL = new Set(["camera_snapshot", "inspect_print_file", "print_3mf", "get_printer_filaments"]);

const settingsSchema = (description) => ({
  type: "object", description,
  additionalProperties: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "array", items: { type: ["string", "number"] } }] },
});
/** Tools the gateway answers itself. */
const OWN_TOOLS = !ALLOW_PRINT ? [] : [
  {
    name: "list_models",
    description: "List the files on the server: models/ holds the user's STL and 3MF files, sliced/ the results of slice_model.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_slice_settings",
    description: "Find Bambu Studio settings by name, with their current values, and the available process presets (layer height and quality). Use it before slice_model when unsure of a setting's exact name.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["query"],
      properties: {
        query: { type: "string", description: "Words the setting name must contain, e.g. \"support\", \"infill\", \"fan speed\", \"brim\"." },
        process: { type: "string", description: "Process preset to read values from." },
        tray: { type: "integer", minimum: 0, maximum: 15, description: "AMS tray whose filament settings to include." },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "slice_model",
    description: "Slice STL or 3MF files for the P2S (0.4 mm nozzle, Textured PEI plate) with Bambu Studio and the filaments loaded in the AMS. Returns time, weight, a G-code preview and a check for unsupported regions. Does not print. Look at the images before offering to print.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["files", "trays"],
      properties: {
        files: { type: "array", minItems: 1, maxItems: 10, items: { type: "string" }, description: "Names from list_models. Several files become separate objects on one plate." },
        trays: { type: "array", minItems: 1, maxItems: 16, items: { type: "integer", minimum: 0, maximum: 15 }, description: "AMS tray (0-based) for each project filament, in project order. An STL has one filament. Do not mix PLA and PETG in one model." },
        process: { type: "string", description: "Process preset, default \"0.20mm Standard @BBL P2S\"." },
        settings: settingsSchema("Process settings by Bambu Studio name, e.g. {\"wall_loops\": 4, \"sparse_infill_density\": \"25%\", \"enable_support\": true, \"brim_type\": \"outer_only\", \"brim_width\": 8}."),
        filament_settings: settingsSchema("Filament settings for all filaments, e.g. {\"overhang_fan_speed\": 90}."),
        keep_designer_settings: { type: "boolean", description: "Keep the process settings the designer changed in the 3MF (default true)." },
        rotate: { type: "object", additionalProperties: false, properties: { x: { type: "number" }, y: { type: "number" }, z: { type: "number" } }, description: "Rotation in degrees." },
        scale: { type: "number", minimum: 0.01, maximum: 100, description: "1 is the original size." },
        auto_orient: { type: "boolean", description: "Let Bambu Studio choose the orientation." },
        plate: { type: "integer", minimum: 1, maximum: 36, description: "Plate of a 3MF project, default 1." },
        output_name: { type: "string", description: "Name of the result without folder." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
];

const INSTRUCTIONS = `Remote access to one Bambu Lab ${MODEL} printer.
Nobody may be standing next to the printer. Before cancelling, ask the user to confirm.
${ALLOW_PRINT ? `To print: list_models, get_printer_status for the loaded AMS trays, slice_model, then look at the preview and the support check:
a wall or lip that starts in mid-air needs supports or another orientation. Then look at camera_snapshot to check that the
bed is empty. Show the user preview, file, trays, time and weight and wait for their explicit OK before print_3mf. Pass
the plate_index and ams_mapping that slice_model returned. After the start, check the first layer with camera_snapshot.` : "Starting prints is disabled on this server; monitoring, pause, resume and cancel are available."}`;

// ---- the MCP server behind the gateway ----

const CHILD_ENV = ["PRINTER_HOST", "BAMBU_SERIAL", "BAMBU_TOKEN", "BAMBU_MODEL", "BAMBU_P2S_STORAGE", "TZ"];
let upstream; // Promise<Client>
function connectUpstream() {
  if (upstream) return upstream;
  const attempt = (async () => {
    const client = new Client({ name: "bambu-gateway", version: "1.0.0" });
    const childEnv = Object.fromEntries(CHILD_ENV.filter((n) => env(n)).map((n) => [n, env(n)]));
    client.onclose = () => {
      if (upstream === attempt) upstream = undefined;
    };
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER_ENTRY], env: childEnv, stderr: "inherit" }));
    return client;
  })();
  upstream = attempt;
  attempt.catch(() => {
    if (upstream === attempt) upstream = undefined;
  });
  return attempt;
}

const failure = (text) => ({ isError: true, content: [{ type: "text", text }] });

async function listTools() {
  const { tools } = await (await connectUpstream()).listTools();
  const visible = tools.filter((tool) => TOOLS.has(tool.name)).map((tool) => {
    const allowed = TOOLS.get(tool.name);
    const { outputSchema, ...rest } = tool; // results may be rewritten below
    return {
      ...rest,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(Object.entries(tool.inputSchema.properties ?? {}).filter(([name]) => allowed.includes(name))),
        required: (tool.inputSchema.required ?? []).filter((name) => allowed.includes(name)),
        additionalProperties: false,
      },
    };
  });
  return [...visible, ...OWN_TOOLS];
}

async function listModels() {
  const files = [];
  for (const [folder, root] of Object.entries(FOLDERS)) {
    const entries = await fs.readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(3mf|stl)$/i.test(entry.name)) continue;
      const full = path.join(entry.parentPath, entry.name);
      const { size, mtime } = await fs.stat(full);
      files.push({ file: `${folder}/${path.relative(root, full)}`, bytes: size, modified: mtime.toISOString() });
    }
  }
  return files.sort((a, b) => b.modified.localeCompare(a.modified));
}

/** Resolves symlinks too, so nothing outside the two folders can be read. */
async function resolveModel(name, extensions = /\.3mf$/i) {
  if (typeof name !== "string" || !extensions.test(name)) throw new Error("Expected a file name from list_models with a fitting type.");
  const [folder, ...rest] = name.split("/");
  const root = Object.hasOwn(FOLDERS, folder) ? await fs.realpath(FOLDERS[folder]) : undefined;
  const file = root && await fs.realpath(path.join(root, ...rest)).catch(() => undefined);
  if (!file || !file.startsWith(root + path.sep)) throw new Error(`File not found: ${name}. Use a name from list_models.`);
  return file;
}

// ---- slicing ----

/** The slicer handles files from the internet, so it gets no access code and no tokens. */
function runSlicer(request, signal) {
  return new Promise((resolve, reject) => {
    const childEnv = Object.fromEntries(["PATH", "HOME", "LANG", "TMPDIR", "BAMBU_STUDIO_DIR"].filter((n) => env(n)).map((n) => [n, env(n)]));
    const child = spawn(PYTHON, [SLICER], { env: childEnv, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const stop = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } };
    let out = "", log = "";
    child.stdout.on("data", (data) => { out += data; });
    child.stderr.on("data", (data) => { log = (log + data).slice(-4000); });
    child.stdin.on("error", () => {});
    child.on("error", reject);
    signal?.addEventListener("abort", stop, { once: true });
    child.on("close", () => {
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) return reject(new Error("Slicing was cancelled."));
      try {
        const reply = JSON.parse(out.trim().split("\n").at(-1));
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply);
      } catch {
        console.error(`[gateway] slicer failed: ${log}`);
        reject(new Error("The slicer failed unexpectedly. See the gateway log."));
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

let slicing = Promise.resolve();
/** One slice at a time: Bambu Studio uses all cores and much memory. */
function queued(run) {
  const result = slicing.then(run);
  slicing = result.catch(() => {});
  return result;
}

/** Loaded AMS trays as { "0": { id: "GFA01", colour: "#FFFFFF" } }. */
async function loadedTrays() {
  const client = await connectUpstream();
  const result = await client.callTool({ name: "get_printer_status", arguments: {} });
  if (result.isError) throw new Error(`Could not read the AMS: ${result.content?.[0]?.text}`);
  const slots = {};
  for (const unit of JSON.parse(result.content[0].text).ams?.ams ?? []) {
    for (const tray of unit.tray ?? []) {
      if (tray.tray_info_idx) slots[Number(unit.id) * 4 + Number(tray.id)] = { id: tray.tray_info_idx, colour: `#${String(tray.tray_color).slice(0, 6).toUpperCase()}` };
    }
  }
  return slots;
}

async function sliceModel(args, signal) {
  const { files, trays, output_name: outputName, ...options } = args;
  if (!Array.isArray(files) || !files.length || !Array.isArray(trays) || !trays.length || !trays.every(Number.isInteger)) {
    throw new Error("files and trays are required.");
  }
  const inputs = await Promise.all(files.map((file) => resolveModel(file, /\.(3mf|stl)$/i)));
  const base = String(outputName ?? path.basename(files[0])).replace(/(\.gcode)?\.(3mf|stl)$/i, "").replace(/[^\p{L}\p{N} ._+-]/gu, "_").replace(/^\.+/, "").slice(0, 80) || "model";
  const name = `${base}-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}.3mf`;
  const slots = await loadedTrays();
  const { images, ...summary } = await queued(() => runSlicer({ ...options, action: "slice", inputs, trays, slots, output: path.join(FOLDERS.sliced, name) }, signal));
  return {
    content: [
      { type: "text", text: JSON.stringify({ file: `sliced/${name}`, ...summary }) },
      ...Object.entries(images).flatMap(([label, data]) => [
        { type: "text", text: label === "preview" ? "G-code preview (supports orange or magenta, brim blue):" : "Unsupported regions (grey: layer below, red: hanging free):" },
        { type: "image", data, mimeType: "image/png" },
      ]),
    ],
  };
}

async function callOwnTool(name, args, signal) {
  const text = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  if (name === "slice_model") return sliceModel(args, signal);
  if (name === "list_slice_settings") {
    const slot = args.tray === undefined ? undefined : (await loadedTrays())[args.tray];
    if (args.tray !== undefined && !slot) throw new Error(`AMS tray ${args.tray} is empty or unknown.`);
    return text(await runSlicer({ action: "settings", query: String(args.query ?? ""), process: args.process, filament_id: slot?.id }, signal));
  }
  return text(await listModels());
}

/** camera_snapshot answers with base64 inside JSON text; hand Claude a real image instead. */
function asImage(result) {
  try {
    const { base64, ...info } = JSON.parse(result.content[0].text);
    if (typeof base64 !== "string") return result;
    return { content: [{ type: "image", data: base64, mimeType: "image/jpeg" }, { type: "text", text: JSON.stringify(info) }] };
  } catch {
    return result;
  }
}

async function callTool(name, args, { signal, onprogress }) {
  const own = OWN_TOOLS.find((tool) => tool.name === name);
  if (own) {
    const unknown = Object.keys(args).filter((key) => !Object.hasOwn(own.inputSchema.properties, key));
    if (unknown.length) return failure(`Unknown arguments: ${unknown.join(", ")}.`);
    return callOwnTool(name, args, signal);
  }
  const allowed = TOOLS.get(name);
  if (!allowed) return failure(`Tool ${name} is not available on this server.`);
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length) return failure(`Arguments not allowed here: ${unknown.join(", ")}.`);

  const forwarded = { ...args };
  const pathArgument = PATH_ARGUMENTS[name];
  if (pathArgument) forwarded[pathArgument] = await resolveModel(args[pathArgument]);
  if (NEEDS_MODEL.has(name)) forwarded.bambu_model = MODEL;
  // The first layer does not stick on the P2S without these two; a caller can still turn them off explicitly.
  if (name === "print_3mf") {
    forwarded.bed_leveling ??= true;
    forwarded.flow_calibration ??= true;
    forwarded.bed_type ??= env("BED_TYPE") ?? "textured_plate";
  }
  const client = await connectUpstream();
  const result = await client.callTool({ name, arguments: forwarded }, undefined, {
    signal, onprogress, timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true,
  });
  return name === "camera_snapshot" && !result.isError ? asImage(result) : result;
}

function createMcpServer(user) {
  const server = new Server({ name: "bambu-gateway", version: "1.0.0" }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await listTools() }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const progressToken = params._meta?.progressToken;
    const onprogress = progressToken === undefined ? undefined : (progress) => {
      extra.sendNotification({ method: "notifications/progress", params: { ...progress, progressToken } }).catch(() => {});
    };
    console.error(`[gateway] ${user} -> ${JSON.stringify(params.name)}`);
    try {
      return await callTool(params.name, params.arguments ?? {}, { signal: extra.signal, onprogress });
    } catch (error) {
      return failure(error?.message ?? String(error));
    }
  });
  return server;
}

// ---- HTTP ----

async function authenticate(req) {
  const token = req.headers["cf-access-jwt-assertion"];
  if (typeof token !== "string") throw new Error("no Access token");
  const { payload } = await jwtVerify(token, jwks, { issuer: ISSUER, audience: AUDIENCE, algorithms: ["RS256"], requiredClaims: ["exp"] });
  const email = typeof payload.email === "string" ? payload.email.toLowerCase() : undefined;
  if (ALLOWED_EMAILS.size && !(email && ALLOWED_EMAILS.has(email))) throw new Error("email not in ALLOWED_EMAILS");
  return email ?? payload.sub ?? "unknown";
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function reply(res, status, error, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(error ? { error } : { status: "ok" }));
}

const http = createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url ?? "/", "http://gateway");
    if (pathname === "/healthz") return reply(res, 200);
    if (pathname !== "/mcp") return reply(res, 404, "not found");

    let user;
    try {
      user = await authenticate(req);
    } catch (error) {
      console.error(`[gateway] rejected: ${error.message}`);
      return reply(res, 403, "forbidden");
    }
    // Stateless: there is no session to stream from or to delete.
    if (req.method !== "POST") return reply(res, 405, "method not allowed", { allow: "POST" });

    let body;
    try {
      body = await readJson(req);
    } catch {
      return reply(res, 400, "invalid request body", { connection: "close" });
    }
    const server = createMcpServer(user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    // Cloudflare drops responses that stay silent for about 100 s; SSE comments keep long calls open.
    const keepAlive = setInterval(() => {
      if (res.headersSent && !res.writableEnded && String(res.getHeader("content-type")).includes("text/event-stream")) res.write(": keep-alive\n\n");
    }, 25_000);
    res.on("close", () => {
      clearInterval(keepAlive);
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (error) {
    console.error("[gateway] request failed:", error);
    if (!res.headersSent) reply(res, 500, "internal error");
    else res.end();
  }
});

http.listen(PORT, HOST, () => {
  console.error(`[gateway] listening on ${HOST}:${PORT}, printing ${ALLOW_PRINT ? "enabled" : "disabled"}, model ${MODEL}`);
  if (!ALLOWED_EMAILS.size) console.error("[gateway] ALLOWED_EMAILS is empty: everyone your Access policy lets in can use the printer.");
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    http.close();
    http.closeAllConnections();
    await upstream?.then((client) => client.close()).catch(() => {});
    process.exit(0);
  });
}
