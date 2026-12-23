// Search and download of printable models, without a browser.
//
// MakerWorld:  search and details are public; downloads need MAKERWORLD_TOKEN (the owner's login).
// Printables:  search and details only. Its downloads sit behind a bot check, which this module does not try to pass.
// Thingiverse: search and details via its official API (THINGIVERSE_TOKEN); the download is gated by a human
//              check, so it goes through the browser backend (browserDownload), like a person clicking download.
const AGENT = "bambu-gateway/1.0";
const TIMEOUT_MS = 30_000;
const IMAGE_BYTES = 400 * 1024;
// Downloads and pictures are fetched from these hosts only, so a manipulated answer cannot point into the home network.
const FILE_HOSTS = /(^|\.)(bblmw\.com|printables\.com|thingiverse\.com)$/;

const text = (html, max) => {
  const plain = String(html ?? "").replace(/<(br|\/p|\/li|\/h\d)[^>]*>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
  return plain.length > max ? `${plain.slice(0, max)}…` : plain;
};
const minutes = (seconds) => seconds ? Math.round(seconds / 60) : undefined;

export function createCatalog({ makerworldToken, thingiverseToken, browserDownload, fetch = globalThis.fetch } = {}) {
  async function json(url, init = {}) {
    const response = await fetch(url, { ...init, headers: { "user-agent": AGENT, accept: "application/json", ...init.headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = await response.json().catch(() => undefined);
    if (!response.ok || body === undefined) {
      throw Object.assign(new Error(`${new URL(url).hostname} answered ${response.status}${body?.error ? `: ${String(body.error).slice(0, 200)}` : ""}`), { status: response.status });
    }
    return body;
  }

  /** Follows redirects itself, checking the host each time. It never sends a login. */
  async function file(url, maxBytes) {
    let current = new URL(url);
    for (let hop = 0; hop < 5; hop++) {
      if (current.protocol !== "https:" || current.port || !FILE_HOSTS.test(current.hostname)) throw new Error(`Refusing to load from ${current.host}.`);
      const response = await fetch(current, { redirect: "manual", headers: { "user-agent": AGENT }, signal: AbortSignal.timeout(5 * 60_000) });
      if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
        await response.body?.cancel();
        current = new URL(response.headers.get("location"), current);
        continue;
      }
      if (!response.ok) throw new Error(`${current.hostname} answered ${response.status}.`);
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > maxBytes) throw new Error(`The file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`);
        chunks.push(chunk);
      }
      return { data: Buffer.concat(chunks), type: response.headers.get("content-type")?.split(";")[0] };
    }
    throw new Error("Too many redirects.");
  }

  const API = "https://api.bambulab.com/v1";
  const makerworld = {
    async search(query, limit) {
      const { hits = [] } = await json(`${API}/search-service/select/design2?${new URLSearchParams({ keyword: query, limit, offset: 0 })}`);
      return hits.map((hit) => ({
        id: `makerworld:${hit.id}`, title: hit.titleTranslated || hit.title, author: hit.designCreator?.name, url: `https://makerworld.com/en/models/${hit.id}-${hit.slug}`,
        likes: hit.likeCount, downloads: hit.downloadCount, prints: hit.printCount, license: hit.license, image: makerworldImage(hit.cover),
      }));
    },
    async details(id) {
      const [design, comments] = await Promise.all([
        json(`${API}/design-service/design/${id}`),
        json(`${API}/comment-service/commentandrating?${new URLSearchParams({ designId: id, limit: 6, msgId: 0, msgType: 0 })}`).catch(() => ({})),
      ]);
      return {
        id: `makerworld:${id}`, title: design.titleTranslated || design.title, author: design.designCreator?.name, url: `https://makerworld.com/en/models/${id}-${design.slug}`,
        license: design.license, likes: design.likeCount, downloads: design.downloadCount, prints: design.printCount,
        description: text(design.summaryTranslated || design.summary, 3000),
        files: (design.instances ?? []).map((instance) => {
          const info = instance.extention?.modelInfo ?? {};
          const printers = [info.compatibility, ...(info.otherCompatibility ?? [])].filter(Boolean);
          return {
            file_id: String(instance.id), type: "3mf", default: instance.id === design.defaultInstanceId, title: instance.titleTranslated || instance.title,
            notes: text(instance.summaryTranslated || instance.summary, 400), minutes: minutes(instance.prediction), weight_g: instance.weight, needs_ams: instance.needAms,
            filaments: (instance.instanceFilaments ?? []).map((f) => `${f.type} ${f.color}`),
            printers: [...new Set(printers.map((p) => `${p.devProductName} ${p.nozzleDiameter}`))],
            rating: instance.ratingCount ? Math.round(instance.ratingScoreTotal / instance.ratingCount * 10) / 10 : undefined, ratings: instance.ratingCount,
          };
        }),
        comments: (comments.hits ?? []).map((hit) => text(hit.ratingItem?.content || hit.commentItem?.content || hit.comment?.content, 300)).filter(Boolean),
        images: [design.coverUrl, ...(design.designExtension?.design_pictures ?? []).map((p) => p.url)].filter(Boolean).map(makerworldImage),
      };
    },
    async download(id, fileId, maxBytes) {
      if (!makerworldToken) throw new Error("MakerWorld downloads need MAKERWORLD_TOKEN in the server's .env. Tell the user, and give them the model's link.");
      const design = await json(`${API}/design-service/design/${id}`);
      const wanted = String(fileId ?? design.defaultInstanceId);
      if (!(design.instances ?? []).some((instance) => String(instance.id) === wanted)) throw new Error(`Model ${id} has no file ${wanted}. See get_model.`);
      const link = await json(`${API}/design-service/instance/${wanted}/f3mf?type=download`, { headers: { authorization: `Bearer ${makerworldToken}` } }).catch((error) => {
        if (error.status === 401 || error.status === 403) throw new Error(`MakerWorld refused the download (${error.message}). The MAKERWORLD_TOKEN has probably expired; the user must renew it.`);
        throw error;
      });
      return { name: link.name || `${design.slug}.3mf`, ...(await file(link.url, maxBytes)) };
    },
  };

  const thingiverseHeaders = { authorization: `Bearer ${thingiverseToken}` };
  async function thingiverseFiles(id) {
    const files = await json(`https://api.thingiverse.com/things/${id}/files`, { headers: thingiverseHeaders });
    return (Array.isArray(files) ? files : []).filter((f) => /\.(stl|3mf)$/i.test(f.name));
  }
  const thingiverse = {
    enabled: Boolean(thingiverseToken),
    async search(query, limit) {
      const { hits = [] } = await json(`https://api.thingiverse.com/search/${encodeURIComponent(query)}?${new URLSearchParams({ type: "things", per_page: limit })}`, { headers: thingiverseHeaders });
      return hits.slice(0, limit).map((hit) => ({
        id: `thingiverse:${hit.id}`, title: hit.name, author: hit.creator?.name, url: hit.public_url, likes: hit.like_count, image: hit.preview_image || hit.thumbnail,
        download: browserDownload ? undefined : "only by the user in a browser",
      }));
    },
    async details(id) {
      const [thing, files] = await Promise.all([json(`https://api.thingiverse.com/things/${id}`, { headers: thingiverseHeaders }), thingiverseFiles(id)]);
      return {
        id: `thingiverse:${id}`, title: thing.name, author: thing.creator?.name, url: thing.public_url, license: thing.license, likes: thing.like_count, downloads: thing.download_count,
        description: text(thing.description, 3000),
        files: files.map((f) => ({ file_id: String(f.id), type: f.name.split(".").at(-1).toLowerCase(), title: f.name, bytes: f.size })),
        images: [thing.thumbnail].filter(Boolean),
        ...(browserDownload ? {} : { download: "only by the user in a browser" }),
      };
    },
    async download(id, fileId, maxBytes) {
      if (!browserDownload) throw new Error("Thingiverse downloads need the browser backend. Set MODEL_BROWSER=1 on the server, or download the file yourself and use upload_model.");
      let filename;
      if (fileId !== undefined) {
        const file = (await thingiverseFiles(id)).find((f) => String(f.id) === String(fileId));
        if (!file) throw new Error(`Model ${id} has no file ${fileId}. See get_model.`);
        filename = file.name;
      }
      return browserDownload({ source: "thingiverse", rawId: String(id), filename, maxBytes });
    },
  };

  const graphql = async (query, variables) => {
    const { data, errors } = await json("https://api.printables.com/graphql/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables }) });
    if (!data) throw new Error(`Printables: ${errors?.[0]?.message ?? "no data"}`);
    return data;
  };
  const printablesImage = (image) => image?.filePath && `https://media.printables.com/${image.filePath}`;
  const printables = {
    async search(query, limit) {
      const data = await graphql("query($q:String!,$n:Int!){searchPrints2(query:$q,limit:$n){items{id name slug likesCount downloadCount user{publicUsername} image{filePath}}}}", { q: query, n: limit });
      return (data.searchPrints2?.items ?? []).map((item) => ({
        id: `printables:${item.id}`, title: item.name, author: item.user?.publicUsername, url: `https://www.printables.com/model/${item.id}-${item.slug}`,
        likes: item.likesCount, downloads: item.downloadCount, image: printablesImage(item.image), download: "only by the user in a browser",
      }));
    },
    async details(id) {
      const { print } = await graphql("query($id:ID!){print(id:$id){id name slug summary description license{name} likesCount downloadCount user{publicUsername} images{filePath} stls{id name fileSize}}}", { id });
      if (!print) throw new Error(`Printables has no model ${id}.`);
      return {
        id: `printables:${id}`, title: print.name, author: print.user?.publicUsername, url: `https://www.printables.com/model/${id}-${print.slug}`, license: print.license?.name,
        likes: print.likesCount, downloads: print.downloadCount, description: text(print.description || print.summary, 3000),
        files: (print.stls ?? []).map((f) => ({ file_id: String(f.id), title: f.name, bytes: f.fileSize })),
        download: "only by the user in a browser", images: (print.images ?? []).map(printablesImage).filter(Boolean),
      };
    },
    async download(id, _fileId, maxBytes) {
      if (browserDownload) return browserDownload({ source: "printables", rawId: String(id), maxBytes });
      throw new Error(`Printables allows downloads only in a browser. Ask the user to open https://www.printables.com/model/${id}/files and put the file into the server's models folder.`);
    },
  };

  // A source with enabled:false (Thingiverse without a token) drops out entirely, so it is neither searched
  // nor a valid id prefix.
  const sources = Object.fromEntries(Object.entries({ makerworld, thingiverse, printables }).filter(([, src]) => src.enabled !== false));

  function locate(id) {
    const [, source, number] = /^(makerworld|thingiverse|printables):(\d{1,15})$/.exec(String(id)) ?? [];
    if (!source || !sources[source]) throw new Error('Use an id from search_models, e.g. "makerworld:1856231".');
    return [sources[source], number];
  }

  /** Small pictures as MCP image content; a missing or large one is simply left out. */
  async function pictures(urls) {
    const loaded = await Promise.all(urls.map((url) => url ? file(url, IMAGE_BYTES).catch(() => undefined) : undefined));
    return loaded.map((image) => image && /^image\/(jpeg|png|webp|gif)$/.test(image.type) ? { type: "image", data: image.data.toString("base64"), mimeType: image.type } : undefined);
  }

  return {
    async search({ query, source, limit = 8 }) {
      if (typeof query !== "string" || !query.trim()) throw new Error("query is required.");
      const count = Math.min(20, Math.max(1, Math.trunc(limit) || 8));
      const names = source ? [source] : Object.keys(sources);
      if (names.some((name) => !Object.hasOwn(sources, name))) throw new Error(`Unknown source ${source}.`);
      const settled = await Promise.allSettled(names.map((name) => sources[name].search(query.trim(), count)));
      const lists = settled.map((s) => s.value ?? []);
      const results = [];
      for (let i = 0; i < count && results.length < count; i++) {
        for (const list of lists) if (list[i] && results.length < count) results.push(list[i]);
      }
      const problems = settled.flatMap((s, i) => s.status === "rejected" ? [`${names[i]}: ${s.reason.message}`] : []);
      if (!results.length && problems.length) throw new Error(problems.join("; "));
      const images = await pictures(results.map((r) => r.image));
      return {
        content: [
          { type: "text", text: JSON.stringify({ results: results.map(({ image, ...rest }) => rest), ...(problems.length ? { problems } : {}) }) },
          ...images.flatMap((image, i) => image ? [{ type: "text", text: `${results[i].id}:` }, image] : []),
        ],
      };
    },
    async details({ id }) {
      const [source, number] = locate(id);
      const { images, ...model } = await source.details(number);
      return { content: [{ type: "text", text: JSON.stringify(model) }, ...(await pictures([...new Set(images)].slice(0, 4))).filter(Boolean)] };
    },
    async download({ id, file_id: fileId }, maxBytes) {
      const [source, number] = locate(id);
      return source.download(number, fileId, maxBytes);
    },
  };
}

function makerworldImage(url) {
  return url && `${url.split("?")[0]}?x-oss-process=image/resize,w_400/format,webp`;
}
