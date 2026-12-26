import { DurableObject } from "cloudflare:workers";
import { checkBackends, readStatus } from "./monitor.js";
import { renderPage } from "./page.js";

/** Keeps the backends, their history and which outages Discord knows about. A Worker has no memory between checks. */
export class HealthMonitor extends DurableObject {
  running = null;

  /** A slow check can still run when the next one is due. Two at once would post the same news twice. */
  async check() {
    this.running ??= checkBackends(this.ctx.storage, {
      webhookURL: this.env.DISCORD_ALERT_WEBHOOK_URL,
      // Found by name, so another Cloudflare account needs only its secret.
      dnsTokens: Object.entries(this.env).filter(([name]) => name.startsWith("CLOUDFLARE_DNS_TOKEN_")),
    }, Date.now()).finally(() => { this.running = null; });
    await this.running;
  }

  async status() {
    return readStatus(this.ctx.storage, Date.now());
  }
}

const monitor = (env) => env.HEALTH_MONITOR.get(env.HEALTH_MONITOR.idFromName("health"));

export default {
  // Cloudflare lists a check that throws as a failed cron event.
  async scheduled(_, env) {
    await monitor(env).check();
  },

  async fetch(_, env) {
    return new Response(renderPage(await monitor(env).status(), Date.now()), {
      headers: { "content-type": "text/html;charset=UTF-8", "cache-control": "no-store" },
    });
  },
};
