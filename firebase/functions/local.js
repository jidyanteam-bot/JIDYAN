/* Run the same server locally (or on any VPS) with files on disk instead of Firebase:
 *   PORT=8080 DATA_DIR=./data node local.js
 */
"use strict";
const http = require("http"), fs = require("fs"), path = require("path");
const { createHandler } = require("./core");

const PORT = +process.env.PORT || 8080;
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
fs.mkdirSync(path.join(DATA, "files"), { recursive: true });

function read(f) {
  try { return fs.readFileSync(f, "utf8"); }
  catch (e) { if (e.code === "ENOENT") return null; throw e; }
}
function write(f, text) {
  const tmp = f + ".tmp";
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, f);
}

const app = createHandler({
  loadDb: async () => { const t = read(path.join(DATA, "db.json")); return t ? JSON.parse(t) : null; },
  saveDb: async (t) => write(path.join(DATA, "db.json"), t),
  getFile: async (k) => read(path.join(DATA, "files", k)),
  putFile: async (k, t) => write(path.join(DATA, "files", k), t),
});

const stop = () => app.flush().finally(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

http.createServer((req, res) => app.handle(req, res))
  .listen(PORT, () => console.log("JIDYAN server on :" + PORT + " data=" + DATA));
