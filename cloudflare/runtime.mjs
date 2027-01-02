/* What server/server.js needs from Node, on top of a Durable Object:
 *   fs   -> files kept in the object's SQLite storage
 *   http -> web Request/Response turned into Node-style req/res (JSON, file streaming, live SSE) */
import { Readable, Writable } from "node:stream";
import { Buffer } from "node:buffer";
import path from "node:path";
import * as crypto from "node:crypto";

const BLOCK = 1024 * 1024; // files are stored in 1 MB rows
const JSON_MAX = 10 * 1024 * 1024; // one Durable Object has 128 MB of memory
const SSE_BACKLOG = 4 * 1024 * 1024; // drop a live connection that stopped reading

const enoent = (f) => Object.assign(new Error("ENOENT: " + f), { code: "ENOENT" });
const bytes = (b) => (typeof b === "string" ? Buffer.from(b, "utf8") : Buffer.from(b.buffer, b.byteOffset, b.byteLength));
const exact = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

export function createFs(storage, { assets = {}, appDir = "/app", quota = 1024 ** 3 } = {}) {
  const sql = storage.sql;
  const all = (q, ...a) => sql.exec(q, ...a).toArray();
  sql.exec("CREATE TABLE IF NOT EXISTS names(name TEXT PRIMARY KEY, ino TEXT NOT NULL, size INTEGER NOT NULL)");
  sql.exec("CREATE TABLE IF NOT EXISTS blocks(ino TEXT NOT NULL, i INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(ino, i))");

  const find = (f) => all("SELECT ino, size FROM names WHERE name = ?", f)[0];
  const newIno = () => crypto.randomBytes(8).toString("hex");
  const tx = (fn) => storage.transactionSync(fn);
  const unlink = (f) => {
    const n = find(f);
    if (!n) return false;
    sql.exec("DELETE FROM blocks WHERE ino = ?", n.ino);
    sql.exec("DELETE FROM names WHERE name = ?", f);
    return true;
  };
  const block = (ino, i) => {
    const r = all("SELECT data FROM blocks WHERE ino = ? AND i = ?", ino, i)[0];
    if (!r) throw new Error("missing block " + ino + "/" + i);
    return Buffer.from(r.data);
  };
  const putBlock = (ino, i, b) => sql.exec("INSERT INTO blocks(ino, i, data) VALUES(?, ?, ?)", ino, i, exact(b));
  const asset = (f) => (path.dirname(f) === appDir ? assets[path.basename(f)] : undefined);

  // uploads cut off by a restart
  tx(() => {
    for (const r of all("SELECT name FROM names WHERE name LIKE '%.part'")) unlink(r.name);
    sql.exec("DELETE FROM blocks WHERE ino NOT IN (SELECT ino FROM names)");
  });

  const fs = {
    mkdirSync() {},
    existsSync: (f) => !!find(f) || asset(f) !== undefined,
    statSync(f) {
      const n = find(f);
      if (!n) throw enoent(f);
      return { size: n.size, isDirectory: () => false, isFile: () => true };
    },
    statfsSync: () => ({ bsize: 1, bavail: Math.max(0, quota - sql.databaseSize) }),
    readFileSync(f, enc) {
      const a = asset(f);
      if (a !== undefined) return enc ? a : Buffer.from(a);
      const n = find(f);
      if (!n) throw enoent(f);
      const parts = [];
      for (let i = 0; i * BLOCK < n.size; i++) parts.push(block(n.ino, i));
      const b = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      return enc ? b.toString("utf8") : b;
    },
    readFile(f, cb) {
      let b;
      try { b = fs.readFileSync(f); } catch (e) { return void queueMicrotask(() => cb(e)); }
      queueMicrotask(() => cb(null, b));
    },
    writeFileSync(f, data) {
      const b = bytes(data);
      tx(() => {
        unlink(f);
        const ino = newIno();
        for (let i = 0; i * BLOCK < b.length; i++) putBlock(ino, i, b.subarray(i * BLOCK, (i + 1) * BLOCK));
        sql.exec("INSERT INTO names(name, ino, size) VALUES(?, ?, ?)", f, ino, b.length);
      });
    },
    renameSync(a, b) {
      tx(() => {
        if (!find(a)) throw enoent(a);
        if (a === b) return;
        unlink(b);
        sql.exec("UPDATE names SET name = ? WHERE name = ?", b, a);
      });
    },
    readdirSync: (d) => all("SELECT name FROM names WHERE substr(name, 1, ?) = ?", d.length + 1, d + "/")
      .map((r) => r.name.slice(d.length + 1)).filter((x) => !x.includes("/")),
    rmSync(f, o) {
      if (!tx(() => unlink(f)) && !(o && o.force)) throw enoent(f);
    },
    rm(f, o, cb) {
      let err = null;
      try { fs.rmSync(f, o); } catch (e) { err = e; }
      queueMicrotask(() => cb && cb(err));
    },
    createReadStream(f, { start = 0, end } = {}) {
      const n = find(f);
      let pos = start;
      const last = Math.min(end ?? Infinity, (n ? n.size : 0) - 1);
      return new Readable({
        highWaterMark: 1,
        read() {
          try {
            if (!n) throw enoent(f);
            if (pos > last) return void this.push(null);
            const i = Math.floor(pos / BLOCK), off = pos - i * BLOCK;
            const b = block(n.ino, i).subarray(off, Math.min(BLOCK, last + 1 - i * BLOCK));
            pos += b.length;
            this.push(b);
          } catch (e) { this.destroy(e); }
        },
      });
    },
    createWriteStream(f) {
      const ino = newIno();
      let parts = [], held = 0, i = 0, size = 0;
      tx(() => { unlink(f); sql.exec("INSERT INTO names(name, ino, size) VALUES(?, ?, 0)", f, ino); });
      const flush = (final) => {
        if (!held || (!final && held < BLOCK)) return;
        let b = Buffer.concat(parts);
        while (b.length >= BLOCK || (final && b.length)) {
          const x = b.subarray(0, BLOCK);
          putBlock(ino, i++, x);
          size += x.length;
          b = b.subarray(x.length);
        }
        parts = b.length ? [Buffer.from(b)] : [];
        held = b.length;
      };
      return new Writable({
        write(c, _e, cb) {
          try { parts.push(c); held += c.length; flush(false); cb(); } catch (e) { cb(e); }
        },
        final(cb) {
          try { flush(true); sql.exec("UPDATE names SET size = ? WHERE name = ?", size, f); cb(); } catch (e) { cb(e); }
        },
      });
    },
  };
  return fs;
}

