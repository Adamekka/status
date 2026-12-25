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
      const status = answers[target] ?? 200;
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
  await check(1);
  await check(1 + alertDelay / minute);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].match(/no answer/g).length, backends.length);
});

test("an alert Discord didn't take is sent again", async () => {
  await start();
  answers[url] = 500;
  await check(1);
  discordStatus = 404;
  await assert.rejects(check(6), (error) => /HTTP 404/.test(error.message) && !error.message.includes("secret-token"));
  assert.equal(await isAlerting(storage, 6 * minute), false);
  discordStatus = 200;
  await check(7);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /down for 6 minutes/);

  answers = {};
  discordStatus = 500;
  await assert.rejects(check(8));
  // It goes down again before Discord took the end, so nobody needs to hear about either.
  answers[url] = 500;
  await check(9);
  answers = {};
  discordStatus = 200;
  await check(10);
  assert.equal(messages.length, 4);
  assert.match(messages[3], /is back after 9 minutes/);
  assert.equal(await isAlerting(storage, 11 * minute), true);
});

test("alerts count as broken once checks stop", async () => {
  assert.equal(await isAlerting(storage, 0), false);
  await start();
  assert.equal(await isAlerting(storage, alertDelay - 1), true);
  assert.equal(await isAlerting(storage, alertDelay), false);
});
