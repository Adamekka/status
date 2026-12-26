/** How long a backend must stay down before Discord hears about it. Most deployments and restarts are over sooner. */
export const alertDelay = 5 * 60_000;
/** Checks run every minute. After a longer gap, two failures don't show that a backend was down in between. */
const longestCheckGap = 3 * 60_000;
const timeout = 10_000;
/** Discord refuses longer messages. */
const messageLimit = 2000;
/** Discord can block clients that don't identify themselves in this format. It doesn't check the address. */
const userAgent = "DiscordBot (https://discord.com, 1.0)";
/** Discord's codes for a deleted webhook and for a wrong token. */
const refusalCodes = [10015, 50027];
/** Discord blocks clients that keep using a deleted webhook. */
const refusalPause = 60 * 60_000;
/** Another address could answer 200 without anyone ever seeing the alert. */
const webhookPattern = /^https:\/\/discord\.com\/api\/webhooks\/\d+\/[\w-]+$/;

export const backends = [
  ["AITranscribe production", "https://aitranscribe.adamekka.com/api/health"],
  ["AITranscribe staging", "https://aitranscribe-staging.adamekka.com/api/health"],
  ["AppPlatform production", "https://appplatform.adamekka.com/api/health"],
  ["AppPlatform staging", "https://appplatform-staging.adamekka.com/api/health"],
  ["AquariumManager production", "https://aquariummanager.riviacorp.com/api/health"],
  ["AquariumManager staging", "https://aquariummanager-staging.riviacorp.com/api/health"],
  ["Roomday production", "https://roomday.riviacorp.com/api/health"],
  ["Roomday staging", "https://roomday-staging.riviacorp.com/api/health"],
];

/** Returns why the backend is down, or null when it is healthy. */
async function failure(url) {
  try {
    // Following a redirect could end at a login or maintenance page that answers 200.
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout), redirect: "manual" });
    return response.ok ? null : `HTTP ${response.status}`;
  } catch {
    return "no answer";
  }
}

/** Posts the lines as one message. Without any, only asks Discord whether the webhook still exists. */
async function post(webhookURL, lines) {
  if (!webhookPattern.test(webhookURL)) {
    // The value can be a secret from another place, so the error doesn't repeat it.
    throw new Error("Outage alerts can't reach Discord. DISCORD_ALERT_WEBHOOK_URL isn't a Discord webhook URL.");
  }
  const url = new URL(webhookURL);
  // Following a redirect turns the POST into a GET, which succeeds without posting anything.
  const options = { signal: AbortSignal.timeout(timeout), redirect: "manual", headers: { "user-agent": userAgent } };
  if (lines.length > 0) {
    // Without it, Discord can accept a message it then doesn't save.
    url.searchParams.set("wait", "true");
    options.method = "POST";
    options.headers["content-type"] = "application/json";
    options.body = JSON.stringify({ content: lines.join("\n"), allowed_mentions: { parse: [] } });
  }
  let status, code;
  try {
    const response = await fetch(url, options);
    if (response.ok) return;
    status = `HTTP ${response.status}`;
    code = (await response.json().catch(() => null))?.code;
  } catch {
    // The error can contain the webhook URL, which is a secret.
    status = "no answer";
  }
  const error = new Error(`Outage alerts can't reach Discord (${status}). Check DISCORD_ALERT_WEBHOOK_URL.`);
  error.isRefusal = refusalCodes.includes(code);
  throw error;
}

/** Identifies the webhook without storing its secret. */
async function fingerprint(webhookURL) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(webhookURL));
  return new Uint8Array(digest).toHex();
}

/** What Discord still has to hear about an outage, or null. */
function notice({ name, url, reason, since, lastFailureAt, endedAt, isAnnounced }, now) {
  const minutes = (end) => Math.round((end - since) / 60_000);
  if (endedAt) {
    return isAnnounced
      ? `**${name}** is back after ${minutes(endedAt)} minutes.`
      : `**${name}** was down for ${minutes(endedAt)} minutes (${reason}) and is back.`;
  }
  if (isAnnounced || lastFailureAt - since < alertDelay) return null;
  return `**${name}** has been down for ${minutes(now)} minutes (${reason}): <${url}>. Check the service and its Postgres in Railway.`;
}

/**
 * Checks every backend and posts to Discord once when one stays down and once when it is back. A message Discord didn't
 * take is sent again by the next check.
 *
 * @param storage A Durable Object's storage. Cloudflare holds a request back until earlier writes are saved, so a
 *   message is never sent from a state that would be lost.
 */
export async function checkBackends(storage, webhookURL, now) {
  const failures = await Promise.all(backends.map(([, url]) => failure(url)));
  const outages = (await storage.get("outages")) ?? [];

  backends.forEach(([name, url], index) => {
    const reason = failures[index];
    const outage = outages.find((outage) => outage.name === name && !outage.endedAt);
    if (!reason) {
      if (outage) outage.endedAt = now;
    } else if (!outage) {
      outages.push({ name, url, reason, since: now, lastFailureAt: now, endedAt: null, isAnnounced: false });
    } else {
      // Nobody knows what happened while checks were missing, so an outage that was still short starts over.
      const isShort = outage.lastFailureAt - outage.since < alertDelay;
      if (isShort && now - outage.lastFailureAt > longestCheckGap) outage.since = now;
      Object.assign(outage, { reason, lastFailureAt: now });
    }
  });
  // A short outage that ended needs no message.
  let current = outages.filter(({ since, lastFailureAt, endedAt, isAnnounced }) =>
    !endedAt || isAnnounced || lastFailureAt - since >= alertDelay);
  await storage.put({ outages: current });

  // What happened with another webhook says nothing about this one.
  const id = await fingerprint(webhookURL);
  const saved = await storage.get("webhook");
  const webhook = saved?.id === id ? saved : { id, isProven: false, refusedAt: null, reachedAt: null };
  if (webhook.refusedAt !== null && now - webhook.refusedAt < refusalPause) {
    throw new Error("Discord refused DISCORD_ALERT_WEBHOOK_URL, so it is asked only once an hour. Set the URL of a new webhook.");
  }

  const lines = [];
  // The first message through a webhook proves that alerts arrive, before anyone depends on them.
  if (!webhook.isProven) {
    lines.push(`Outage alerts are on for ${backends.length} backends. This message only shows that they arrive.`);
  }
  const reported = new Set();
  for (const outage of current) {
    const line = notice(outage, now);
    // The next check sends what doesn't fit.
    if (line && [...lines, line].join("\n").length <= messageLimit) {
      lines.push(line);
      reported.add(outage);
    }
  }

  try {
    await post(webhookURL, lines);
  } catch (error) {
    // A timeout or an outage of Discord doesn't take its refusal back.
    const isRefused = error.isRefusal || webhook.refusedAt !== null;
    await storage.put({ webhook: { ...webhook, refusedAt: isRefused ? now : null, reachedAt: null } });
    throw error;
  }
  current = current.filter((outage) => !(reported.has(outage) && outage.endedAt));
  for (const outage of reported) outage.isAnnounced = true;
  await storage.put({ outages: current, webhook: { id, isProven: true, refusedAt: null, reachedAt: now } });
}

/** Whether the last finished check ran recently and reached Discord. */
export async function isAlerting(storage, now) {
  const reachedAt = (await storage.get("webhook"))?.reachedAt ?? null;
  return reachedAt !== null && now - reachedAt < alertDelay;
}
