import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { alertDelay, checkBackends, readStatus } from "./monitor.js";

const webhookURL = "https://discord.com/api/webhooks/1/secret-token";
const minute = 60_000;
const day = 24 * 60;
const host = "example.test";
const name = "Example production";
const health = (host) => `https://${host}/api/health`;
const url = health("example.example.test");
const realFetch = globalThis.fetch;
let storage, answers, zones, listStatus, discordStatus, messages, dnsTokens, otherZones, otherStatus;

beforeEach(() => {
  const values = new Map();
  storage = {
    get: async (key) => structuredClone(values.get(key)),
    put: async (entries) => Object.entries(entries).forEach(([key, value]) => values.set(key, structuredClone(value))),
  };
  answers = {};
  zones = { [host]: ["example", "example-staging", "other", "other-staging", "third"].map((label) => `${label}.${host}`) };
  listStatus = 200;
  dnsTokens = [["CLOUDFLARE_DNS_TOKEN_FIRST", "first-token"]];
  otherZones = {};
  otherStatus = 200;
  discordStatus = 200;
  messages = [];
  globalThis.fetch = async (target, options) => {
    if (String(target).startsWith("https://api.cloudflare.com/")) return answerList(new URL(target), options);
    if (options.method !== "POST") {
      const status = String(target).startsWith(webhookURL) ? discordStatus : answers[target] ?? 200;
      if (status === "timeout") throw new DOMException("timed out", "TimeoutError");
      return status instanceof Response ? status.clone() : new Response(null, { status });
    }
    assert.equal(String(target), `${webhookURL}?wait=true`);
    const body = JSON.parse(options.body);
    assert.deepEqual(body.allowed_mentions, { parse: [] });
    assert.ok(body.content.length <= 2000);
    messages.push(body.content);
    return new Response(null, { status: discordStatus });
  };
});

/** Answers like Cloudflare's API, with one record per page to test that every page is read. */
function answerList({ pathname, searchParams }, options) {
  const isFirst = options.headers.authorization === "Bearer first-token";
  assert.ok(isFirst || options.headers.authorization === "Bearer other-token");
  const [ownZones, status] = isFirst ? [zones, listStatus] : [otherZones, otherStatus];
  if (status === "timeout") throw new DOMException("timed out", "TimeoutError");
  if (status !== 200) return Response.json({ success: false }, { status });
  const zone = /zones\/(.+)\/dns_records$/.exec(pathname)?.[1];
  const all = zone
    ? [
      ...ownZones[zone].map((name) => ({ type: "CNAME", name, content: "abc123.up.railway.app" })),
      { type: "CNAME", name: `www.${zone}`, content: "pages.example.net" },
    ]
    : Object.keys(ownZones).map((name) => ({ id: name, name }));
  const page = Number(searchParams.get("page"));
  return Response.json({ success: true, result: all.slice(page - 1, page), result_info: { page, total_pages: all.length, total_count: all.length } });
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

const check = (minutes, webhook = webhookURL) =>
  checkBackends(storage, { webhookURL: webhook, dnsTokens }, minutes * minute);
const status = (minutes) => readStatus(storage, minutes * minute);
const isAlerting = async (minutes) => (await status(minutes)).isAlerting;
const watched = async (minutes = 0) => (await status(minutes)).backends.map(({ name, environment }) => `${name} ${environment}`);

/** Fails the backend's checks in every minute from `first` to `last`. */
async function fail(first, last) {
  answers[url] = 500;
  for (let minutes = first; minutes <= last; minutes += 1) await check(minutes);
  answers = {};
}

/** Runs the first check, which announces the alerts. */
async function start() {
  await check(0);
  messages.length = 0;
}

test("the first check proves once that alerts arrive", async () => {
  await check(0);
  await check(1);
  assert.deepEqual(messages, [
    "Outage alerts are on. Backends watched: 5. This message only shows that alerts arrive.",
  ]);
});

test("a lasting outage is announced once and its end once", async () => {
  await start();
  answers[url] = 503;
  for (let minutes = 1; minutes <= 5; minutes += 1) await check(minutes);
  assert.deepEqual(messages, []);
  for (let minutes = 6; minutes <= 20; minutes += 1) await check(minutes);
  assert.deepEqual(messages, [
    `**${name}** has been down for 5 min (HTTP 503): <${url}>. Check the service and its Postgres in Railway. If you removed it, delete its DNS record in Cloudflare.`,
  ]);
  answers = {};
  await check(21);
  await check(22);
  assert.deepEqual(messages.slice(1), [`**${name}** is back after 20 min.`]);
});

test("a short outage is never announced and doesn't count towards the next one", async () => {
  await start();
  for (const minutes of [1, 4, 6, 9]) {
    answers[url] = "timeout";
    await check(minutes);
    answers = {};
    await check(minutes + 1);
  }
  assert.deepEqual(messages, []);
});

test("every backend going down is one message", async () => {
  await start();
  answers = Object.fromEntries(zones[host].map((host) => [health(host), "timeout"]));
  for (let minutes = 1; minutes <= 6; minutes += 1) await check(minutes);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].match(/no answer/g).length, zones[host].length);
});

