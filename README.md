# Status

A Cloudflare Worker with two jobs:

- The page shows whether AI Transcribe works, and whether outage alerts do.
- Every minute it asks each backend in [`monitor.js`](monitor.js) for `/api/health`. When one stays down for five minutes, it posts to Discord once, and once more when that backend is back. If Discord doesn't take a message, the next check sends it again. If Discord says that the webhook is gone, checks ask it only once an hour until the webhook changes, because Discord blocks clients that keep using a deleted one. Without news, a check only asks Discord whether the webhook still exists.

## Deploy

1. In Discord, create a webhook in the channel for alerts, under **Edit Channel > Integrations > Webhooks**, and copy its URL.
2. Run `npx wrangler secret put DISCORD_ALERT_WEBHOOK_URL` and paste the URL. Without this secret, the deployment fails.
3. Run `npx wrangler deploy`.
4. Discord shows "Outage alerts are on". After the first deployment, Cloudflare can take 15 minutes to start the checks. If the message doesn't arrive by then, the page lists outage alerts as down, and the Worker's cron events in Cloudflare show why.

To change the webhook, repeat steps 1 and 2. The new channel then gets the same message within a few minutes. Until it does, the page can still show the state of the old webhook.

## Test

`node --test` runs the tests without Cloudflare or Discord.

## Known gaps

- If the Worker itself stops, nothing reports it. The page then shows outage alerts as down, or doesn't load.
- Cloudflare runs six requests at a time. If the first six checks all wait for their 10-second limit, the other two count as "no answer" without being sent. That needs most backends to hang at once.
- If two checks ever overlapped, both could post the same news. A check ends within about 20 seconds and the next one starts a minute later.
- If a check with a changed webhook is interrupted before it reaches Discord, and the old webhook is set again before the next check, the old one doesn't send "Outage alerts are on" again. That needs both within about a minute.
- Outages that ended stay stored until Discord takes them. Only thousands of them, all while the webhook is broken, would no longer fit. The page shows outage alerts as down the whole time.
