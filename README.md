# Status

A Cloudflare Worker that finds every backend by itself and checks it every minute:

- [The page](https://status.riviacorp.com) says whether everything works. It shows each app's servers with their last 30 days, but no addresses or reasons, because anybody can open it. It shows the last check, so visitors cause no requests to the backends.
- When a backend stays down for five minutes, the Worker posts to Discord once, and once more when that backend is back. If Discord doesn't take a message, the next check sends it again. If Discord says that the webhook is gone, checks ask it only once an hour until the webhook changes, because Discord blocks clients that keep using a deleted one. Without news, a check only asks Discord whether the webhook still exists.

## Backends

Nobody has to list a backend here. Every check reads the DNS records in each Cloudflare account with a token, and each CNAME record that points to `*.up.railway.app` is a backend. It has to answer `/api/health`.

| Change | What happens |
| --- | --- |
| A new record | The backend is on the page within a minute. Discord hears about it once it works, or if it still doesn't after an hour. |
| A deleted record | The backend leaves the page after five minutes. If it stops working before that, the page shows it as being removed. Discord hears about the removal instead of an outage. |
| Railway has no server at the address, but the record is still there | That counts as an outage, because it can also be an accident. To remove a backend, delete its record too. |
| Cloudflare, or one of the accounts, can't be read | Checks go on with the last list. The page shows it at once, and Discord hears about it after an hour, or at once if the list was never read. |
| A token can't read one of its account's domains any more | Discord hears about it after an hour. The backends of that domain stay for seven days. |

A host such as `example-staging.adamekka.com` is the staging server of `example.adamekka.com`. If a backend answers `/api/health` with JSON that has a `name`, such as `{"name": "My Example"}`, its app gets that name. Until then it is called "Example". A name can have up to 40 letters, digits, spaces, `+` and `-`. Any other name is ignored. Apps with the same name also show their domain, such as "Example (adamekka.com)".

The history starts when a backend first works, or with the very first check if the backend was already there. A day is red if the backend was down for at least five minutes at a time. Any other past day is empty if the backend was checked for less than half of it.

## Deploy

The Cloudflare account that owns `riviacorp.com` runs the monitor and stores its history. Check that `npx wrangler whoami` lists the account in `wrangler.jsonc`. For routine updates, run `npx wrangler deploy`. Only the company Worker should run the schedule, so Discord receives one alert per outage.

The `adamekka.com` zone redirects `status.adamekka.com` to `https://status.riviacorp.com` with HTTP 308, preserving the path and query string. Keep the old hostname proxied so Cloudflare can apply the rule.

For a new installation, set up the secrets first. If your Cloudflare login can access both accounts, choose **All zones from an account** for each token and select just the account it should read.

1. In Discord, create a webhook in the channel for alerts, under **Edit Channel > Integrations > Webhooks**, and copy its URL.
2. Run `npx wrangler secret put DISCORD_ALERT_WEBHOOK_URL` and paste the URL.
3. In each Cloudflare account that has backends, [create a token](https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%5D&accountId=%2A&zoneId=all&name=Status%20page) that can only read DNS records and domains, for all domains and without an end date.
4. Run `npx wrangler secret put CLOUDFLARE_DNS_TOKEN_ADAMEKKA` and paste the token of the account with adamekka.com. Do the same with `CLOUDFLARE_DNS_TOKEN_RIVIACORP` for riviacorp.com. Without all three secrets, the deployment fails.
5. Run `npx wrangler deploy`.
6. Discord shows "Outage alerts are on" and how many backends are watched. After the first deployment, Cloudflare can take 15 minutes to start the checks. If the message doesn't arrive by then, the page shows what is broken, and the Worker's cron events in Cloudflare show why.

For another Cloudflare account, store its token under a new name that starts with `CLOUDFLARE_DNS_TOKEN_`. The code doesn't have to change.

To change the webhook, repeat steps 1 and 2. The new channel then gets the same message within a few minutes. Until it does, the page can still show the state of the old webhook.

## Test

`node --test` runs the tests without Cloudflare, Discord or a backend.

## Known gaps

- If the Worker itself stops, nothing reports it. The page then shows "No current data", or doesn't load.
- A backend is found only if its own CNAME record in one of these Cloudflare accounts points straight to Railway. One that runs elsewhere, or is reached through another record, is missing without a warning. A wildcard record is reported as a backend that never worked.
- Anything else on Railway with its own domain counts as a backend too, and is reported as never working if it has no `/api/health`.
- On Cloudflare's free plan, a check can send 50 requests. It needs one for each backend, each domain and each token, and one for Discord. With more, the last backends would count as down, and no message could be sent. The page would show both.
- If a domain without any backend is no longer readable, nothing reports it, and new backends there are missed. Each token covers all domains of its account, so that means the domain left the account, or somebody limited or removed the token.
- If Discord already heard that one domain can't be read, a second problem with the tokens has no message of its own. The page shows that new backends can be missing, and the removals a week later report a second lost domain.
- Two secrets with tokens of the same Cloudflare account are reported only if both are exactly the same token. Otherwise the backends of the other account are missing, so compare the number in "Outage alerts are on" with what you expect.
- Two apps that give themselves the same name on the same domain look the same on the page and in Discord. If one of two apps with the same name is at the bare domain, such as `example.com`, it only shows "com".
- If a Cloudflare account loses its only domain, its token counts as broken. Discord reports that after an hour, and new backends in the other accounts are missed until its secret is deleted, in Cloudflare and in `wrangler.jsonc`. Its backends leave seven days later.
- If a backend is removed while another Cloudflare account can't be read, Discord reports it as an outage. The list changes only when every account answers, so nobody can confirm the removal.
- In the history, an outage around midnight UTC can count a few minutes for the wrong day, and skipped checks aren't counted.
- If a backend stops working a moment before its DNS record is deleted, its bar for today can turn red for about a minute before it leaves the page. No alert is sent, so it isn't worth a rule of its own.
- If checks stop and a phone with the page open sleeps soon after, the page can show a result that is up to five minutes old when it wakes up, until the new one arrives. That needs both at once, and it lasts seconds.
- If a phone sleeps for less than two minutes in the moment the page asks for a new result, the page can say "No connection" for up to 30 seconds after it wakes up. The next request corrects it.
- During the very first check, the page can say that outage alerts are broken until Discord has answered. That is over within seconds.
- A backend that names itself with only spaces has no name on the page. Only its own code can do that.
- If a check with a changed webhook is interrupted before it reaches Discord, and the old webhook is set again before the next check, the old one doesn't send "Outage alerts are on" again. That needs both within about a minute.
- After a long outage of Discord, more messages can be waiting than fit into one. A short newer one can then arrive before a longer older one. None is lost.
- Outages that ended stay stored until Discord takes them. Only thousands of them, all while the webhook is broken, would no longer fit. The page shows outage alerts as broken the whole time.