test("an alert Discord didn't take is sent again", async () => {
  await start();
  await fail(1, 5);
  answers[url] = 500;
  discordStatus = 404;
  await assert.rejects(check(6), (error) => /HTTP 404/.test(error.message) && !error.message.includes("secret-token"));
  assert.equal(await isAlerting(6), false);
  discordStatus = 200;
  await check(7);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /has been down for 6 min/);
  assert.equal(await isAlerting(8), true);

  answers = {};
  discordStatus = 500;
  await assert.rejects(check(8));
  // A new, short outage changes nothing about the one that ended.
  answers[url] = 500;
  await assert.rejects(check(9));
  answers = {};
  discordStatus = 200;
  await check(10);
  await check(11);
  assert.deepEqual(messages.slice(4), [`**${name}** is back after 7 min.`]);
});

test("an outage that ends before Discord took its alert is still reported", async () => {
  await start();
  await fail(1, 5);
  answers[url] = 500;
  discordStatus = 500;
  await assert.rejects(check(6));
  answers = {};
  await assert.rejects(check(7));
  assert.equal(await isAlerting(7), false);
  discordStatus = 200;
  await check(8);
  await check(9);
  assert.deepEqual(messages.slice(2), [`**${name}** was down for 6 min (last error: HTTP 500) and is back.`]);
  assert.equal(await isAlerting(9), true);
});

test("failures with missing checks in between aren't one outage", async () => {
  await start();
  await fail(1, 2);
  await fail(10, 14);
  assert.deepEqual(messages, []);
  await fail(15, 15);
  assert.match(messages[0], /has been down for 5 min/);
});

test("an outage that was due before checks went missing keeps its start", async () => {
  await start();
  discordStatus = 500;
  answers[url] = 500;
  for (let minutes = 1; minutes <= 6; minutes += 1) await check(minutes).catch(() => {});
  discordStatus = 200;
  await check(10);
  assert.match(messages.at(-1), /has been down for 9 min/);
});

test("a webhook deleted while nothing is down counts as broken", async () => {
  await start();
  discordStatus = 404;
  await assert.rejects(check(1), /HTTP 404/);
  assert.equal(await isAlerting(1), false);
  discordStatus = 200;
  await check(2);
  assert.equal(await isAlerting(2), true);
  assert.deepEqual(messages, []);
});

