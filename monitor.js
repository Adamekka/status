import { findBackends } from "./list.js";

const minute = 60_000;
const day = 24 * 60 * minute;
/** How long a backend must stay down before Discord hears about it. Most deployments and restarts are over sooner. */
export const alertDelay = 5 * minute;
/** For problems that stop no check: a new backend that is still being set up, and a list that can't be read. */
const patientDelay = 60 * minute;
/** How long backends stay on the list after no token can read their domain any more. */
const unreadableDomainDelay = 7 * day;
/** Checks run every minute. After a longer gap, two failures don't show that a backend was down in between. */
export const longestCheckGap = 3 * minute;
const historyDays = 30;
const timeout = 10_000;
/** Cloudflare sends six requests at a time. Any more would use up their time limit before they are sent. */
const batchSize = 6;
/** Discord refuses longer messages. */
const messageLimit = 2000;
/** Discord can block clients that don't identify themselves in this format. It doesn't check the address. */
const userAgent = "DiscordBot (https://discord.com, 1.0)";
/** Discord's codes for a deleted webhook and for a wrong token. */
const refusalCodes = [10015, 50027];
/** Discord blocks clients that keep using a deleted webhook. */
const refusalPause = 60 * minute;
/** Another address could answer 200 without anyone ever seeing the alert. */
const webhookPattern = /^https:\/\/discord\.com\/api\/webhooks\/\d+\/[\w-]+$/;
/** Names appear on the page and in Discord, so they can't contain markup or an address. */
const namePattern = /^[\p{L}\p{N} +-]{1,40}$/u;
/** Staging servers are at `<app>-staging.<domain>`. */
const stagingSuffix = /^([^.]+)-staging(?=\.)/;

/** For example "12 min" or "1 h 42 min". */
export function duration(milliseconds) {
  const minutes = Math.round(milliseconds / minute);
  if (minutes < 1) return "less than 1 min";
  const parts = [[Math.floor(minutes / 1440), "d"], [Math.floor(minutes / 60) % 24, "h"], [minutes % 60, "min"]];
  return parts.filter(([count]) => count > 0).slice(0, 2).map(([count, unit]) => `${count} ${unit}`).join(" ");
}

const dateOf = (time) => new Date(time).toISOString().slice(0, 10);
const appOf = (host) => host.replace(stagingSuffix, "$1");
const environmentOf = (host) => stagingSuffix.test(host) ? "staging" : "production";

/** The name one of the app's servers gave itself, or the start of its address until one does. */
function nameOf(host, backends) {
  const shortNameOf = (app) => backends.find((backend) => backend.name && appOf(backend.host) === app)?.name
    ?? app[0].toUpperCase() + app.slice(1, app.indexOf("."));
  const app = appOf(host);
  const name = shortNameOf(app);
  // The same service can have an address on several domains.
  const isShared = backends.some((other) => appOf(other.host) !== app && shortNameOf(appOf(other.host)) === name);
  return isShared ? `${name} (${app.slice(app.indexOf(".") + 1)})` : name;
}

