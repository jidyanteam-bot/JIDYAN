/* JIDYAN server on Cloudflare (free plan). One Durable Object runs server/server.js and keeps all data. */
import { createApp } from "./runtime.mjs";
import { startServer, jrGrade, assets } from "./generated.mjs";

export class JidyanServer {
  constructor(state, env) { this.state = state; this.env = env; this.app = null; }
  fetch(request) {
    this.app ||= createApp({
      storage: this.state.storage, env: this.env, startServer, jrGrade, assets,
      // a failed save: restart from the last saved state instead of continuing with unsaved data
      onFatal: (e) => { console.error("save failed", e); this.state.abort("save failed: " + e.message); },
    });
    return this.app(request);
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/api/") && pathname !== "/backup")
      return new Response("JIDYAN server", { status: 404, headers: { "Content-Type": "text/plain" } });
    try {
      return await env.JIDYAN.get(env.JIDYAN.idFromName("main")).fetch(request);
    } catch (e) {
      console.error(e);
      return Response.json({ error: "server unavailable" }, { status: 503, headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
    }
  },
};