test("a webhook Discord refused is asked once an hour until it changes", async () => {
  await start();
  const askedAt = [];
  let minutes = 1;
  const answer = globalThis.fetch;
  globalThis.fetch = async (target, options) => {
    if (!String(target).startsWith("https://discord.com/")) return answer(target, options);
    assert.match(options.headers["user-agent"], /^DiscordBot \(https:/);
    askedAt.push(minutes);
    if (String(target).startsWith(webhookURL)) {
      // Discord's own outage in between doesn't make the webhook valid again.
      return minutes === 61 ? new Response(null, { status: 503 }) : Response.json({ code: 10015 }, { status: 404 });
    }
    messages.push(JSON.parse(options.body).content);
    return new Response(null, { status: 200 });
  };
  answers[url] = 500;
  for (; minutes <= 121; minutes += 1) {
    await assert.rejects(check(minutes), /DISCORD_ALERT_WEBHOOK_URL/);
    assert.equal(await isAlerting(minutes), false);
  }
  assert.deepEqual(askedAt, [1, 61, 121]);
  await check(122, "https://discord.com/api/webhooks/2/other-token");
  assert.match(messages.at(-1), /^Outage alerts are on[^]*has been down for 2 h 1 min/);
  assert.equal(await isAlerting(122), true);
});

test("nothing is sent when the state can't be saved", async () => {
  await start();
  await fail(1, 5);
  answers[url] = 500;
  storage.put = async () => { throw new Error("storage failed"); };
  await assert.rejects(check(6));
  assert.deepEqual(messages, []);
});

test("more news than one message holds is split", async () => {
  await start();
  discordStatus = 500;
  // Ends one outage after another while Discord takes nothing.
  for (let outage = 0; outage < 40; outage += 1) {
    answers[url] = 500;
    for (let offset = 0; offset < 6; offset += 1) await check(outage * 7 + offset + 1).catch(() => {});
    answers = {};
    await check(outage * 7 + 7).catch(() => {});
  }
  messages.length = 0;
  discordStatus = 200;
  await check(300);
  await check(301);
  await check(302);
  assert.equal(messages.length, 2);
  assert.equal(messages.join("\n").match(/was down/g).length, 40);
});

test("a changed webhook proves again that alerts arrive", async () => {
  await start();
  const changedURL = "https://discord.com/api/webhooks/2/other-token";
  const realPost = globalThis.fetch;
  globalThis.fetch = (target, options) =>
    realPost(String(target).startsWith(changedURL) ? `${webhookURL}?wait=true` : target, options);
  discordStatus = 404;
  await assert.rejects(check(1, changedURL));
  assert.equal(await isAlerting(1), false);
  discordStatus = 200;
  // Going back to the first webhook needs a new proof too.
  await check(2);
  await check(3, changedURL);
  await check(4, changedURL);
  assert.equal(messages.length, 3);
  for (const message of messages) assert.match(message, /^Outage alerts are on/);
  assert.equal(await isAlerting(4), true);
});

test("alerts count as broken once checks stop", async () => {
  assert.equal(await isAlerting(0), false);
  await start();
  assert.equal(await isAlerting(alertDelay / minute - 0.01), true);
  assert.equal(await isAlerting(alertDelay / minute), false);
});

test("alerts stay broken until Discord answers again", async () => {
  await start();
  const answer = globalThis.fetch;
  let isAlertingMeanwhile;
  globalThis.fetch = async (target, options) => {
    if (String(target).startsWith(webhookURL)) isAlertingMeanwhile = await isAlerting(10);
    return answer(target, options);
  };
  await check(10);
  assert.equal(isAlertingMeanwhile, false);
  assert.equal(await isAlerting(10), true);
});

test("only a Discord webhook counts, and its value stays out of the error", async () => {
  for (const wrongURL of [
    "secret-token",
    "https://example.com/api/webhooks/1/secret-token",
    "http://discord.com/api/webhooks/1/secret-token",
    "https://discord.com/channels/1/secret-token",
    `${webhookURL}?thread_id=2`,
  ]) {
    let isAsked = false;
    globalThis.fetch = async (target) => {
      isAsked ||= String(target).includes("secret-token");
      return new Response(null, { status: 200 });
    };
    await assert.rejects(check(0, wrongURL), (error) =>
      /isn't a Discord webhook URL/.test(error.message) && !error.message.includes("secret-token"));
    assert.equal(isAsked, false);
    assert.equal(await isAlerting(0), false);
  }
});

test("a backend that redirects is down", async () => {
  await start();
  const redirects = [];
  const answer = globalThis.fetch;
  globalThis.fetch = async (target, options) => {
    if (target === url) redirects.push(options.redirect);
    return answer(target, options);
  };
  answers[url] = 302;
  for (let minutes = 1; minutes <= 6; minutes += 1) await check(minutes);
  assert.match(messages[0], /has been down for 5 min \(HTTP 302\)/);
  assert.deepEqual(new Set(redirects), new Set(["manual"]));
});

test("a redirect isn't a delivery", async () => {
  const redirects = [];
  const answer = globalThis.fetch;
  globalThis.fetch = async (target, options) => {
    if (String(target).startsWith(webhookURL)) redirects.push(options.redirect);
    return answer(target, options);
  };
  discordStatus = 302;
  await assert.rejects(check(0), /HTTP 302/);
  assert.deepEqual(redirects, ["manual"]);
});

/** Runs a check in every minute from `first` to `last`. */
async function run(first, last) {
  for (let minutes = first; minutes <= last; minutes += 1) await check(minutes);
}

test("a new backend is watched once it works", async () => {
  await start();
  zones[host].push(`fresh.${host}`);
  answers[health(`fresh.${host}`)] = 502;
  await run(1, 30);
  assert.deepEqual(messages, []);
  assert.equal((await status(30)).backends.at(-1).state, "new");
  answers = {};
  await run(31, 32);
  assert.deepEqual(messages, ["Now watching **Fresh production**."]);
  answers[health(`fresh.${host}`)] = 500;
  await run(33, 38);
  assert.match(messages[1], /^\*\*Fresh production\*\* has been down for 5 min \(HTTP 500\)/);
});

test("a new backend that never works is reported once, and its removal too", async () => {
  await start();
  zones[host].push(`fresh.${host}`);
  answers[health(`fresh.${host}`)] = "timeout";
  await run(1, 90);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^\*\*Fresh production\*\* is new, but hasn't worked for 1 h \(no answer\)/);
  assert.equal((await status(90)).backends.at(-1).state, "down");
  zones[host].pop();
  await run(91, 100);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /^\*\*Fresh production\*\* isn't watched any more/);
  assert.equal((await watched(100)).length, 5);
});

test("a removed backend leaves the list without an outage", async () => {
  await start();
  const stateOf = async (minutes) => (await status(minutes)).backends[0].state;
  answers[url] = 404;
  await check(1);
  assert.equal(await stateOf(1), "down");
  zones[host].shift();
  await run(2, 6);
  assert.equal(await stateOf(6), "leaving");
  await run(7, 20);
  assert.deepEqual(messages, [
    `**${name}** isn't watched any more, because no DNS record in Cloudflare points it to Railway. If you didn't want that, add the record again.`,
  ]);
  assert.ok(!(await watched(20)).includes(name));
});

test("a record that is only edited keeps its backend", async () => {
  await start();
  const all = zones[host];
  zones[host] = all.slice(1);
  await run(1, 4);
  zones[host] = all;
  await run(5, 12);
  zones[host] = all.slice(1);
  await run(13, 16);
  assert.deepEqual(messages, []);
  assert.ok((await watched(16)).includes(name));
});

test("removing every backend is possible", async () => {
  await start();
  zones[host] = [];
  await run(1, 6);
  assert.equal(messages[0].match(/isn't watched any more/g).length, 5);
  assert.deepEqual(await watched(6), []);
});

test("checks go on with the last list while Cloudflare can't be read", async () => {
  await start();
  listStatus = "timeout";
  answers[url] = 500;
  await run(1, 6);
  assert.match(messages[0], /has been down for 5 min/);
  assert.equal((await status(6)).list.isBroken, true);
  answers = {};
  listStatus = 403;
  await run(7, 80);
  assert.equal(messages.length, 3);
  assert.match(messages[2], /^The backend list has a problem \(CLOUDFLARE_DNS_TOKEN_FIRST: HTTP 403\), so backends can be missing\. Backends watched: 5\. Check the Cloudflare tokens\.$/);
  assert.equal((await watched(80)).length, 5);
  listStatus = 200;
  await run(81, 82);
  assert.deepEqual(messages.slice(3), ["The backend list had a problem for 1 h 20 min (last error: CLOUDFLARE_DNS_TOKEN_FIRST: HTTP 403). Backends watched: 5."]);
  assert.equal((await status(82)).list.isBroken, false);
});

test("a list that never worked is reported at once", async () => {
  listStatus = 401;
  await run(0, 1);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^Outage alerts are on[^]*The backend list has a problem \(CLOUDFLARE_DNS_TOKEN_FIRST: HTTP 401\)[^\n]* Backends watched: 0\./);
  assert.deepEqual(await watched(1), []);
  listStatus = 200;
  await check(2);
  assert.equal(messages[1], "The backend list had a problem for 2 min (last error: CLOUDFLARE_DNS_TOKEN_FIRST: HTTP 401). Backends watched: 5.");
  assert.equal((await watched(2)).length, 5);
});

test("backends that ran before the first check get no time to be set up", async () => {
  answers[url] = 500;
  await run(0, 5);
  assert.match(messages[1], /has been down for 5 min/);
});

test("an incomplete answer from Cloudflare removes nothing", async () => {
  await start();
  const answer = globalThis.fetch;
  for (const body of [
    { success: true, result: [] },
    { success: true, result: null, result_info: { total_pages: 1, total_count: 0 } },
    { success: true, result: [], result_info: { total_pages: 1, total_count: 5 } },
  ]) {
    globalThis.fetch = async (target, options) =>
      String(target).includes("/dns_records") ? Response.json(body) : answer(target, options);
    await run(1, 10);
    assert.equal((await watched(10)).length, 5);
    assert.equal((await status(10)).list.isBroken, true);
  }
  assert.deepEqual(messages, []);
});

test("backends of a domain the token can't read any more stay for a week", async () => {
  zones["second.test"] = ["app.second.test"];
  await start();
  delete zones["second.test"];
  await run(1, 61);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^The backend list has a problem \(no access to second\.test\)/);
  answers[health("app.second.test")] = 500;
  await run(62, 67);
  assert.match(messages[1], /^\*\*App production\*\* has been down for 5 min/);
  await check(7 * day);
  assert.equal((await watched(7 * day)).length, 6);
  await check(7 * day + 1);
  assert.match(messages[2], /^\*\*App production\*\* isn't watched any more, because no Cloudflare token could read second\.test for a week\./);
  assert.match(messages[2], /The backend list had a problem for 7 d \(last error: no access to second\.test\)\. Backends watched: 5\./);
  assert.equal((await watched(7 * day + 1)).length, 5);
});

test("several Cloudflare accounts make one list", async () => {
  dnsTokens.push(["CLOUDFLARE_DNS_TOKEN_OTHER", "other-token"]);
  otherZones = { "second.test": ["app.second.test"] };
  await start();
  assert.equal((await watched(0)).length, 6);

  // Without one of them, the list isn't complete, so nothing changes.
  otherStatus = 403;
  zones[host] = zones[host].slice(1);
  await run(1, 61);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /\(CLOUDFLARE_DNS_TOKEN_OTHER: HTTP 403\), so backends can be missing\. Backends watched: 6\./);
  otherStatus = 200;
  await run(62, 67);
  assert.equal((await watched(67)).length, 5);
});

test("the message names every token with a problem", async () => {
  dnsTokens.push(["CLOUDFLARE_DNS_TOKEN_OTHER", "other-token"]);
  listStatus = 500;
  await check(0);
  assert.match(messages[0], /\(CLOUDFLARE_DNS_TOKEN_FIRST: HTTP 500, CLOUDFLARE_DNS_TOKEN_OTHER: no access to any domain\)/);
});

test("the same token in two secrets is reported", async () => {
  dnsTokens.push(["CLOUDFLARE_DNS_TOKEN_OTHER", "first-token"]);
  await check(0);
  assert.match(messages[0], /\(CLOUDFLARE_DNS_TOKEN_OTHER has the same token as another secret\)/);
  assert.doesNotMatch(messages[0], /first-token/);
});

test("a token that isn't set any more removes nothing at once", async () => {
  dnsTokens.push(["CLOUDFLARE_DNS_TOKEN_OTHER", "other-token"]);
  otherZones = { "second.test": ["app.second.test"] };
  await start();
  dnsTokens.pop();
  await run(1, 61);
  assert.match(messages[0], /\(no access to second\.test\)/);
  assert.equal((await watched(61)).length, 6);
  dnsTokens.pop();
  await run(62, 80);
  assert.equal(messages.length, 1);
  assert.equal((await watched(80)).length, 6);
});

test("a backend names its app, and only a plain name counts", async () => {
  answers[url] = Response.json({ name: "My Example" });
  answers[health(`other.${host}`)] = Response.json({ name: "<b>Other</b>" });
  answers[health(`third.${host}`)] = Response.json({ name: `third.${host}` });
  await check(0);
  const names = ["My Example production", "My Example staging", "Other production", "Other staging", "Third production"];
  assert.deepEqual(await watched(), names);
  // A backend that is down can't say its name.
  answers = { [url]: 500 };
  await check(1);
  assert.deepEqual(await watched(1), names);
});

test("apps with the same name show their domain", async () => {
  zones["second.test"] = ["example.second.test"];
  await start();
  assert.deepEqual((await status(0)).backends.map(({ name }) => name),
    [`Example (${host})`, `Example (${host})`, "Other", "Other", "Third", "Example (second.test)"]);
  answers[url] = Response.json({ name: "My App" });
  answers[health("example.second.test")] = Response.json({ name: "My App" });
  await check(1);
  assert.deepEqual((await watched(1)).filter((name) => name.startsWith("My App")),
    [`My App (${host}) production`, `My App (${host}) staging`, "My App (second.test) production"]);
  delete answers[health("example.second.test")];
  zones["second.test"] = [];
  await run(2, 7);
  assert.deepEqual(messages, [`**My App (second.test) production** isn't watched any more, because no DNS record in Cloudflare points it to Railway. If you didn't want that, add the record again.`]);
  assert.equal((await status(7)).backends[0].name, "My App");
});

test("an address without a server says so", async () => {
  await start();
  answers[url] = Response.json({ message: "Application not found" }, { status: 404, headers: { "x-railway-fallback": "true" } });
  await run(1, 6);
  assert.match(messages[0], /has been down for 5 min \(Railway has no server at this address\)/);
});

test("the history counts only lasting outages", async () => {
  await start();
  answers[url] = 500;
  await run(1, 4);
  answers = {};
  await check(5);
  const today = async (minutes) => (await status(minutes)).backends[0].days.at(-1);
  assert.deepEqual(await today(5), { downMinutes: 0, isChecked: true });
  answers[url] = 500;
  await run(10, 20);
  answers = {};
  await run(21, 22);
  assert.deepEqual(await today(22), { downMinutes: 11, isChecked: true });
  await run(day, 2 * day);
  const { days } = (await status(2 * day)).backends[0];
  assert.equal(days.length, 30);
  // The first day was checked for only 22 minutes.
  assert.deepEqual(days.slice(-4), [
    { downMinutes: 0, isChecked: false }, { downMinutes: 11, isChecked: false },
    { downMinutes: 0, isChecked: true }, { downMinutes: 0, isChecked: true },
  ]);
  for (let index = 3; index < 40; index += 1) await check(index * day);
  assert.equal(Object.keys((await storage.get("backends"))[0].days).length, 30);
});

test("at most six backends are asked at a time", async () => {
  zones[host] = Array.from({ length: 20 }, (_, index) => `app${index}.${host}`);
  const answer = globalThis.fetch;
  let running = 0, most = 0;
  globalThis.fetch = async (target, options) => {
    if (!String(target).endsWith("/api/health")) return answer(target, options);
    running += 1;
    most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, 1));
    running -= 1;
    return answer(target, options);
  };
  await check(0);
  assert.equal(most, 6);
});