/* Node-style request */
function makeReq(request, url, headers) {
  let req;
  if (!request.body) {
    req = new Readable({ read() {} });
    // no body: "end" arrives once somebody listens; "close" only when the client leaves (live connections rely on it)
    req.on("newListener", (ev) => { if (ev === "end") queueMicrotask(() => req.emit("end")); });
  } else {
    const reader = request.body.getReader();
    const cap = url.pathname === "/api/lib" ? Infinity : JSON_MAX;
    let n = 0;
    req = new Readable({
      async read() {
        try {
          const { done, value } = await reader.read();
          if (done) return void this.push(null);
          n += value.byteLength;
          if (n > cap) return void this.destroy(Object.assign(new Error("too large"), { code: 413 }));
          this.push(Buffer.from(value));
        } catch (e) {
          this.emit("aborted");
          this.destroy(e);
        }
      },
      destroy(e, cb) { reader.cancel().catch(() => {}); cb(e); },
    });
    req.on("error", () => {});
  }
  req.method = request.method;
  req.url = url.pathname + url.search;
  req.headers = headers;
  req.socket = { remoteAddress: headers["x-forwarded-for"] };
  return req;
}

/* Node-style response: settles `done` with a web Response */
class Res extends Writable {
  constructor(req, beforeReply, settle) {
    super({ highWaterMark: 64 * 1024 });
    Object.assign(this, { req, beforeReply, settle, code: 200, h: {}, headersSent: false, ctl: null, wait: null });
    this.on("error", () => {});
  }
  writeHead(code, h) { this.code = code; this.h = h || {}; this.headersSent = true; return this; }
  reply(body) {
    this.beforeReply();
    const h = new Headers();
    for (const [k, v] of Object.entries(this.h)) if (!/^(connection|content-length)$/i.test(k)) h.set(k, String(v));
    const len = this.h["Content-Length"];
    if (this.req.method === "HEAD" && len !== undefined) h.set("Content-Length", String(len));
    if (body instanceof ReadableStream && len !== undefined && globalThis.FixedLengthStream)
      body = body.pipeThrough(new FixedLengthStream(Number(len)));
    const empty = this.req.method === "HEAD" || [204, 304].includes(this.code);
    this.settle(new Response(empty ? null : body, { status: this.code, headers: h }));
  }
  open() {
    const self = this;
    this.reply(new ReadableStream({
      start(c) { self.ctl = c; },
      pull() { const w = self.wait; self.wait = null; if (w) w(); },
      cancel() { self.ctl = null; self.req.destroy(); self.destroy(); },
    }, { highWaterMark: 2 }));
  }
  _write(c, _e, cb) {
    try {
      if (!this.ctl) this.open();
      this.ctl.enqueue(new Uint8Array(c));
      if (this.ctl.desiredSize > 0) return cb();
      this.wait = cb;
      if (this.writableLength > SSE_BACKLOG) { this.req.destroy(); this.destroy(new Error("client too slow")); }
    } catch (e) { cb(e); }
  }
  end(b) {
    if (!this.ctl && !this.replied) {
      this.replied = true;
      try { this.reply(b === undefined ? "" : b); } catch (e) { this.settle(null, e); }
      return this;
    }
    return super.end(b);
  }
  _final(cb) { const c = this.ctl; this.ctl = null; try { c?.close(); } catch {} cb(); } // cleared first: a later error() would drop queued data
  _destroy(e, cb) {
    try { this.ctl?.error(e || new Error("closed")); } catch {}
    this.ctl = null;
    cb(e);
  }
}

