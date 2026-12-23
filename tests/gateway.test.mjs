import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sdk = (file) => JSON.stringify(pathToFileURL(path.join(root, "node_modules/@modelcontextprotocol/sdk/dist/esm", file)).href);
const TEAM = "team.example.com";
const AUD = "test-audience";

async function start(t, { env = {}, entry } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bambu-gateway-")));
  const models = path.join(dir, "models");
  fs.mkdirSync(path.join(models, "sub"), { recursive: true });
  fs.writeFileSync(path.join(models, "sub", "ok.3mf"), "x");
  fs.writeFileSync(path.join(dir, "secret.3mf"), "x");
  fs.symlinkSync(path.join(dir, "secret.3mf"), path.join(models, "link.3mf"));
  fs.writeFileSync(path.join(models, "part.stl"), "x");
  const sliced = path.join(dir, "sliced");
  fs.mkdirSync(sliced);
  const uploads = path.join(dir, "uploads");
  fs.mkdirSync(uploads);
  // A stand-in for openscad -o target source.
  const scad = path.join(dir, "openscad");
  fs.writeFileSync(scad, `#!${process.execPath}
const fs = require("fs"); const [, , , target, source] = process.argv;
if (fs.readFileSync(source, "utf8").includes("broken")) { console.error("ERROR: Parser error in file " + source + ", line 1"); process.exit(1); }
console.error("ECHO: " + Object.keys(process.env).join());
fs.writeFileSync(target, "solid x\\nfacet normal 0 0 1\\nouter loop\\nvertex 0 0 0\\nvertex 10 0 0\\nvertex 0 5 2.5\\nendloop\\nendfacet\\nendsolid");`, { mode: 0o755 });
  // A stand-in for slice.py: returns its request and environment.
  const slicer = path.join(dir, "slicer.mjs");
  fs.writeFileSync(slicer, `let s = ""; for await (const c of process.stdin) s += c;
const request = JSON.parse(s);
console.log(JSON.stringify(request.settings?.fail ? { error: "bad setting" } : { request, env: Object.keys(process.env), images: { preview: "aGk=" } }));`);
  // A stand-in for the real server: echoes calls, so no test can reach a printer.
  const fake = path.join(dir, "fake.mjs");
  fs.writeFileSync(fake, `
import { Server } from ${sdk("server/index.js")};
import { StdioServerTransport } from ${sdk("server/stdio.js")};
import { ListToolsRequestSchema, CallToolRequestSchema } from ${sdk("types.js")};
const props = { host: { type: "string" }, bambu_token: { type: "string" }, bambu_model: { type: "string" }, save_path: { type: "string" }, three_mf_path: { type: "string" }, ams_mapping: { type: "array" } };
const server = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ["get_printer_status", "camera_snapshot", "print_3mf", "cad_run", "delete_printer_file"].map((name) => ({ name, inputSchema: { type: "object", properties: props, required: name === "print_3mf" ? ["three_mf_path", "bambu_model"] : [] } })) }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  if (params.name === "get_printer_status") return { content: [{ type: "text", text: JSON.stringify({ env: Object.keys(process.env), ams: { ams: [{ id: "0", tray: [{ id: "0" }, { id: "2", tray_info_idx: "GFG03", tray_color: "000000FF" }] }] } }) }] };
  if (params.name === "camera_snapshot") return { content: [{ type: "text", text: JSON.stringify({ format: "image/jpeg", base64: "aGk=" }) }] };
  return { content: [{ type: "text", text: JSON.stringify(params) }] };
});
await server.connect(new StdioServerTransport());
`);
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const certs = createServer((_, res) => res.end(JSON.stringify({ keys: [jwk] })));
  await new Promise((resolve) => certs.listen(0, "127.0.0.1", resolve));
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, [path.join(root, "docker/gateway.mjs")], {
    env: {
      PATH: process.env.PATH, HOME: dir, HOST: "127.0.0.1", PORT: String(port), BAMBU_MODEL: "p2s", BAMBU_TOKEN: "printer-code",
      CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD, ACCESS_CERTS_URL: `http://127.0.0.1:${certs.address().port}/`,
      MODELS_DIR: models, SLICED_DIR: sliced, UPLOADS_DIR: uploads, OPENSCAD: scad, PYTHON: process.execPath, SLICER_SCRIPT: slicer, MCP_SERVER_ENTRY: entry ?? fake, ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  child.stderr.on("data", (data) => { log += data; });
  t.after(() => {
    child.kill("SIGTERM");
    certs.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    if (await fetch(`${base}/healthz`).then((r) => r.ok, () => false)) break;
    if (i > 100) throw new Error(`gateway did not start: ${log}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const token = ({ aud = AUD, iss = `https://${TEAM}`, email = "me@example.com", exp = "5m", key = privateKey } = {}) =>
    new SignJWT({ email }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(key);
  const post = (jwt) => fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(jwt ? { "cf-access-jwt-assertion": jwt } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const connect = async () => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { "cf-access-jwt-assertion": await token() } } }));
    t.after(() => client.close());
    return client;
  };
  return { base, token, post, connect, models, sliced, uploads };
}

test("gateway rejects missing, foreign, expired and wrongly addressed tokens", async (t) => {
  const g = await start(t, { env: { ALLOWED_EMAILS: "me@example.com" } });
  const other = await generateKeyPair("RS256");
  assert.equal((await g.post()).status, 403);
  assert.equal((await g.post(await g.token({ key: other.privateKey }))).status, 403);
  assert.equal((await g.post(await g.token({ aud: "other" }))).status, 403);
  assert.equal((await g.post(await g.token({ iss: "https://evil.example.com" }))).status, 403);
  assert.equal((await g.post(await g.token({ exp: Math.floor(Date.now() / 1000) - 60 }))).status, 403);
  assert.equal((await g.post(await g.token({ email: "you@example.com" }))).status, 403);
  assert.equal((await g.post(await g.token({ email: "Me@Example.com" }))).status, 200);
});

test("gateway does not start without Access configuration", async () => {
  const child = spawn(process.execPath, [path.join(root, "docker/gateway.mjs")], { env: { PATH: process.env.PATH, BAMBU_MODEL: "p2s" }, stdio: "ignore" });
  assert.equal(await new Promise((resolve) => child.on("exit", resolve)), 1);
});

test("printing is hidden and refused unless ALLOW_PRINT is set", async (t) => {
  const client = await (await start(t)).connect();
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), ["camera_snapshot", "get_printer_status"]);
  for (const name of ["print_3mf", "list_models", "slice_model", "create_model", "upload_model", "list_slice_settings", "cad_run", "delete_printer_file"]) {
    assert.equal((await client.callTool({ name, arguments: {} })).isError, true, name);
  }
});

