import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { alertDelay, backends, checkBackends, isAlerting } from "./monitor.js";

const webhookURL = "https://discord.com/api/webhooks/1/secret-token";
const minute = 60_000;
const [name, url] = backends[0];
const realFetch = globalThis.fetch;
let storage, answers, discordStatus, messages;

beforeEach(() => {
  const values = new Map();
  storage = {
    get: async (key) => structuredClone(values.get(key)),
    put: async (entries) => Object.entries(entries).forEach(([key, value]) => values.set(key, structuredClone(value))),
  };
  answers = {};
  discordStatus = 200;
  messages = [];
  globalThis.fetch = async (target, options) => {
    if (options.method !== "POST") {
      const status = String(target).startsWith(webhookURL) ? discordStatus : answers[target] ?? 200;
      if (status === "timeout") throw new DOMException("timed out", "TimeoutError");
      return new Response(null, { status });
    }
    assert.equal(String(target), `${webhookURL}?wait=true`);
    const body = JSON.parse(options.body);
    assert.deepEqual(body.allowed_mentions, { parse: [] });
    assert.ok(body.content.length <= 2000);
    messages.push(body.content);
    return new Response(null, { status: discordStatus });
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const check = (minutes) => checkBackends(storage, webhookURL, minutes * minute);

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
  assert.deepEqual(messages, ["Outage alerts are on for 8 backends. This message only shows that they arrive."]);
});

test("a lasting outage is announced once and its end once", async () => {
  await start();
  answers[url] = 503;
  for (let minutes = 1; minutes <= 5; minutes += 1) await check(minutes);
  assert.deepEqual(messages, []);
  for (let minutes = 6; minutes <= 20; minutes += 1) await check(minutes);
  assert.deepEqual(messages, [
    `**${name}** has been down for 5 minutes (HTTP 503): <${url}>. Check the service and its Postgres in Railway.`,
  ]);
  answers = {};
  await check(21);
  await check(22);
  assert.deepEqual(messages.slice(1), [`**${name}** is back after 20 minutes.`]);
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
  answers = Object.fromEntries(backends.map(([, target]) => [target, "timeout"]));
  for (let minutes = 1; minutes <= 6; minutes += 1) await check(minutes);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].match(/no answer/g).length, backends.length);
});

test("an alert Discord didn't take is sent again", async () => {
  await start();
  await fail(1, 5);
  answers[url] = 500;
  discordStatus = 404;
  await assert.rejects(check(6), (error) => /HTTP 404/.test(error.message) && !error.message.includes("secret-token"));
  assert.equal(await isAlerting(storage, 6 * minute), false);
  discordStatus = 200;
  await check(7);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /has been down for 6 minutes/);
  assert.equal(await isAlerting(storage, 8 * minute), true);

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
  assert.deepEqual(messages.slice(4), [`**${name}** is back after 7 minutes.`]);
});

test("an outage that ends before Discord took its alert is still reported", async () => {
  await start();
  await fail(1, 5);
  answers[url] = 500;
  discordStatus = 500;
  await assert.rejects(check(6));
  answers = {};
  await assert.rejects(check(7));
  assert.equal(await isAlerting(storage, 7 * minute), false);
  discordStatus = 200;
  await check(8);
  await check(9);
  assert.deepEqual(messages.slice(2), [`**${name}** was down for 6 minutes (HTTP 500) and is back.`]);
  assert.equal(await isAlerting(storage, 9 * minute), true);
});

test("failures with missing checks in between aren't one outage", async () => {
  await start();
  await fail(1, 2);
  await fail(10, 14);
  assert.deepEqual(messages, []);
  await fail(15, 15);
  assert.match(messages[0], /has been down for 5 minutes/);
});

test("an outage that was due before checks went missing keeps its start", async () => {
  await start();
  discordStatus = 500;
  answers[url] = 500;
  for (let minutes = 1; minutes <= 6; minutes += 1) await check(minutes).catch(() => {});
  discordStatus = 200;
  await check(10);
  assert.match(messages.at(-1), /has been down for 9 minutes/);
});

test("a webhook deleted while nothing is down counts as broken", async () => {
  await start();
  discordStatus = 404;
  await assert.rejects(check(1), /HTTP 404/);
  assert.equal(await isAlerting(storage, minute), false);
  discordStatus = 200;
  await check(2);
  assert.equal(await isAlerting(storage, 2 * minute), true);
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
    assert.equal(await isAlerting(storage, minutes * minute), false);
  }
  assert.deepEqual(askedAt, [1, 61, 121]);
  await checkBackends(storage, "https://discord.com/api/webhooks/2/other-token", 122 * minute);
  assert.match(messages.at(-1), /^Outage alerts are on[^]*has been down for 121 minutes/);
  assert.equal(await isAlerting(storage, 122 * minute), true);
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
  await assert.rejects(checkBackends(storage, changedURL, minute));
  assert.equal(await isAlerting(storage, minute), false);
  discordStatus = 200;
  // Going back to the first webhook needs a new proof too.
  await check(2);
  await checkBackends(storage, changedURL, 3 * minute);
  await checkBackends(storage, changedURL, 4 * minute);
  assert.equal(messages.length, 3);
  for (const message of messages) assert.match(message, /^Outage alerts are on/);
  assert.equal(await isAlerting(storage, 4 * minute), true);
});

test("alerts count as broken once checks stop", async () => {
  assert.equal(await isAlerting(storage, 0), false);
  await start();
  assert.equal(await isAlerting(storage, alertDelay - 1), true);
  assert.equal(await isAlerting(storage, alertDelay), false);
});

test("alerts stay broken until Discord answers again", async () => {
  await start();
  const answer = globalThis.fetch;
  let isAlertingMeanwhile;
  globalThis.fetch = async (target, options) => {
    if (String(target).startsWith(webhookURL)) isAlertingMeanwhile = await isAlerting(storage, 10 * minute);
    return answer(target, options);
  };
  await check(10);
  assert.equal(isAlertingMeanwhile, false);
  assert.equal(await isAlerting(storage, 10 * minute), true);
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
    await assert.rejects(checkBackends(storage, wrongURL, 0), (error) =>
      /isn't a Discord webhook URL/.test(error.message) && !error.message.includes("secret-token"));
    assert.equal(isAsked, false);
    assert.equal(await isAlerting(storage, 0), false);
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
  assert.match(messages[0], /has been down for 5 minutes \(HTTP 302\)/);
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