/* Start the server on a Durable Object's storage; returns a fetch handler. */
export function createApp({ storage, env = {}, startServer, jrGrade, assets, onFatal = () => {} }) {
  const appDir = "/app";
  const quota = (+env.STORAGE_MB || 1024) * 1024 * 1024;
  const fs = createFs(storage, { assets, appDir, quota });
  let handler = null;

  // server.js delays saving by 300 ms; here the save runs before the reply, so nothing acknowledged is lost
  const pending = new Map();
  let seq = 0;
  const later = (fn, ms) => {
    const id = ++seq;
    pending.set(id, { fn, t: setTimeout(() => { pending.delete(id); run(fn); }, ms) });
    return id;
  };
  const cancel = (id) => { const p = pending.get(id); if (p) { clearTimeout(p.t); pending.delete(id); } };
  const run = (fn) => { try { fn(); } catch (e) { onFatal(e); throw e; } };
  const saveNow = () => { for (const [id, p] of [...pending]) { cancel(id); run(p.fn); } };

  const http = {
    createServer(h) { handler = h; return { listen() {} }; },
  };
  const mods = { http, fs, path, crypto, "./jr_grade.js": jrGrade };
  const proc = {
    env: { DATA_DIR: "/data", LIB_MAX_MB: String(env.LIB_MAX_MB || 95) },
    on() {},
    exit(c) { throw new Error("server stopped: " + c); },
  };
  startServer((m) => mods[m], proc, appDir, later, cancel);

  return function fetch(request) {
    const url = new URL(request.url);
    const headers = Object.fromEntries(request.headers);
    // the address Cloudflare saw; a client cannot forge it to dodge the login limit
    headers["x-forwarded-for"] = headers["cf-connecting-ip"] || "";
    return new Promise((ok, no) => {
      const req = makeReq(request, url, headers);
      const res = new Res(req, saveNow, (r, e) => (e ? no(e) : ok(r)));
      handler(req, res);
    });
  };
}