test("a removal is the only message, also when Cloudflare or Discord fails meanwhile", async () => {
  await start();
  answers[url] = 404;
  zones[host].shift();
  await run(1, 5);
  listStatus = 500;
  await run(6, 8);
  assert.deepEqual(messages, []);
  listStatus = 200;
  await run(9, 10);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^\*\*Example production\*\* isn't watched any more[^\n]*$/);

  messages.length = 0;
  const other = health(`other.${host}`);
  answers[other] = 500;
  await run(11, 16);
  assert.match(messages[0], /has been down/);
  messages.length = 0;
  discordStatus = 500;
  answers = {};
  zones[host] = zones[host].filter((name) => name !== `other.${host}`);
  for (let minutes = 17; minutes <= 22; minutes += 1) await check(minutes).catch(() => {});
  messages.length = 0;
  discordStatus = 200;
  await run(23, 24);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^\*\*Other production\*\* isn't watched any more[^\n]*$/);
});

test("an outage isn't held back for long when nobody can confirm a removal", async () => {
  await start();
  const all = zones[host];
  zones[host] = all.slice(1);
  answers[url] = 500;
  await check(1);
  listStatus = 500;
  await run(2, 11);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /has been down for 10 min/);
  assert.equal((await status(11)).backends[0].state, "down");
});