/** Asks a backend for its health. `failure` says why it is down, and is null when it is healthy. */
async function ask({ host }) {
  try {
    // Following a redirect could end at a login or maintenance page that answers 200.
    const response = await fetch(`https://${host}/api/health`, { signal: AbortSignal.timeout(timeout), redirect: "manual" });
    // An empty answer is healthy too, it just has no name.
    const answer = await response.json().catch(() => null);
    const isNamed = typeof answer?.name === "string" && namePattern.test(answer.name);
    if (response.ok) return { failure: null, name: isNamed ? answer.name : null };
    const isMissing = response.status === 404 && response.headers.get("x-railway-fallback") === "true";
    return { failure: isMissing ? "Railway has no server at this address" : `HTTP ${response.status}` };
  } catch {
    return { failure: "no answer" };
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

/** Whether a problem has lasted long enough for Discord. */
const isDue = ({ since, lastFailureAt, delay }) => lastFailureAt - since >= delay;

/** What Discord still has to hear about a problem, or null. `isFailingAgain` is for one that ended before Discord took it. */
function notice(outage, isFailingAgain, watchedCount, now) {
  const { kind, title, host, reason, since, endedAt, isAnnounced } = outage;
  if (endedAt) {
    const length = duration(endedAt - since);
    // The reason can change during an outage, and only the last one is saved.
    const cause = `last error: ${reason}`;
    // It doesn't say that the list works now, because it can have failed again before Discord took this.
    if (kind === "list") return `The backend list had a problem for ${length} (${cause}). Backends watched: ${watchedCount}.`;
    if (isFailingAgain) return `**${title}** was down for ${length} (${cause}).`;
    return isAnnounced ? `**${title}** is back after ${length}.` : `**${title}** was down for ${length} (${cause}) and is back.`;
  }
  if (isAnnounced || !isDue(outage)) return null;
  if (kind === "list") {
    return `The backend list has a problem (${reason}), so backends can be missing. Backends watched: ${watchedCount}. Check the Cloudflare tokens.`;
  }
  const url = `<https://${host}/api/health>`;
  return kind === "new"
    ? `**${title}** is new, but hasn't worked for ${duration(now - since)} (${reason}): ${url}. Finish its setup, or delete its DNS record in Cloudflare.`
    : `**${title}** has been down for ${duration(now - since)} (${reason}): ${url}. Check the service and its Postgres in Railway. If you removed it, delete its DNS record in Cloudflare.`;
}

/** Takes the backends from Cloudflare into the saved list, and returns those that stay on it. */
function updateList(backends, { zones, hosts }, isFirst, news, now) {
  for (const { host, zone } of hosts) {
    const known = backends.find((backend) => backend.host === host);
    if (known) known.zone = zone;
    // The backends found first have been running for a while, so they get no time to be set up.
    else backends.push({ host, zone, name: null, isNew: !isFirst, missing: null, days: {} });
  }
  const listed = new Set(hosts.map(({ host }) => host));
  return backends.filter((backend) => {
    const { host, zone } = backend;
    if (listed.has(host)) {
      backend.missing = null;
      return true;
    }
    // A deleted record stays deleted when its whole domain leaves Cloudflare right after it.
    const isDeleted = zones.includes(zone) || Boolean(backend.missing?.isDeleted);
    if (backend.missing?.isDeleted !== isDeleted) backend.missing = { since: now, isDeleted };
    // Somebody can be editing the record, so one look isn't enough.
    if (now - backend.missing.since < (isDeleted ? alertDelay : unreadableDomainDelay)) return true;
    news.push(`**${nameOf(host, backends)} ${environmentOf(host)}** isn't watched any more, because ${isDeleted
      ? "no DNS record in Cloudflare points it to Railway. If you didn't want that, add the record again."
      : `no Cloudflare token could read ${zone} for a week.`}`);
    return false;
  });
}

/**
 * Whether the backend's record is gone, but it is too early to remove it. Then its outage is most likely the removal.
 * If the list can't be read meanwhile, nobody can confirm that, so it holds only for a while.
 */
const isLeaving = ({ missing }, now) => Boolean(missing?.isDeleted) && now - missing.since < 2 * alertDelay;

/**
 * Finds and checks every backend. Posts to Discord once when one stays down and once when it is back, and when the list
 * changes. A message Discord didn't take is sent again by the next check.
 *
 * @param storage A Durable Object's storage. Cloudflare holds a request back until earlier writes are saved, so a
 *   message is never sent from a state that would be lost.
 */
export async function checkBackends(storage, { webhookURL, dnsTokens }, now) {
  const saved = await storage.get("backends");
  const outages = (await storage.get("outages")) ?? [];
  const news = (await storage.get("news")) ?? [];
  let backends = saved ?? [];

  /** Records whether something works. Returns its outage, or undefined when there is none. */
  const track = (subject, failure) => {
    const outage = outages.find(({ kind, host, endedAt }) => kind === subject.kind && host === subject.host && !endedAt);
    if (!failure) {
      if (outage) outage.endedAt = now;
      return outage;
    }
    if (!outage) {
      outages.push({ ...subject, reason: failure, since: now, lastFailureAt: now, endedAt: null, isAnnounced: false });
      return outages.at(-1);
    }
    // Nobody knows what happened while checks were missing, so an outage that was still short starts over.
    const isInterrupted = outage.kind === "backend" && now - outage.lastFailureAt > longestCheckGap;
    if (isInterrupted && !isDue(outage)) outage.since = now;
    return Object.assign(outage, { title: subject.title, reason: failure, lastFailureAt: now });
  };

  // Without an answer, checks go on with the saved list. An outage is when they matter most.
  const found = await findBackends(dnsTokens).catch((error) => ({ failure: error.message }));
  let listFailure = found.failure ?? null;
  if (!found.failure) {
    backends = updateList(backends, found, !saved, news, now);
    const unreadable = new Set(backends.map(({ zone }) => zone).filter((zone) => !found.zones.includes(zone)));
    // Discord would refuse a message that names every domain of a long list.
    const named = [...unreadable].slice(0, 3).join(", ");
    if (unreadable.size > 0) listFailure = `no access to ${named}${unreadable.size > 3 ? ` and ${unreadable.size - 3} more` : ""}`;
  }
  // Without any list nothing is watched, so that can't wait.
  track({ kind: "list", host: null, title: "Backend list", delay: saved ? patientDelay : 0 }, listFailure);

  const answers = [];
  for (let start = 0; start < backends.length; start += batchSize) {
    answers.push(...await Promise.all(backends.slice(start, start + batchSize).map(ask)));
  }
  backends.forEach((backend, index) => { backend.name = answers[index].name ?? backend.name; });

  const today = dateOf(now);
  backends.forEach((backend, index) => {
    const { host } = backend;
    const { failure } = answers[index];
    const title = `${nameOf(host, backends)} ${environmentOf(host)}`;
    const kind = backend.isNew ? "new" : "backend";
    const wasDue = outages.some((outage) => outage.host === host && !outage.endedAt && isDue(outage));
    const outage = track({ kind, host, title, delay: backend.isNew ? patientDelay : alertDelay }, failure);
    if (backend.isNew) {
      if (failure) return;
      backend.isNew = false;
      news.push(`Now watching **${title}**.`);
    }
    const counts = backend.days[today] ??= { checks: 0, downMinutes: 0 };
    counts.checks += 1;
    // Like in Discord, a short outage doesn't count. Once it is long enough, its first minutes count too.
    if (kind === "backend" && outage && isDue(outage)) {
      counts.downMinutes += wasDue ? 1 : Math.round((outage.lastFailureAt - outage.since) / minute);
    }
    for (const date of Object.keys(backend.days).sort().slice(0, -historyDays)) delete backend.days[date];
  });

  const backendOf = ({ host }) => backends.find((backend) => backend.host === host);
  let current = outages.filter((outage) => {
    // The message that a backend was removed replaces everything about its outages.
    if (outage.kind !== "list" && !backendOf(outage)) return false;
    // A short outage that ended needs no message, and a new backend that works already has one.
    return !outage.endedAt || (outage.kind !== "new" && (outage.isAnnounced || isDue(outage)));
  });
  // Until the list was read once, there is nothing to save. The first one is treated differently.
  if (saved || !found.failure) await storage.put({ backends, outages: current, news, checkedAt: now });
  else await storage.put({ outages: current, news, checkedAt: now });

  // What happened with another webhook says nothing about this one.
  const id = await fingerprint(webhookURL);
  const savedWebhook = await storage.get("webhook");
  const webhook = savedWebhook?.id === id ? savedWebhook : { id, isProven: false, refusedAt: null, reachedAt: null };
  if (webhook.refusedAt !== null && now - webhook.refusedAt < refusalPause) {
    throw new Error("Discord refused DISCORD_ALERT_WEBHOOK_URL, so it is asked only once an hour. Set the URL of a new webhook.");
  }

  const lines = [];
  // The next check sends what doesn't fit.
  const add = (line) => [...lines, line].join("\n").length <= messageLimit && lines.push(line) > 0;
  // The first message through a webhook proves that alerts arrive, before anyone depends on them.
  if (!webhook.isProven) add(`Outage alerts are on. Backends watched: ${backends.length}. This message only shows that alerts arrive.`);
  // News stays in order, because a backend can leave the list and come back.
  let sentCount = 0;
  while (sentCount < news.length && add(news[sentCount])) sentCount += 1;
  const reported = new Set();
  for (const outage of current) {
    if (outage.kind !== "list" && isLeaving(backendOf(outage), now)) continue;
    const isFailingAgain = current.some(({ host, endedAt }) => host === outage.host && !endedAt);
    const line = notice(outage, isFailingAgain, backends.length, now);
    if (line && add(line)) reported.add(outage);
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
  await storage.put({
    outages: current, news: news.slice(sentCount), webhook: { id, isProven: true, refusedAt: null, reachedAt: now },
  });
}

/** What the page shows. It comes from the last check, so visitors cause no requests to the backends. */
export async function readStatus(storage, now) {
  const backends = (await storage.get("backends")) ?? [];
  const outages = ((await storage.get("outages")) ?? []).filter(({ endedAt }) => !endedAt);
  const reachedAt = (await storage.get("webhook"))?.reachedAt ?? null;
  const listOutage = outages.find(({ kind }) => kind === "list");
  const dates = Array.from({ length: historyDays }, (_, index) => dateOf(now - (historyDays - 1 - index) * day));
  return {
    checkedAt: (await storage.get("checkedAt")) ?? null,
    // Whether the last finished check ran recently and reached Discord.
    isAlerting: reachedAt !== null && now - reachedAt < alertDelay,
    list: { isBroken: Boolean(listOutage), isDue: Boolean(listOutage && isDue(listOutage)) },
    backends: backends.map((backend) => {
      const { host, isNew, days } = backend;
      const outage = outages.find((outage) => outage.host === host);
      return {
        app: appOf(host),
        name: nameOf(host, backends),
        environment: environmentOf(host),
        state: !outage ? "up" : isLeaving(backend, now) ? "leaving" : isNew && !isDue(outage) ? "new" : "down",
        since: outage?.since ?? null,
        // A day that was checked less than half the time says too little. Today isn't over yet.
        days: dates.map((date) => ({
          downMinutes: days[date]?.downMinutes ?? 0,
          isChecked: (days[date]?.checks ?? 0) >= (date === dateOf(now) ? 1 : day / minute / 2),
        })),
      };
    }),
  };
}
