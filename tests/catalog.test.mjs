import assert from "node:assert/strict";
import test from "node:test";
import { createCatalog } from "../docker/catalog.mjs";

const design = { id: 1, slug: "hook", title: "Hook", defaultInstanceId: 11, instances: [{ id: 11, title: "P", prediction: 600, weight: 5, instanceFilaments: [{ type: "PLA", color: "#111111" }] }], summary: "<p>Nice &amp; small</p>", coverUrl: "https://makerworld.bblmw.com/c.jpg" };
function web(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers });
    const [, answer] = Object.entries(routes).find(([part]) => String(url).includes(part)) ?? [];
    if (!answer) return new Response("{}", { status: 404 });
    if (answer instanceof Function) return answer(init);
    return Response.json(answer);
  };
  return { fetch, calls };
}
const image = () => new Response("img", { headers: { "content-type": "image/webp" } });

test("search mixes sources, adds pictures and survives a failing source", async () => {
  const { fetch } = web({
    "select/design2": { hits: [{ id: 1, slug: "hook", title: "x", titleTranslated: "Hook", cover: "https://makerworld.bblmw.com/c.jpg" }] },
    "c.jpg": image, "graphql": () => new Response("no", { status: 500 }),
  });
  const { content } = await createCatalog({ fetch }).search({ query: "hook" });
  const body = JSON.parse(content[0].text);
  assert.deepEqual(body.results.map((r) => [r.id, r.title]), [["makerworld:1", "Hook"]]);
  assert.match(body.problems[0], /printables.*500/);
  assert.equal(content.at(-1).mimeType, "image/webp");
  await assert.rejects(createCatalog({ fetch }).search({ query: "hook", source: "thingiverse" }), /Unknown source/);
});

test("details are plain text with profiles", async () => {
  const { fetch } = web({ "design/1": design, commentandrating: { hits: [{ ratingItem: { content: "Good" } }] }, "c.jpg": image });
  const model = JSON.parse((await createCatalog({ fetch }).details({ id: "makerworld:1" })).content[0].text);
  assert.equal(model.description, "Nice & small");
  assert.deepEqual(model.comments, ["Good"]);
  assert.deepEqual([model.files[0].file_id, model.files[0].default, model.files[0].minutes], ["11", true, 10]);
});

test("MakerWorld downloads need a token, which only its API receives", async () => {
  const { fetch, calls } = web({ "f3mf": { name: "a.3mf", url: "https://makerworld.bblmw.com/a.3mf?key=1" }, "a.3mf": () => new Response("PK"), "design/1": design });
  await assert.rejects(createCatalog({ fetch }).download({ id: "makerworld:1" }, 100), /MAKERWORLD_TOKEN/);
  const got = await createCatalog({ fetch, makerworldToken: "geheim" }).download({ id: "makerworld:1" }, 100);
  assert.deepEqual([got.name, got.data.toString()], ["a.3mf", "PK"]);
  assert.deepEqual(calls.filter((c) => JSON.stringify(c.headers).includes("geheim")).map((c) => new URL(c.url).host), ["api.bambulab.com"]);
  await assert.rejects(createCatalog({ fetch, makerworldToken: "x" }).download({ id: "makerworld:1", file_id: "99" }, 100), /has no file 99/);
  await assert.rejects(createCatalog({ fetch, makerworldToken: "x" }).download({ id: "makerworld:1" }, 1), /larger than/);
  const expired = web({ "f3mf": () => Response.json({ error: "log in" }, { status: 403 }), "design/1": design });
  await assert.rejects(createCatalog({ fetch: expired.fetch, makerworldToken: "x" }).download({ id: "makerworld:1" }, 9), /expired/);
});

