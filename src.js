import { DurableObject } from "cloudflare:workers";
import { checkBackends, readStatus } from "./monitor.js";

const environments = [
  ["Production", "https://aitranscribe.adamekka.com/api/"],
  ["Staging", "https://aitranscribe-staging.adamekka.com/api/"],
];
const checks = [["health", "Readiness"], ["live", "Liveness"]];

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
    // Discord can't say that its own alerts stopped, so the page does.
    const alerting = await monitor(env).status().then(({ isAlerting }) => isAlerting, () => false);
    const results = await Promise.all(environments.flatMap(([, base]) =>
      checks.map(async ([path]) => {
        try {
          // Following a redirect could end at a login or maintenance page that answers 200.
          return (await fetch(base + path, { signal: AbortSignal.timeout(5000), redirect: "manual" })).ok;
        } catch {
          return false;
        }
      })
    ));
    const up = results.every(Boolean);
    const summary = !up ? "Service disruption" : alerting ? "All systems operational" : "Outage alerts are down";
    const sections = environments.map(([environment], index) => `
      <section><h2>${environment}</h2>${checks.map(([, name], offset) => {
      const ok = results[index * 2 + offset];
      return `<div><span>${name}</span><span class="state ${ok ? "up" : "down"}"><i></i>${ok ? "Operational" : "Down"}</span></div>`;
    }).join("")}</section>`).join("") + `
      <section><h2>Monitoring</h2><div><span>Outage alerts</span><span class="state ${alerting ? "up" : "down"}"><i></i>${alerting ? "Operational" : "Down"}</span></div></section>`;

    return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="30"><title>AI Transcribe Status</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#0d0d0c;color:#ededeb;font:15px system-ui,sans-serif}main{width:min(480px,calc(100% - 32px));margin:12vh auto}header{margin-bottom:42px}h1{font-size:18px;margin:0 0 16px}.summary{font-size:30px;letter-spacing:-1px;margin:0}.summary i,.state i{display:inline-block;border-radius:50%;background:#46c77a}.summary i{width:12px;height:12px;margin-right:12px}.summary.down i,.state.down i{background:#ef6a61}section{border-top:1px solid #30302d;padding:22px 0 14px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;margin:0 0 12px;color:#999991}section div{display:flex;justify-content:space-between;padding:8px 0}.state{color:#46c77a}.state.down{color:#ef6a61}.state i{width:7px;height:7px;margin:6px 8px 0 0}footer{border-top:1px solid #30302d;padding-top:18px;color:#777771;font-size:12px}@media(max-width:500px){main{margin:7vh auto}.summary{font-size:26px}}
</style></head><body><main><header><h1>AI Transcribe</h1><p class="summary ${up && alerting ? "up" : "down"}"><i></i>${summary}</p></header>${sections}<footer>Updated ${new Date().toISOString().replace("T", " ").slice(0, 19)} UTC · Refreshes every 30 seconds</footer></main></body></html>`, {
      headers: { "content-type": "text/html;charset=UTF-8", "cache-control": "no-store" }
    });
  },
};
