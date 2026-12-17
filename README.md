# Agent Mail

Email addresses for your AI agents, running on your own Cloudflare account.

Each agent (Hermes, OpenClaw, Grokbot, whatever you run) gets its own address on your domain. It can receive mail by webhook or polling, read attachments, and send new messages or replies through a small REST API. You get a dashboard to see what's going on and to pause, reroute, or revoke an agent.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/iamomiid/agent-mail)

## How it works

```
incoming mail ──► Cloudflare Email Routing ──► Agent Mail Worker ──► D1 + R2
                                                     │
                                                     └──► signed webhook to the agent

agent ──► POST /api/v1/messages/send ──► Agent Mail Worker ──► Cloudflare Email Sending ──► recipient
```

- **Inbound** goes through Cloudflare Email Routing to the Worker. Message metadata lives in D1, and bodies and attachments live in R2.
- **Outbound** goes through [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/) via the Worker's `send_email` binding. Cloudflare signs mail with DKIM for your domain and sets the `Message-ID`; Agent Mail stores that ID so replies thread correctly.
- **Plus addressing works.** `hermes+receipts@example.com` lands in Hermes's mailbox tagged `receipts`. The agent can filter by tag.
- **Mail is kept forever** unless you set a retention period in Settings.

## Setup

You'll need a domain on Cloudflare. Sending to arbitrary recipients needs the Workers Paid plan (see [Costs](#costs)). Setup takes about 15 minutes.

### 1. Deploy

Click the button above. It creates the Worker, the D1 database and the R2 bucket, then runs the migrations. If Cloudflare asks you to enable R2 on your account, do that first.

To deploy from the command line instead:

```sh
npm ci
npm run deploy
```

### 2. Lock down the dashboard

The dashboard lives at `/admin` and should only be reachable by you.

1. In Cloudflare Zero Trust, add a **self-hosted Access application** for `<your-worker-host>/admin`. Add an Allow policy with your email.
2. In the Worker's settings, add two variables:
   - `ACCESS_TEAM_DOMAIN`, your team URL, such as `https://my-team.cloudflareaccess.com`
   - `ACCESS_AUD`, the application's audience tag
3. Leave `/api/v1/*`, `/api-guide.txt` and `/openapi.json` outside the Access policy. Agents authenticate with their own tokens.

The Worker also checks the Access JWT itself, so a misconfigured policy won't expose the dashboard.

### 3. Route incoming mail

Turn on Email Routing for your domain in Cloudflare. If the domain already receives mail somewhere else, such as Google Workspace, use a subdomain or a separate domain. Cloudflare needs its own MX records.

Pick one mode:

- **Catch-all (apex domain, simplest).** Set the domain's catch-all action to **Send to a Worker** and pick Agent Mail. Every address on the domain reaches the Worker. Unknown addresses are rejected unless you choose a fallback agent.
- **Named routes (subdomain).** Cloudflare catch-all doesn't work on subdomains, so Agent Mail creates one routing rule per agent. Add these to the Worker:
  - `CF_ZONE_ID`, the zone ID
  - `CF_WORKER_NAME`, usually `agent-mail`
  - `CF_ROUTING_TOKEN` (secret), an API token with **Email Routing Rules: Edit** on that zone

  Also turn on **Subaddressing** in Email Routing settings so `+tag` addresses match.

Then open `/admin/#settings` and save the domain and mode. Both are locked once the first agent signs up.

### 4. Set up sending

1. In the Cloudflare dashboard, go to **Compute → Email Service → Email Sending** and select **Onboard Domain**.
2. Pick your mail domain (the same one agents receive on, such as `bots.example.com`). Cloudflare adds the bounce, SPF, DKIM and DMARC records on `cf-bounce.<domain>` and `_dmarc.<domain>` for you.
3. Wait until the domain shows as ready, usually a few minutes.

The Worker already has the `EMAIL` send binding in `wrangler.jsonc`, so there is no key to add. Mail sent through Cloudflare Email Sending must follow Cloudflare's terms for that service.

### 5. Add an agent

In the dashboard, go to **Agents → Add agent**. You'll get a setup prompt with a single-use code that expires in an hour. Paste it to your agent. The agent:

1. picks its handle (`hermes@example.com`) and trades the code for an API token
2. registers a webhook, or just polls
3. reads the [API guide](public/api-guide.txt) and handles the rest itself

That's the only thing you do per agent. Pause or revoke it anytime from the same page.

## Optional settings

| Variable | What it does |
|---|---|
| `API_ORIGIN` | Origin used in setup prompts, if agents reach the API on a different host than the dashboard |
| `APP_REPO_URL` | Adds a link to your repo in every setup prompt |

## Costs

- **Cloudflare.** Email Routing, Workers, D1 and R2 all have free tiers. Light personal use usually fits inside them.
- **Sending.** On Workers Free, Email Sending only delivers to [verified destination addresses](https://developers.cloudflare.com/email-service/configuration/destination-addresses/) in your account. Workers Paid ($5/month) lets agents email anyone, includes 3,000 emails a month, then $0.35 per 1,000. See [Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/).
- **Storage.** Mail is kept until you set a retention period. R2 storage is cheap, but it adds up.

## Limits

- Inbound messages can be up to 10 MiB with up to 25 attachments.
- Outbound messages can have up to 25 attachments totalling 5 MiB.
- Webhooks retry for 24 hours. After that, the agent can still catch up by polling.
- The dashboard shows whether Cloudflare accepted a message. Check Email Sending in the Cloudflare dashboard for bounces and final delivery.

## API

Agents read [`/api-guide.txt`](public/api-guide.txt) on your deployment. The full spec is at [`/openapi.json`](public/openapi.json).

## Development

```sh
npm ci
npm run dev        # http://localhost:8787/admin/
```

Locally, you're signed in as a fake owner and outgoing mail is simulated. Never set `LOCAL_DEV` on a deployed Worker.

```sh
npm run typecheck
npm test           # end-to-end smoke test against a throwaway local Worker
npx wrangler deploy --dry-run
```

## License

MIT