test("a late message doesn't say that a backend is back when it is down again", async () => {
  await start();
  await fail(1, 6);
  const all = zones[host];
  zones[host] = all.slice(1);
  await run(7, 8);
  zones[host] = all;
  await fail(9, 14);
  assert.equal(messages.length, 3);
  assert.equal(messages[1], `**${name}** was down for 6 min (last error: HTTP 500).`);
  assert.match(messages[2], /has been down for 5 min/);
});

test("losing many domains still fits into a message", async () => {
  const lost = Array.from({ length: 21 }, (_, index) => `${"long-".repeat(20)}${String(index).padStart(2, "0")}.test`);
  for (const zone of lost) zones[zone] = [`app.${zone}`];
  await start();
  for (const zone of lost) delete zones[zone];
  await run(1, 61);
  assert.equal(messages.length, 1);
  assert.ok(messages[0].startsWith(`The backend list has a problem (no access to ${lost.slice(0, 3).join(", ")} and 18 more), so`));
});

test("a record is missed for five minutes after its domain is readable again", async () => {
  zones["second.test"] = ["app.second.test"];
  await start();
  delete zones["second.test"];
  await run(1, 10);
  zones["second.test"] = [];
  await run(11, 15);
  assert.equal((await watched(15)).length, 6);
  await check(16);
  assert.equal((await watched(16)).length, 5);
});

