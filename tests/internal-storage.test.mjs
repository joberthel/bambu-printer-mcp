import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { Duplex, duplexPair } from "node:stream";
import test from "node:test";
import { listInternalStorage, uploadToInternalStorage } from "../dist/printers/internal-storage.js";

/** A printer-side tunnel: answers login and setup, then hands each command to onCommand. */
function printer(onCommand, { loginMagic = 0x0001013f } = {}) {
  return async () => {
    const [client, server] = duplexPair();
    let buffer = Buffer.alloc(0);
    const send = (magic, json) => {
      const body = json ? Buffer.from(JSON.stringify(json)) : Buffer.alloc(0);
      const header = Buffer.alloc(16);
      header.writeUInt32LE(body.length, 0);
      header.writeUInt32LE(magic, 4);
      const frame = Buffer.concat([header, body]);
      server.write(frame.subarray(0, 5)); // frames may arrive split
      server.write(frame.subarray(5));
    };
    server.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 16 && buffer.length >= 16 + buffer.readUInt32LE(0)) {
        const end = 16 + buffer.readUInt32LE(0);
        const magic = buffer.readUInt32LE(4);
        const body = buffer.subarray(16, end);
        buffer = buffer.subarray(end);
        if (magic === 0x0101013f) { assert.equal(body.toString("ascii"), "bblp\0\0\0\x0012345678"); send(loginMagic); continue; }
        const split = body.indexOf("\n\n");
        const json = JSON.parse((split < 0 ? body : body.subarray(0, split)).toString());
        if (json.mtype === 12291) { send(0x0002013f, { mtype: 12291, result: 0 }); continue; }
        onCommand(json, split < 0 ? undefined : body.subarray(split + 2), (reply) => send(0x0002013f, { mtype: 12289, cmdtype: json.cmdtype, sequence: json.sequence, ...reply }));
      }
    });
    assert.ok(client instanceof Duplex);
    return client;
  };
}

test("uploads in the announced chunks and sends the MD5 with the last one", async () => {
  const data = randomBytes(10_000);
  const got = [];
  let init, md5;
  const progress = [];
  await uploadToInternalStorage("h", "12345678", "a.3mf", data, {
    onProgress: (sent, total) => progress.push([sent, total]),
    connect: printer((json, chunk, reply) => {
      if (!chunk) { init = json.req; return reply({ result: 1, reply: { chunk_size: 4096, offset: 0 } }); }
      assert.equal(json.req.offset, got.reduce((n, c) => n + c.length, 0));
      got.push(chunk);
      if (json.req.file_md5) { md5 = json.req.file_md5; reply({ result: 1 }); reply({ result: 0 }); }
    }),
  });
  assert.deepEqual(init, { type: "model", storage: "emmc", path: "a.3mf", total: 10_000 });
  assert.deepEqual(got.map((c) => c.length), [4096, 4096, 1808]);
  assert.ok(Buffer.concat(got).equals(data));
  assert.equal(md5, createHash("md5").update(data).digest("hex"));
  assert.deepEqual(progress.at(-1), [10_000, 10_000]);
});

test("reports refused uploads, logins, bad names and a silent printer", async () => {
  const upload = (connect, name = "a.3mf") => uploadToInternalStorage("h", "12345678", name, Buffer.from("x"), { connect, timeoutMs: 200 });
  await assert.rejects(upload(printer((_j, _c, reply) => reply({ result: 19 }))), /already has a file/);
  await assert.rejects(upload(printer((_j, _c, reply) => reply({ result: 17 }))), /unavailable/);
  await assert.rejects(upload(printer((_j, chunk, reply) => reply({ result: chunk ? 15 : 1 }))), /rejected the uploaded file \(result 15\)/);
  await assert.rejects(upload(printer(() => {}, { loginMagic: 0x3ff })), /login/);
  await assert.rejects(upload(printer(() => {})), /did not answer/);
  await assert.rejects(upload(printer(() => {}), "../a.3mf"), /plain \.3mf file name/);
});

test("lists files across several replies", async () => {
  const files = await listInternalStorage("h", "12345678", { connect: printer((_json, _chunk, reply) => {
    reply({ result: 1, reply: { file_lists: [{ name: "a.3mf", path: "/x/a.3mf", size: 1 }] } });
    reply({ result: 0, reply: { file_lists: [{ name: "b.3mf", path: "/x/b.3mf", size: 2 }] } });
  }) });
  assert.deepEqual(files, [{ name: "a.3mf", path: "/x/a.3mf", size: 1 }, { name: "b.3mf", path: "/x/b.3mf", size: 2 }]);
});
