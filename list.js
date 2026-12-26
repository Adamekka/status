const timeout = 10_000;
/** Every custom domain on Railway is a CNAME record to an address under this one. */
const railwaySuffix = ".up.railway.app";

/** Reads every page of a Cloudflare list. */
async function readAll(path, token, signal) {
  const items = [];
  for (let page = 1; ; page += 1) {
    let response;
    try {
      response = await fetch(`https://api.cloudflare.com/client/v4/${path}&page=${page}`, {
        signal, redirect: "manual", headers: { authorization: `Bearer ${token}` },
      });
    } catch {
      throw new Error("no answer");
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { result, result_info: info } = await response.json().catch(() => ({}));
    if (!Array.isArray(result) || !Number.isInteger(info?.total_pages)) throw new Error("incomplete answer");
    items.push(...result);
    if (page < info.total_pages) continue;
    // An incomplete list would look as if somebody had removed backends.
    if (items.length !== info.total_count) throw new Error("incomplete answer");
    return items;
  }
}

/** Reads the domains of one Cloudflare account and the backends on them. */
async function readAccount(token, signal) {
  const zones = await readAll("zones?per_page=50", token, signal);
  if (zones.length === 0) throw new Error("no access to any domain");
  const hosts = await Promise.all(zones.map(async ({ id, name }) => {
    const records = await readAll(`zones/${id}/dns_records?type=CNAME&per_page=1000`, token, signal);
    return records
      .filter(({ type, content }) => type === "CNAME" && content.endsWith(railwaySuffix))
      .map((record) => ({ host: record.name, zone: name }));
  }));
  return { zones: zones.map(({ name }) => name), hosts: hosts.flat() };
}

/**
 * Finds every backend by its DNS record in Cloudflare, so nobody has to list them. Throws with the reason if one of the
 * accounts can't be read, because its backends would look as if somebody had removed them.
 *
 * @param tokens The name and value of each secret with a token. There is one for each account, because a token can only
 *   read its own.
 * @returns The domains the tokens can read, and each backend's host with its domain.
 */
export async function findBackends(tokens) {
  if (tokens.length === 0) throw new Error("no token is set");
  // Pasted into the wrong secret, a token would work, and the backends of the other account would just be missing.
  const copy = tokens.find(([, token], index) => tokens.findIndex(([, other]) => other === token) < index);
  if (copy) throw new Error(`${copy[0]} has the same token as another secret`);
  // One limit for all requests, so a slow Cloudflare can't delay the health checks for long.
  const signal = AbortSignal.timeout(timeout);
  const results = await Promise.allSettled(tokens.map(([, token]) => readAccount(token, signal)));
  const failures = results.flatMap(({ reason }, index) => reason ? [`${tokens[index][0]}: ${reason.message}`] : []);
  if (failures.length > 0) throw new Error(failures.join(", "));
  const accounts = results.map(({ value }) => value);
  return { zones: accounts.flatMap(({ zones }) => zones), hosts: accounts.flatMap(({ hosts }) => hosts) };
}
