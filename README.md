# Status

A Cloudflare Worker that finds every backend by itself and checks it every minute:

- [The page](https://status.adamekka.com) shows whether AI Transcribe works, and whether outage alerts do.
- When a backend stays down for five minutes, the Worker posts to Discord once, and once more when that backend is back. If Discord doesn't take a message, the next check sends it again. If Discord says that the webhook is gone, checks ask it only once an hour until the webhook changes, because Discord blocks clients that keep using a deleted one. Without news, a check only asks Discord whether the webhook still exists.

## Backends

Nobody has to list a backend here. Every check reads the DNS records in each Cloudflare account with a token, and each CNAME record that points to `*.up.railway.app` is a backend. It has to answer `/api/health`.

| Change | What happens |
| --- | --- |
| A new record | Discord hears about it once it works, or if it still doesn't after an hour. |
| A deleted record | After five minutes, the backend isn't checked any more, and Discord hears about that. Its outage isn't reported. |
| Railway has no server at the address, but the record is still there | That counts as an outage, because it can also be an accident. To remove a backend, delete its record too. |
| Cloudflare, or one of the accounts, can't be read | Checks go on with the last list. Discord hears about it after an hour. |
| No token can read a domain any more | Discord hears about it after an hour. The backends of that domain stay for seven days. |

A host such as `example-staging.adamekka.com` is the staging server of `example.adamekka.com`. If a backend answers `/api/health` with JSON that has a `name`, such as `{"name": "My Example"}`, its app gets that name. Until then it is called "Example". A name can have up to 40 letters, digits, spaces, `+` and `-`. Any other name is ignored.

## Deploy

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

- If the Worker itself stops, nothing reports it. The page then shows outage alerts as down, or doesn't load.
- A backend is found only if its own CNAME record in one of these Cloudflare accounts points straight to Railway. One that runs elsewhere, or is reached through another record, is missing without a warning. A wildcard record is reported as a backend that never worked.
- Anything else on Railway with its own domain counts as a backend too, and is reported as never working if it has no `/api/health`.
- On Cloudflare's free plan, a check can send 50 requests. It needs one for each backend, each domain and each token, and one for Discord. Backends beyond that would be reported as down.
- If a check with a changed webhook is interrupted before it reaches Discord, and the old webhook is set again before the next check, the old one doesn't send "Outage alerts are on" again. That needs both within about a minute.
- Outages that ended stay stored until Discord takes them. Only thousands of them, all while the webhook is broken, would no longer fit. The page shows outage alerts as broken the whole time.
