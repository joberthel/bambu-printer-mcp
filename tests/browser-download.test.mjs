import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createBrowserDownloads } from "../docker/browser-download.mjs";

// A stand-in for Patchright's chromium: it never opens a real browser, but it tracks how many contexts
// are live at once (to prove the serialization) and hands back a page whose "download" saves fixed bytes.
function fakeChromium({ hasDownload = true, bytes = Buffer.from("STL"), filename = "hook.stl" } = {}) {
  let live = 0, maxLive = 0;
  const clickable = { async count() { return 1; }, async scrollIntoViewIfNeeded() {}, async click() {} };
  const chromium = {
    async launchPersistentContext() {
      live++; maxLive = Math.max(maxLive, live);
      const page = {
        async goto() {}, async waitForTimeout() {}, async content() { return ""; },
        locator: () => ({ first: () => clickable }),
        getByRole: () => ({ first: () => ({ async click() {} }) }),
        async waitForEvent() {
          if (!hasDownload) throw new Error("no download");
          return { suggestedFilename: () => filename, async saveAs(p) { await fs.writeFile(p, bytes); } };
        },
      };
      return { pages: () => [page], async newPage() { return page; }, async close() { live--; } };
    },
  };
  return { chromium, stats: () => ({ maxLive }) };
}

const profile = () => fs.mkdtemp(path.join(os.tmpdir(), "bd-test-"));

test("captures the file, enforces the cap, and runs one browser at a time", async () => {
  const { chromium, stats } = fakeChromium({ bytes: Buffer.from("HELLO") });
  const bd = createBrowserDownloads({ profileDir: await profile(), launch: chromium });
  const [a, b] = await Promise.all([
    bd.download({ source: "thingiverse", rawId: "5", filename: "hook.stl", maxBytes: 100 }),
    bd.download({ source: "thingiverse", rawId: "6", maxBytes: 100 }),
  ]);
  assert.deepEqual([a.name, a.data.toString(), b.data.toString()], ["hook.stl", "HELLO", "HELLO"]);
  assert.equal(stats().maxLive, 1, "contexts never overlap");
  await assert.rejects(bd.download({ source: "thingiverse", rawId: "5", maxBytes: 1 }), /larger than/);
  await assert.rejects(bd.download({ source: "nope", rawId: "1", maxBytes: 1 }), /No browser download/);
  assert.deepEqual(bd.sources, ["thingiverse", "printables"]);
});

test("a site that yields no file becomes a clear human-check message", async () => {
  const { chromium } = fakeChromium({ hasDownload: false });
  const bd = createBrowserDownloads({ profileDir: await profile(), launch: chromium });
  await assert.rejects(bd.download({ source: "printables", rawId: "3", maxBytes: 100 }), /human-verification challenge/);
});
