import { duration, longestCheckGap } from "./monitor.js";

const escape = (text) => text.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt()};`);

/** Each state has its own shape, so nobody has to tell the colors apart. */
const shapes = {
  up: `<circle cx="12" cy="12" r="11"/><path d="m7 12.5 3.4 3.4L17.2 9"/>`,
  down: `<path d="M7.4 1h9.2L23 7.4v9.2L16.6 23H7.4L1 16.6V7.4z"/><path d="m8 8 8 8m0-8-8 8"/>`,
  warning: `<path d="M12 1.6 23.4 22H.6z"/><path d="M12 9v5.5m0 4.2v.01"/>`,
  unknown: `<circle cx="12" cy="12" r="11"/><path d="M8 12h8"/>`,
};
const icon = (state) => `<svg class="${state}" viewBox="0 0 24 24" aria-hidden="true">${shapes[state]}</svg>`;
const favicon = (state) => {
  const [fill, line] = { up: ["#0b7a5b", "#fff"], down: ["#c8371b", "#fff"], warning: ["#f0b429", "#241a00"], unknown: ["#5d6470", "#fff"] }[state];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="${fill}" stroke="${line}" stroke-width="2.6" stroke-linecap="round">${shapes[state].replace("/>", ` stroke="none"/>`)}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
};

/** The answer to "is everything fine?". Yellow means that no app is affected, but somebody has to look. */
function summarize({ checkedAt, isAlerting, list, backends }, now) {
  if (checkedAt === null) return { state: "unknown", title: "Not checked yet" };
  // An old answer says nothing about now.
  if (now - checkedAt >= longestCheckGap) {
    return { state: "unknown", title: "No current data", detail: `Last checked ${duration(now - checkedAt)} ago` };
  }
  const down = backends.filter(({ state }) => state === "down");
  const up = backends.filter(({ state }) => state === "up");
  // A backend that is still being set up or being removed neither works nor is down.
  const count = `${up.length} of ${up.length + down.length} backends work`;
  if (down.length > 0) {
    const state = down.some(({ environment }) => environment === "production") ? "down" : "warning";
    if (down.length > 1) {
      return { state, title: `${down.length} ${state === "down" ? "backends" : "staging servers"} are down`, detail: count };
    }
    const [{ name, environment, since }] = down;
    return { state, title: `${name}${environment === "staging" ? " staging" : ""} is down`, detail: `For ${duration(now - since)}` };
  }
  if (up.length === 0) return { state: "warning", title: "No backends yet" };
  if (!isAlerting) return { state: "warning", title: "Outage alerts are broken", detail: count };
  if (list.isDue) return { state: "warning", title: "New backends can be missing", detail: count };
  return { state: "up", title: "Everything works", detail: count };
}

/** When a backend was down in the last days, for example "down 9 min, 24 days ago". */
function describeHistory(days) {
  const outages = days.map(({ downMinutes }, index) => ({ downMinutes, daysAgo: days.length - 1 - index }))
    .filter(({ downMinutes }) => downMinutes > 0);
  if (outages.length === 0) {
    const checked = days.filter(({ isChecked }) => isChecked).length;
    if (checked === 0) return "no data yet";
    return checked < days.length ? `no outages in ${checked} ${checked === 1 ? "day" : "days"}` : "no outages";
  }
  const total = duration(outages.reduce((sum, { downMinutes }) => sum + downMinutes, 0) * 60_000);
  if (outages.length > 1) return `down ${total} on ${outages.length} days`;
  const [{ daysAgo }] = outages;
  return `down ${total}, ${daysAgo === 0 ? "today" : daysAgo === 1 ? "yesterday" : `${daysAgo} days ago`}`;
}

function renderBackend({ environment, state, since, days }, isCurrent, now) {
  const label = environment === "staging" ? "Staging" : "Production";
  const [shape, text, note] = !isCurrent ? ["unknown", `${label}<span class="hidden"> unknown</span>`, describeHistory(days)]
    : state === "down" ? ["down", `<b>${label} down</b>`, `<b>for ${duration(now - since)}</b><span class="hidden">, in 30 days: ${describeHistory(days)}</span>`]
    : state === "new" ? ["unknown", label, "not set up yet"]
    : state === "leaving" ? ["unknown", label, "being removed"]
    : ["up", `${label}<span class="hidden"> works</span>`, describeHistory(days)];
  const bars = days.map(({ downMinutes, isChecked }) =>
    `<i${downMinutes > 30 ? ` class="long down"` : downMinutes > 0 ? ` class="down"` : isChecked ? "" : ` class="unknown"`}></i>`);
  return `<li data-name="${environment}"><p><span>${icon(shape)}${text}</span><span>${note}</span></p><div class="days" aria-hidden="true">${bars.join("")}</div></li>`;
}

const style = `
*{box-sizing:border-box;margin:0}
:root{color-scheme:light dark;--paper:#fff;--ink:#16181b;--soft:#5d6470;--line:#e3e6ea;--up:#0b7a5b;--quiet:#4f9d86;--empty:#848c98;--down:#c8371b;--warning:#f0b429;--mark:#fff}
@media(prefers-color-scheme:dark){:root{--paper:#15171a;--ink:#eef0f2;--soft:#a2a9b4;--line:#2f343b;--up:#3fbf94;--quiet:#357d67;--empty:#626b77;--down:#ff7a5c;--mark:#15171a}}
body{background:var(--paper);color:var(--ink);font:1.0625rem/1.35 system-ui,sans-serif}
/* The only way Safari on iPhone follows the text size set in iOS. */
@supports(-webkit-touch-callout:none){html{font:-apple-system-body}body{font-size:1rem}}
main{max-width:35rem;margin:0 auto;padding:max(1.75rem,env(safe-area-inset-top)) max(20px,env(safe-area-inset-right)) 1.5rem max(20px,env(safe-area-inset-left));overflow-wrap:anywhere}
svg{flex:none;width:1em;height:1em;stroke:var(--mark);stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round;fill:var(--soft)}
svg :first-child{stroke:none}svg.up{fill:var(--up)}svg.down{fill:var(--down)}svg.warning{fill:var(--warning);stroke:#241a00}
header{display:flex;flex-wrap:wrap;gap:.875rem;align-items:center;padding-bottom:1.375rem;border-bottom:1px solid var(--line)}
header svg{width:2.875rem;height:2.875rem}header>:last-child{flex:1 1 11rem}
h1{font-size:1.75rem;line-height:1.1;letter-spacing:-.025em;font-weight:700;text-wrap:balance}
header p,.axis,footer,li p{color:var(--soft)}
.axis,footer,li p{display:flex;flex-wrap:wrap;justify-content:space-between;gap:.125rem .75rem;font-size:.9375rem}
.axis{padding-top:.75rem;font-size:.8125rem}
section{padding:1.125rem 0 1rem;border-bottom:1px solid var(--line)}
h2{font-size:1.125rem;font-weight:650;margin-bottom:.5rem}
ul{list-style:none;padding:0;display:grid;gap:1.25rem}
li p>:first-child,li b,footer b{color:var(--ink)}
li p span,footer span{display:inline-flex;align-items:center;gap:.4375rem}
.days{display:grid;grid-template-columns:repeat(30,1fr);gap:2px;height:1.25rem;margin-top:.125rem;align-items:end}
.days i{height:.5625rem;border-radius:2px;background:var(--quiet)}
.days .down{height:.9375rem;background:var(--down)}.days .long{height:100%}
.days .unknown{background:none;border:1px solid var(--empty)}
footer{padding-top:.875rem}
.hidden{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden;white-space:nowrap}
@media(forced-colors:active){.days i{forced-color-adjust:none}}`;

/**
 * Reloads only what changed. A full reload would send a screen reader back to the top every 30 seconds. It is text
 * because Wrangler changes functions in a way that only works inside the Worker.
 */
const script = `
const element = (page, id) => page.getElementById(id);
const names = (page) => [...page.querySelectorAll("h2,li")].map((item) => item.dataset.name).join();
const parts = (page) => [...page.querySelectorAll("#state,#title,#detail,li,#checks")];
let running = null;
// When the page got the result it shows, or null once it shows none.
let loadedAt = Date.now();
// Phones stop pages in the background. A check is usually up to a minute old when it arrives, so this keeps it for about three.
const isOld = (time) => Date.now() - time >= ${longestCheckGap - 60_000};
function clear(title) {
  loadedAt = null;
  document.title = title;
  // Setting the same text again would make a screen reader repeat it.
  const heading = document.querySelector("h1");
  if (heading.textContent !== title) heading.textContent = title;
  element(document, "icon").href = "${favicon("unknown")}";
  for (const id of ["state", "detail", "backends", "checks"]) element(document, id).textContent = "";
}
async function load() {
  const startedAt = Date.now();
  try {
    const response = await fetch(location.href, { cache: "no-store", signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(response.status);
    const html = await response.text();
    // The phone slept during the request.
    if (isOld(startedAt)) return load();
    const next = new DOMParser().parseFromString(html, "text/html");
    if (names(next) !== names(document)) element(document, "backends").innerHTML = element(next, "backends").innerHTML;
    const shown = parts(document);
    parts(next).forEach(({ innerHTML }, index) => {
      if (shown[index].innerHTML !== innerHTML) shown[index].innerHTML = innerHTML;
    });
    document.title = next.title;
    element(document, "icon").href = element(next, "icon").href;
    loadedAt = startedAt;
  } catch {
    if (isOld(startedAt)) return load();
    // Whatever the page still shows can be wrong by now.
    clear("No connection");
  }
}
const refresh = () => {
  if (loadedAt !== null && isOld(loadedAt)) clear("Updating…");
  // Two at once could finish in the wrong order and show the older result.
  running ??= load().finally(() => { running = null; });
};
// This also runs in the background, because the tab's title and icon show the state there.
setInterval(refresh, 30000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
addEventListener("online", refresh);`;

export function renderPage(status, now) {
  const { state, title, detail } = summarize(status, now);
  const isCurrent = status.checkedAt !== null && now - status.checkedAt < longestCheckGap;
  const apps = Map.groupBy(status.backends, ({ app }) => app);
  const sections = [...apps.values()]
    .sort(([first], [second]) => first.name.localeCompare(second.name, "en"))
    .map((backends) => `<section><h2 data-name="${escape(backends[0].name)}">${escape(backends[0].name)}</h2><ul>${backends
      .sort((first, second) => first.environment.localeCompare(second.environment))
      .map((backend) => renderBackend(backend, isCurrent, now)).join("")}</ul></section>`);
  const axis = sections.length > 0 ? `<div class="axis"><span>Last 30 days</span><span>Today</span></div>` : "";
  const checks = [
    // Nobody knows before the first check, which can start some minutes after a deployment.
    status.checkedAt === null ? "" : `<span>${icon(status.isAlerting ? "up" : "warning")}${status.isAlerting ? "Discord alerts on" : "<b>Discord alerts broken</b>"}</span>`,
    status.list.isBroken ? `<span>${icon("warning")}<b>New backends can be missing</b></span>` : "",
    isCurrent ? `<span>Checked ${Math.max(0, Math.round((now - status.checkedAt) / 1000))} sec ago</span>` : "",
  ];

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,viewport-fit=cover"><title>${escape(title)}</title>
<link rel="icon" id="icon" href="${favicon(state)}"><noscript><meta http-equiv="refresh" content="30"></noscript><style>${style}</style></head>
<body><main><header><div id="state">${icon(state)}</div><div><div id="title" role="status"><h1>${escape(title)}</h1></div><p id="detail">${escape(detail ?? "")}</p></div></header>
<div id="backends">${axis}${sections.join("")}</div><footer id="checks">${checks.join("")}</footer></main>
<script>${script}</script></body></html>`;
}