test("only listed arguments pass, prints get safe defaults, and files stay inside the models folder", async (t) => {
  const g = await start(t, { env: { ALLOW_PRINT: "true", TUNNEL_TOKEN: "x" } });
  const client = await g.connect();
  const print = (await client.listTools()).tools.find((tool) => tool.name === "print_3mf");
  assert.deepEqual(Object.keys(print.inputSchema.properties), ["three_mf_path", "ams_mapping"]);
  assert.deepEqual(print.inputSchema.required, ["three_mf_path"]);

  assert.equal((await client.callTool({ name: "get_printer_status", arguments: { host: "evil.example.com" } })).isError, true);
  assert.equal((await client.callTool({ name: "camera_snapshot", arguments: { save_path: "/tmp/x" } })).isError, true);
  for (const file of ["../secret.3mf", "models/../secret.3mf", "models/../../secret.3mf", path.join(g.models, "sub", "ok.3mf"), "models/link.3mf", "models/missing.3mf", "models/part.stl", "constructor/ok.3mf", "/etc/passwd"]) {
    assert.equal((await client.callTool({ name: "print_3mf", arguments: { three_mf_path: file } })).isError, true, file);
  }

  assert.deepEqual(JSON.parse((await client.callTool({ name: "list_models", arguments: {} })).content[0].text).map((m) => m.file).sort(), ["models/part.stl", "models/sub/ok.3mf"]);
  const sent = JSON.parse((await client.callTool({ name: "print_3mf", arguments: { three_mf_path: "models/sub/ok.3mf", ams_mapping: [2] } })).content[0].text);
  assert.deepEqual(sent.arguments, {
    three_mf_path: path.join(g.models, "sub", "ok.3mf"), ams_mapping: [2], bambu_model: "p2s", bed_leveling: true, flow_calibration: true, bed_type: "textured_plate",
  });

  assert.deepEqual((await client.callTool({ name: "camera_snapshot", arguments: {} })).content[0], { type: "image", data: "aGk=", mimeType: "image/jpeg" });
  const names = JSON.parse((await client.callTool({ name: "get_printer_status", arguments: {} })).content[0].text).env;
  assert.ok(names.includes("BAMBU_TOKEN") && !names.includes("TUNNEL_TOKEN") && !names.includes("CF_ACCESS_AUD"));
});

test("two clients can be connected at once", async (t) => {
  const g = await start(t);
  const [a, b] = await Promise.all([g.connect(), g.connect()]);
  assert.equal((await a.listTools()).tools.length, 2);
  assert.equal((await b.listTools()).tools.length, 2);
});