test("downloads never leave the known hosts, not even by redirect", async () => {
  for (const url of ["http://makerworld.bblmw.com/a", "https://192.168.1.1/a", "https://evilbblmw.com/a", "https://bblmw.com.evil.com/a", "https://makerworld.bblmw.com:8443/a"]) {
    const { fetch } = web({ "f3mf": { name: "a.3mf", url }, "design/1": design });
    await assert.rejects(createCatalog({ fetch, makerworldToken: "x" }).download({ id: "makerworld:1" }, 9), /Refusing/, url);
  }
  const { fetch, calls } = web({
    "design/1": design, "f3mf": { name: "a.3mf", url: "https://makerworld.bblmw.com/a.3mf" },
    "bblmw.com/a.3mf": () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/secret" } }),
  });
  await assert.rejects(createCatalog({ fetch, makerworldToken: "x" }).download({ id: "makerworld:1" }, 9), /Refusing/);
  assert.ok(!calls.some((c) => c.url.includes("127.0.0.1")));
});

test("Printables points to the browser, and ids are checked", async () => {
  const catalog = createCatalog({ fetch: async () => { throw new Error("no request expected"); } });
  await assert.rejects(catalog.download({ id: "printables:3" }, 9), /only in a browser/);
  for (const id of ["makerworld:../x", "makerworld:", "file:1", undefined]) await assert.rejects(catalog.details({ id }), /Use an id/);
});

test("Thingiverse appears only with a token, searches via its API and lists only model files", async () => {
  const { fetch, calls } = web({
    "search/hook": { hits: [{ id: 5, name: "Hook", creator: { name: "A" }, public_url: "https://www.thingiverse.com/thing:5", preview_image: "https://img" }] },
    "things/5/files": [{ id: 9, name: "hook.stl", size: 1234 }, { id: 8, name: "readme.txt", size: 10 }],
    "things/5": { name: "Hook", creator: { name: "A" }, public_url: "https://www.thingiverse.com/thing:5", like_count: 3, description: "A <b>hook</b>" },
  });
  await assert.rejects(createCatalog({ fetch }).search({ query: "hook", source: "thingiverse" }), /Unknown source/);
  const cat = createCatalog({ fetch, thingiverseToken: "t" });
  const results = JSON.parse((await cat.search({ query: "hook", source: "thingiverse" })).content[0].text).results;
  assert.deepEqual(results.map((r) => r.id), ["thingiverse:5"]);
  assert.ok(calls.every((c) => JSON.stringify(c.headers).includes("Bearer t")), "every Thingiverse call is authorized");
  const det = JSON.parse((await cat.details({ id: "thingiverse:5" })).content[0].text);
  assert.deepEqual([det.description, det.files.map((f) => f.file_id)], ["A hook", ["9"]]);
});

test("Thingiverse downloads go through the browser, mapping the file id to its name", async () => {
  const { fetch } = web({ "things/5/files": [{ id: 9, name: "hook.stl", size: 1234 }, { id: 8, name: "readme.txt" }] });
  const seen = [];
  const browserDownload = async (args) => { seen.push(args); return { name: args.filename ?? "first.stl", data: Buffer.from("STL") }; };
  const cat = createCatalog({ fetch, thingiverseToken: "t", browserDownload });
  const got = await cat.download({ id: "thingiverse:5", file_id: "9" }, 100);
  assert.deepEqual([got.name, got.data.toString()], ["hook.stl", "STL"]);
  assert.deepEqual(seen[0], { source: "thingiverse", rawId: "5", filename: "hook.stl", maxBytes: 100 });
  await assert.rejects(cat.download({ id: "thingiverse:5", file_id: "77" }, 100), /no file 77/);
  await assert.rejects(createCatalog({ fetch, thingiverseToken: "t" }).download({ id: "thingiverse:5" }, 9), /MODEL_BROWSER/);
});

test("with the browser on, Printables is tried through it and surfaces the challenge", async () => {
  const cat = createCatalog({ fetch: async () => { throw new Error("no http"); }, browserDownload: async ({ source }) => { throw new Error(`${source} is showing a human-verification challenge`); } });
  await assert.rejects(cat.download({ id: "printables:3" }, 9), /printables is showing a human-verification challenge/);
});
