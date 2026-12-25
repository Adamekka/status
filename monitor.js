/** How long a backend must stay down before Discord hears about it. Most deployments and restarts are over sooner. */
export const alertDelay = 5 * 60_000;
const timeout = 10_000;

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
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    return response.ok ? null : `HTTP ${response.status}`;
  } catch {
    return "no answer";
  }
}

async function post(webhookURL, content) {
  const url = new URL(webhookURL);
  // Without it, Discord can accept a message it then doesn't save.
  url.searchParams.set("wait", "true");
  let status;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(timeout),
    });
    if (response.ok) return;
    status = `HTTP ${response.status}`;
  } catch {
    // The error can contain the webhook URL, which is a secret.
    status = "no answer";
  }
  throw new Error(`Discord did not take the alert (${status}). Check DISCORD_ALERT_WEBHOOK_URL.`);
}

/**
 * Checks every backend and posts to Discord once when one stays down and once when it is back. A message Discord didn't
 * take is sent again by the next check.
 *
 * @param storage A Durable Object's storage.
 */
export async function checkBackends(storage, webhookURL, now) {
  const failures = await Promise.all(backends.map(([, url]) => failure(url)));
  const outages = (await storage.get("outages")) ?? {};
  const lines = [];
  const minutes = (since) => Math.round((now - since) / 60_000);

  // The first message proves that alerts arrive, before anyone depends on them.
  const isIntroduced = (await storage.get("isIntroduced")) ?? false;
  if (!isIntroduced) {
    lines.push(`Outage alerts are on for ${backends.length} backends. This message only shows that they arrive.`);
  }

  const next = {};
  backends.forEach(([name, url], index) => {
    const reason = failures[index];
    const outage = outages[name];
    if (reason) {
      const since = outage?.since ?? now;
      const isDue = now - since >= alertDelay;
      if (isDue && !outage?.isAnnounced) {
        lines.push(`**${name}** has been down for ${minutes(since)} minutes (${reason}): <${url}>. Check the service and its Postgres in Railway.`);
      }
      next[name] = { since, isAnnounced: isDue };
    } else if (outage?.isAnnounced) {
      lines.push(`**${name}** is back after ${minutes(outage.since)} minutes.`);
    }
  });

  if (lines.length > 0) {
    try {
      await post(webhookURL, lines.join("\n"));
    } catch (error) {
      // Keep what operators know, but remember since when each new outage lasts.
      const unannounced = Object.entries(next).map(([name, { since }]) =>
        [name, { since, isAnnounced: outages[name]?.isAnnounced ?? false }]);
      const unreported = Object.entries(outages).filter(([name, { isAnnounced }]) => isAnnounced && !next[name]);
      await storage.put({ outages: Object.fromEntries([...unannounced, ...unreported]), checkedAt: now, isDelivering: false });
      throw error;
    }
  }
  await storage.put({ outages: next, checkedAt: now, isDelivering: true, isIntroduced: true });
}

/** Whether the last check ran recently and Discord took its messages. */
export async function isAlerting(storage, now) {
  const [checkedAt, isDelivering] = await Promise.all([storage.get("checkedAt"), storage.get("isDelivering")]);
  return isDelivering === true && now - checkedAt < alertDelay;
}