test("slice_model passes checked files, AMS trays and settings on, and hides secrets from the slicer", async (t) => {
  const g = await start(t, { env: { ALLOW_PRINT: "true" } });
  const client = await g.connect();
  const slice = (args) => client.callTool({ name: "slice_model", arguments: args });
  const result = await slice({ files: ["models/part.stl"], trays: [2], settings: { wall_loops: 4 }, output_name: "../../Te/st.stl" });
  assert.equal(result.isError, undefined, result.content[0].text);
  const { file, request, env } = JSON.parse(result.content[0].text);
  assert.match(file, /^sliced\/_\.\._Te_st-\d{14}\.3mf$/);
  assert.equal(request.output, path.join(g.sliced, path.basename(file)));
  assert.deepEqual(request.inputs, [path.join(g.models, "part.stl")]);
  assert.deepEqual(request.slots, { 2: { id: "GFG03", colour: "#000000" } });
  assert.deepEqual(request.settings, { wall_loops: 4 });
  assert.ok(!env.some((name) => /TOKEN|CF_|SERIAL/.test(name)), env.join());
  assert.deepEqual(result.content.at(-1), { type: "image", data: "aGk=", mimeType: "image/png" });

  assert.match((await slice({ files: ["models/part.stl"], trays: [2], settings: { fail: 1 } })).content[0].text, /bad setting/);
  assert.equal((await slice({ files: ["models/link.3mf"], trays: [2] })).isError, true);
  assert.equal((await slice({ files: ["models/part.stl"], trays: [2], output: "/etc/x" })).isError, true);
  const settings = JSON.parse((await client.callTool({ name: "list_slice_settings", arguments: { query: "fan", tray: 2 } })).content[0].text);
  assert.equal(settings.request.filament_id, "GFG03");
});

test("upload_model joins parts, checks the hash and content, and never replaces a file", async (t) => {
  const g = await start(t, { env: { ALLOW_PRINT: "true" } });
  const client = await g.connect();
  const stl = Buffer.alloc(84 + 50 * 40, 7);
  stl.writeUInt32LE(40, 80);
  const sha256 = createHash("sha256").update(stl).digest("hex");
  const packed = gzipSync(stl).toString("base64");
  const call = async (args) => { const r = await client.callTool({ name: "upload_model", arguments: args }); return r.isError ? r.content[0].text : JSON.parse(r.content[0].text); };
  const part = (n) => ({ name: "a.stl", sha256, gzip: true, part: n, parts: 2, data: n === 1 ? packed.slice(0, 40) : packed.slice(40) });
  assert.match(await call(part(2)), /Start again with part 1/);
  assert.deepEqual(await call(part(1)), { received: 1, of: 2 });
  assert.deepEqual(await call(part(2)), { file: "uploads/a.stl", bytes: stl.length });
  assert.ok(fs.readFileSync(path.join(g.uploads, "a.stl")).equals(stl));
  const whole = { sha256, data: stl.toString("base64") };
  assert.match(await call({ ...whole, name: "a.stl" }), /already exists/);
  assert.match(await call({ ...whole, name: "b.stl", sha256: "0".repeat(64) }), /does not match/);
  assert.match(await call({ ...whole, name: "b.3mf" }), /not a valid/);
  for (const name of ["../b.stl", "/tmp/b.stl", ".b.stl", "b.sh"]) assert.match(await call({ ...whole, name }), /plain file name/, name);
  const bomb = gzipSync(Buffer.alloc(60 * 1024 * 1024));
  assert.match(await call({ name: "c.stl", sha256, gzip: true, data: bomb.toString("base64") }), /too large/);
  assert.deepEqual(fs.readdirSync(g.uploads), ["a.stl"]);
});

test("create_model stores the result, reports its size and refuses file access", async (t) => {
  const g = await start(t, { env: { ALLOW_PRINT: "true" } });
  const client = await g.connect();
  const create = (code, name = "p.stl") => client.callTool({ name: "create_model", arguments: { name, code } });
  const made = await create("cube(1);");
  assert.equal(made.isError, undefined, made.content[0].text);
  const info = JSON.parse(made.content[0].text);
  assert.equal(info.file, "uploads/p.stl");
  assert.deepEqual(info.size_mm, [10, 5, 2.5]);
  assert.doesNotMatch(info.messages.join(), /TOKEN|CF_/);
  assert.match((await create("cube(1);")).content[0].text, /already exists/);
  assert.match((await create("broken", "q.stl")).content[0].text, /Parser error in file model\.scad/);
  for (const code of ['import("/proc/1/environ");', 'include </etc/passwd>', 'surface (file="x");', "use <x>"]) {
    assert.match((await create(code, "q.stl")).content[0].text, /not allowed/, code);
  }
  assert.match((await client.callTool({ name: "slice_model", arguments: { files: ["uploads/p.stl"], trays: [2] } })).content[0].text, /"file":"sliced\//);
});
