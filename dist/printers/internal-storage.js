import tls from "node:tls";
import { createHash } from "node:crypto";
/**
 * File tunnel (TLS, port 6000) to the printer's internal storage (eMMC), for printing without a USB stick.
 * Protocol taken from the fork owner's bambu-sprout project, which prints this way on a P2S.
 * Jobs stored here are referenced as brtc://emmc/<name>.
 */
export const INTERNAL_STORAGE_URL = "brtc://emmc/";
const LOGIN_REQUEST = 0x0101013f;
const LOGIN_REPLY = 0x0001013f;
const CONTROL_REQUEST = 0x0102013f;
const CONTROL_REPLY = 0x0002013f;
const TYPE_SETUP = 12291;
const TYPE_JSON = 12289;
const COMMAND_LIST = 1;
const COMMAND_UPLOAD = 5;
const RESULT_OK = 0;
const RESULT_CONTINUE = 1;
const RESULT_UNAVAILABLE = 17;
const RESULT_EXISTS = 19;
const HEADER_BYTES = 16;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const connectTls = (host, timeoutMs) => new Promise((resolve, reject) => {
    // Printers present a self-signed certificate, as on the FTPS and MQTT ports.
    const socket = tls.connect({ host, port: 6000, rejectUnauthorized: false });
    const timer = setTimeout(() => socket.destroy(new Error("The printer's file tunnel (port 6000) did not answer.")), timeoutMs);
    socket.once("secureConnect", () => { clearTimeout(timer); socket.removeListener("error", reject); resolve(socket); });
    socket.once("error", error => { clearTimeout(timer); reject(error); });
});
/** End of the leading JSON object, which binary data may follow. */
function jsonEnd(body) {
    if (body[0] !== 0x7b)
        return -1;
    let depth = 0, inString = false;
    for (let i = 0; i < body.length; i++) {
        const byte = body[i];
        if (inString) {
            if (byte === 0x5c)
                i++;
            else if (byte === 0x22)
                inString = false;
        }
        else if (byte === 0x22)
            inString = true;
        else if (byte === 0x7b)
            depth++;
        else if (byte === 0x7d && --depth === 0)
            return i + 1;
    }
    return -1;
}
class Tunnel {
    constructor(socket, timeoutMs) {
        this.socket = socket;
        this.timeoutMs = timeoutMs;
        this.received = Buffer.alloc(0);
        this.frames = [];
        this.frameSequence = 1;
        this.commandSequence = 0;
        socket.on("data", chunk => this.receive(chunk));
        socket.on("error", error => this.fail(error));
        socket.on("close", () => this.fail(new Error("The printer closed the file tunnel.")));
    }
    fail(error) { this.failure ?? (this.failure = error); this.wake?.(); }
    receive(chunk) {
        this.received = Buffer.concat([this.received, chunk]);
        while (this.received.length >= HEADER_BYTES) {
            const length = this.received.readUInt32LE(0);
            if (length > MAX_FRAME_BYTES) {
                this.fail(new Error("The file tunnel sent an oversized frame."));
                this.close();
                return;
            }
            if (this.received.length < HEADER_BYTES + length)
                break;
            this.frames.push({ magic: this.received.readUInt32LE(4), body: Buffer.from(this.received.subarray(HEADER_BYTES, HEADER_BYTES + length)) });
            this.received = this.received.subarray(HEADER_BYTES + length);
        }
        this.wake?.();
    }
    async write(magic, payload) {
        if (this.failure)
            throw this.failure;
        const header = Buffer.alloc(HEADER_BYTES);
        header.writeUInt32LE(payload.length, 0);
        header.writeUInt32LE(magic, 4);
        header.writeUInt32LE(this.frameSequence++, 8);
        let timer;
        try {
            await Promise.race([
                new Promise((resolve, reject) => this.socket.write(Buffer.concat([header, payload]), error => error ? reject(error) : resolve())),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("The file tunnel stalled while sending.")), this.timeoutMs); }),
            ]);
        }
        finally {
            clearTimeout(timer);
        }
    }
    async read(accept) {
        const deadline = Date.now() + this.timeoutMs;
        for (;;) {
            while (this.frames.length) {
                const { magic, body } = this.frames.shift();
                let json;
                const end = jsonEnd(body);
                if (end > 0) {
                    try {
                        json = JSON.parse(body.subarray(0, end).toString("utf8"));
                    }
                    catch { /* not a control reply */ }
                }
                if (accept(magic, json))
                    return json ?? {};
            }
            if (this.failure)
                throw this.failure;
            const remaining = deadline - Date.now();
            if (remaining <= 0)
                throw new Error("The printer did not answer on the file tunnel in time.");
            await new Promise(resolve => {
                const timer = setTimeout(resolve, remaining);
                this.wake = () => { clearTimeout(timer); resolve(); };
            });
            this.wake = undefined;
        }
    }
    async open(token) {
        const login = Buffer.alloc(16);
        login.write("bblp", 0, 8, "ascii");
        login.write(token.slice(0, 8), 8, 8, "ascii");
        await this.write(LOGIN_REQUEST, login);
        // Any other first frame means the login was refused.
        let accepted = false;
        await this.read(magic => { accepted = magic === LOGIN_REPLY; return true; });
        if (!accepted)
            throw new Error("The printer refused the file tunnel login.");
        await this.write(CONTROL_REQUEST, Buffer.from(JSON.stringify({
            sequence: 0, mtype: TYPE_SETUP, req: { t_av: 1, mtype: TYPE_JSON, peer_t: 3, pid: "00000001", ver: "02.03.00.00" },
        })));
        const setup = await this.read((magic, json) => magic === CONTROL_REPLY && json?.mtype === TYPE_SETUP);
        if (setup.result !== RESULT_OK)
            throw new Error(`The printer refused the file tunnel setup (result ${setup.result}).`);
    }
    nextCommand() { return ++this.commandSequence; }
    send(cmdtype, sequence, req, data) {
        const json = Buffer.from(JSON.stringify({ mtype: TYPE_JSON, cmdtype, sequence, req }));
        return this.write(CONTROL_REQUEST, data ? Buffer.concat([json, Buffer.from("\n\n"), data]) : json);
    }
    reply(cmdtype, sequence) {
        return this.read((magic, json) => magic === CONTROL_REPLY && json?.cmdtype === cmdtype && json.sequence === sequence);
    }
    close() { this.socket.destroy(); }
}
async function withTunnel(host, token, connect, timeoutMs, run) {
    const tunnel = new Tunnel(await connect(host, timeoutMs), timeoutMs);
    try {
        await tunnel.open(token);
        return await run(tunnel);
    }
    finally {
        tunnel.close();
    }
}
/** Uploads a print file to internal storage. The printer verifies the MD5 before it reports success. */
export async function uploadToInternalStorage(host, token, name, data, options = {}) {
    if (!/^[^/\\\0]+\.3mf$/i.test(name))
        throw new Error("Internal storage takes a plain .3mf file name.");
    if (!data.length)
        throw new Error("The print file is empty.");
    await withTunnel(host, token, options.connect ?? connectTls, options.timeoutMs ?? 30000, async (tunnel) => {
        options.signal?.throwIfAborted();
        const sequence = tunnel.nextCommand();
        await tunnel.send(COMMAND_UPLOAD, sequence, { type: "model", storage: "emmc", path: name, total: data.length });
        const start = await tunnel.reply(COMMAND_UPLOAD, sequence);
        if (start.result === RESULT_UNAVAILABLE)
            throw new Error("The printer reports its internal storage as unavailable.");
        if (start.result === RESULT_EXISTS)
            throw new Error(`Internal storage already has a file named ${name}.`);
        // Names are unique per job, so there is never a partial upload to continue.
        if (start.result !== RESULT_CONTINUE || Number(start.reply?.offset ?? 0) !== 0) {
            throw new Error(`The printer refused the upload to internal storage (result ${start.result}).`);
        }
        const announced = Number(start.reply?.chunk_size);
        const chunkBytes = announced > 0 ? Math.min(4 * 1024 * 1024, Math.max(1024, announced <= 1024 ? announced * 1024 : announced)) : 255 * 1024;
        const md5 = createHash("md5").update(data).digest("hex");
        for (let offset = 0, fragment = 0; offset < data.length; fragment++) {
            options.signal?.throwIfAborted();
            const chunk = data.subarray(offset, offset + chunkBytes);
            const last = offset + chunk.length === data.length;
            await tunnel.send(COMMAND_UPLOAD, sequence, { frag_id: fragment, offset, size: chunk.length, ...(last ? { file_md5: md5 } : {}) }, chunk);
            offset += chunk.length;
            options.onProgress?.(offset, data.length);
        }
        for (;;) {
            const done = await tunnel.reply(COMMAND_UPLOAD, sequence);
            if (done.result === RESULT_CONTINUE)
                continue;
            if (done.result !== RESULT_OK)
                throw new Error(`The printer rejected the uploaded file (result ${done.result}).`);
            return;
        }
    });
}
/** Files on internal storage. The protocol offers name, path and size, but no checksum. */
export async function listInternalStorage(host, token, options = {}) {
    return withTunnel(host, token, options.connect ?? connectTls, options.timeoutMs ?? 15000, async (tunnel) => {
        const sequence = tunnel.nextCommand();
        await tunnel.send(COMMAND_LIST, sequence, { type: "model", api_version: 2, notify: "DETAIL", storage: "internal" });
        const files = [];
        for (;;) {
            const part = await tunnel.reply(COMMAND_LIST, sequence);
            if (part.result === RESULT_UNAVAILABLE)
                return files;
            if (part.result !== RESULT_OK && part.result !== RESULT_CONTINUE)
                throw new Error(`The printer could not list internal storage (result ${part.result}).`);
            for (const file of Array.isArray(part.reply?.file_lists) ? part.reply.file_lists : []) {
                files.push({ name: String(file.name), path: String(file.path), size: Number(file.size) });
            }
            if (part.result === RESULT_OK)
                return files;
        }
    });
}
