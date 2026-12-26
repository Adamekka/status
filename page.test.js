import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { renderPage } from "./page.js";

const now = Date.UTC(2026, 0, 31, 12);
const minute = 60_000;
const quietDays = Array.from({ length: 30 }, () => ({ downMinutes: 0, isChecked: true }));
const backend = (name, environment, more = {}) =>
  ({ app: `${name}.example.test`, name, environment, state: "up", since: null, days: quietDays, ...more });
const down = { state: "down", since: now - 12 * minute };
const all = [backend("Second", "staging"), backend("Second", "production"), backend("First", "production")];
const render = (more = {}) => renderPage({
  checkedAt: now - 20_000, isAlerting: true, list: { isBroken: false, isDue: false }, backends: all, ...more,
}, now);
const title = (html) => {
  assert.equal(/<title>(.*?)<\/title>/.exec(html)[1], /<h1>(.*?)<\/h1>/.exec(html)[1]);
  return `${/<div id="state"><svg class="(\w+)"/.exec(html)[1]}: ${/<h1>(.*?)<\/h1>/.exec(html)[1]} / ${/<p id="detail">(.*?)<\/p>/.exec(html)[1]}`;
};
const text = (html) => html.replace(/<style>[^]*<\/style>|<script>[^]*<\/script>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

test("the headline answers whether everything is fine", () => {
  const [staging, production, other] = all;
  assert.equal(title(render()), "up: Everything works / 3 of 3 backends work");
  assert.equal(title(render({ backends: [staging, production, { ...other, ...down }] })), "down: First is down / For 12 min");
  assert.equal(title(render({ backends: [{ ...staging, ...down }, production, other] })), "warning: Second staging is down / For 12 min");
  assert.equal(title(render({ backends: [{ ...staging, ...down }, { ...production, ...down }, other], isAlerting: false })),
    "down: 2 backends are down / 1 of 3 backends work");
  assert.equal(title(render({ backends: [{ ...staging, ...down }, { ...staging, ...down }, other] })),
    "warning: 2 staging servers are down / 1 of 3 backends work");
  assert.equal(title(render({ isAlerting: false })), "warning: Outage alerts are broken / 3 of 3 backends work");
  assert.equal(title(render({ list: { isBroken: true, isDue: true } })), "warning: New backends can be missing / 3 of 3 backends work");
});

test("a backend that isn't set up yet counts neither as working nor as down", () => {
  const html = render({ backends: [...all, backend("Fresh", "production", { state: "new", since: now })] });
  assert.equal(title(html), "up: Everything works / 3 of 3 backends work");
  assert.match(text(html), /Fresh Production not set up yet/);
  assert.equal(title(render({ backends: [backend("Fresh", "production", { state: "new", since: now })] })), "warning: No backends yet / ");
});

test("a backend that is being removed is no outage", () => {
  const html = render({ backends: [...all, backend("Old", "production", { state: "leaving", since: now })] });
  assert.equal(title(html), "up: Everything works / 3 of 3 backends work");
  assert.match(text(html), /Old Production being removed/);
});

test("missing or old results never look fine", () => {
  const first = render({ checkedAt: null, isAlerting: false, backends: [] });
  assert.equal(title(first), "unknown: Not checked yet / ");
  assert.doesNotMatch(text(first), /broken/);
  assert.equal(title(render({ backends: [] })), "warning: No backends yet / ");
  const old = render({ checkedAt: now - 14 * minute });
  assert.equal(title(old), "unknown: No current data / Last checked 14 min ago");
  assert.doesNotMatch(old, /<svg class="up" [^>]*>(?:(?!<\/svg>).)*<\/svg>(?:Production|Staging)/);
  assert.match(text(old), /Production unknown/);
});

test("a page that slept in the background doesn't show its old result", async () => {
  const elements = Object.fromEntries(["state", "title", "detail", "backends", "checks", "icon"].map((id) => [id, { textContent: "old" }]));
  const heading = { textContent: "Everything works" };
  let time = 0, requests = 0, wake, tick, answer, fail;
  runInNewContext(/<script>([^]*)<\/script>/.exec(render())[1], {
    document: {
      hidden: false, title: heading.textContent, getElementById: (id) => elements[id], querySelector: () => heading,
      addEventListener: (type, listener) => { wake = listener; },
    },
    Date: { now: () => time }, setInterval: (listener) => { tick = listener; }, addEventListener() {}, location: {}, AbortSignal,
    fetch: () => new Promise((resolve, reject) => { requests += 1; answer = resolve; fail = reject; }),
  });
  time = minute;
  wake();
  assert.equal(heading.textContent, "Everything works");
  time = 60 * minute;
  wake();
  assert.equal(heading.textContent, "Updating…");
  assert.equal(elements.backends.textContent, "");
  // The answer to the request from before the sleep is as old as the page.
  answer(new Response(render()));
  await new Promise(setImmediate);
  assert.equal(requests, 2);
  assert.equal(heading.textContent, "Updating…");
  fail(new Error("offline"));
  await new Promise(setImmediate);
  assert.equal(heading.textContent, "No connection");
  time = 120 * minute;
  tick();
  assert.equal(heading.textContent, "No connection");
});

test("apps are sorted, with production first", () => {
  assert.match(text(render()), /First Production works .* Second Production works .* Staging works/);
});

test("each backend says when it was down", () => {
  const history = (minutes) => text(render({ backends: [backend("First", "production", {
    days: quietDays.map((day, index) => ({ ...day, downMinutes: minutes[index] ?? 0 })),
  })] }));
  assert.match(history({}), /works no outages Discord/);
  const since = (checked) => text(render({ backends: [backend("First", "production", {
    days: quietDays.map((day, index) => ({ ...day, isChecked: index >= 30 - checked })),
  })] }));
  assert.match(since(0), /no data yet/);
  assert.match(since(1), /no outages in 1 day /);
  assert.match(since(4), /no outages in 4 days/);
  assert.match(history({ 5: 9 }), /down 9 min, 24 days ago/);
  assert.match(history({ 28: 60 }), /down 1 h, yesterday/);
  assert.match(history({ 29: 7 }), /down 7 min, today/);
  assert.match(history({ 5: 9, 20: 93 }), /down 1 h 42 min on 2 days/);
});

test("the page shows no addresses and no markup from names", () => {
  const html = render({ backends: [backend("<img>", "production", down)] });
  assert.doesNotMatch(html, /example\.test|<img>/);
});