test("a backend whose domain is deleted right after its record is removed without an outage", async () => {
  zones["second.test"] = ["app.second.test"];
  await start();
  zones["second.test"] = [];
  answers[health("app.second.test")] = "timeout";
  await run(1, 2);
  delete zones["second.test"];
  await run(3, 5);
  assert.equal((await status(5)).backends.at(-1).state, "leaving");
  await run(6, 70);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^\*\*App production\*\* isn't watched any more, because no DNS record[^\n]*$/);
});

test("a list failure that ends while Discord is down is still reported", async () => {
  await start();
  listStatus = 500;
  await run(1, 60);
  discordStatus = 500;
  await assert.rejects(check(61));
  messages.length = 0;
  listStatus = 200;
  await assert.rejects(check(62));
  messages.length = 0;
  discordStatus = 200;
  await run(63, 64);
  assert.deepEqual(messages, ["The backend list had a problem for 1 h 1 min (last error: CLOUDFLARE_DNS_TOKEN_FIRST: HTTP 500). Backends watched: 5."]);
});

test("missing checks don't delay the patient messages", async () => {
  await start();
  listStatus = 500;
  await run(1, 30);
  await run(40, 61);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^The backend list has a problem/);
});

test("news stays in order when it doesn't fit into one message", async () => {
  const label = "a-long-name-that-takes-much-space";
  zones[host] = Array.from({ length: 14 }, (_, index) => `${label}-${index}.${host}`);
  await start();
  const all = zones[host];
  zones[host] = [];
  discordStatus = 500;
  for (let minutes = 1; minutes <= 6; minutes += 1) await check(minutes).catch(() => {});
  zones[host] = all.slice(-1);
  await assert.rejects(check(7));
  messages.length = 0;
  discordStatus = 200;
  await run(8, 10);
  assert.equal(messages.length, 2);
  const lines = messages.join("\n").split("\n").filter((line) => line.includes(`${label.slice(1)}-13 `));
  assert.match(lines[0], /isn't watched any more/);
  assert.match(lines[1], /^Now watching/);
  assert.equal(lines.length, 2);
});
