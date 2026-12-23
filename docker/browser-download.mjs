// Browser-based downloads for sites that gate their files behind a human check, using Patchright
// (a Playwright fork that is harder to detect). The user asks for a specific model and this fetches
// that one file, the way they would by hand — it is not a crawler.
//
// Verified live for Thingiverse. Printables usually still shows a Cloudflare challenge; then it tells
// the user to open the file themselves. A persistent profile keeps any login the user does once.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const NAV_MS = 45_000;
const STEP_MS = 20_000;
const CHALLENGE = /cf-turnstile|Verify you are human|Just a moment/i;

export function createBrowserDownloads({ profileDir, launch } = {}) {
  const dir = profileDir ?? path.join(os.homedir(), ".browser-profile");
  let chain = Promise.resolve(); // one browser at a time: Chromium is heavy and a profile is single-use
  let launcher = launch;

  async function withPage(run) {
    const previous = chain;
    let release;
    chain = new Promise((resolve) => { release = resolve; });
    await previous.catch(() => {});
    let context;
    try {
      if (!launcher) ({ chromium: launcher } = await import("patchright"));
      await fs.mkdir(dir, { recursive: true }).catch(() => {});
      await fs.rm(path.join(dir, "SingletonLock"), { force: true }).catch(() => {}); // left behind by a crash
      context = await launcher.launchPersistentContext(dir, { headless: false, acceptDownloads: true });
      const page = context.pages()[0] ?? await context.newPage();
      return await run(page, context);
    } finally {
      await context?.close().catch(() => {});
      release();
    }
  }

  /** Saves a captured download to a temp file and returns its bytes, enforcing the size cap. */
  async function collect(download, maxBytes) {
    const temp = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "bd-")), download.suggestedFilename() || "model");
    try {
      await download.saveAs(temp);
      const { size } = await fs.stat(temp);
      if (size > maxBytes) throw new Error(`The file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`);
      return { name: download.suggestedFilename() || path.basename(temp), data: await fs.readFile(temp) };
    } finally {
      await fs.rm(path.dirname(temp), { recursive: true, force: true }).catch(() => {});
    }
  }

  const handlers = {
    // Verified live: the per-file button opens a prompt whose "Download as a guest" button starts the download.
    // When logged in, the first click may download directly, so the event is awaited around both clicks.
    async thingiverse(page, { rawId, filename, maxBytes }) {
      await page.goto(`https://www.thingiverse.com/thing:${rawId}/files`, { waitUntil: "domcontentloaded", timeout: NAV_MS });
      await page.waitForTimeout(3000);
      if (CHALLENGE.test(await page.content())) throw challenge("Thingiverse", rawId);
      const button = filename
        ? page.locator(`button[aria-label="Download ${cssEscape(filename)}"]:visible`).first()
        : page.locator('button[aria-label^="Download "][aria-label$=".3mf" i]:visible, button[aria-label^="Download "][aria-label$=".stl" i]:visible').first();
      if (!(await button.count())) throw new Error(`Thingiverse model ${rawId} has no downloadable STL or 3MF${filename ? ` named ${filename}` : ""}.`);
      const download = page.waitForEvent("download", { timeout: STEP_MS }).catch(() => undefined);
      await button.scrollIntoViewIfNeeded();
      await button.click();
      const guest = page.getByRole("button", { name: /Download as a guest/i }).first();
      await guest.click({ timeout: 6000 }).catch(() => {}); // absent when the first click already downloaded
      const captured = await download ?? await page.waitForEvent("download", { timeout: STEP_MS });
      return collect(captured, maxBytes);
    },
    async printables(page, { rawId }) {
      await page.goto(`https://www.printables.com/model/${rawId}/files`, { waitUntil: "domcontentloaded", timeout: NAV_MS });
      await page.waitForTimeout(3000);
      if (CHALLENGE.test(await page.content())) throw challenge("Printables", rawId);
      const download = page.waitForEvent("download", { timeout: STEP_MS }).catch(() => undefined);
      await page.getByRole("button", { name: /download|herunterladen/i }).first().click({ timeout: 8000 }).catch(() => {});
      const captured = await download;
      if (!captured) throw challenge("Printables", rawId);
      return collect(captured, maxBytes);
    },
  };

  return {
    sources: Object.keys(handlers),
    async download({ source, rawId, filename, maxBytes }) {
      const handler = handlers[source];
      if (!handler) throw new Error(`No browser download for ${source}.`);
      return withPage((page) => handler(page, { rawId, filename, maxBytes }));
    },
  };
}

function challenge(site, rawId) {
  return new Error(`${site} is showing a human-verification challenge for model ${rawId}, which the server cannot pass by itself. Open the model in your own browser, download the file, and put it in the server's models folder or send it with upload_model.`);
}
function cssEscape(text) { return String(text).replace(/(["\\])/g, "\\$1"); }
