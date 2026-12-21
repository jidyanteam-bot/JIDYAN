/* JIDYAN server on Firebase (Cloud Functions 2nd gen).
 * Same API as server/server.js: the admin, staff and portal apps only need the new server address.
 * Data lives in the project's Cloud Storage bucket: jidyan/db.json and jidyan/files/*.json
 */
"use strict";
const { onRequest } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getStorage } = require("firebase-admin/storage");
const { createHandler } = require("./core");

initializeApp();
const bucket = () => getStorage().bucket();
const PREFIX = "jidyan/";

async function readText(name) {
  try {
    const [buf] = await bucket().file(PREFIX + name).download();
    return buf.toString("utf8");
  } catch (e) {
    if (e.code === 404) return null; // not created yet
    throw e; // any other error: refuse to start rather than start empty
  }
}
async function writeText(name, text) {
  await bucket().file(PREFIX + name).save(text, {
    resumable: false,
    contentType: "application/json",
    metadata: { cacheControl: "no-store" },
  });
}

const app = createHandler({
  loadDb: async () => {
    const t = await readText("db.json");
    return t ? JSON.parse(t) : null;
  },
  saveDb: (text) => writeText("db.json", text),
  getFile: (key) => readText("files/" + key),
  putFile: (key, text) => writeText("files/" + key, text),
});

exports.jidyan = onRequest(
  {
    region: "europe-west1",
    // one instance only: the data and the live connections (SSE) are held in memory
    maxInstances: 1,
    minInstances: 0,
    concurrency: 500,
    cpu: 1,
    memory: "512MiB",
    // live connections stay open up to 1 hour, then the apps reconnect automatically
    timeoutSeconds: 3600,
    invoker: "public",
  },
  (req, res) => app.handle(req, res)
);
