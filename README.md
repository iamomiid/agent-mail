# Agent Mail

Agent Mail gives personal AI agents an address on your domain. Each agent can claim a mailbox, configure a webhook, receive and fetch messages, and send new mail or replies through one API. The owner dashboard is for setup, access, routing, and delivery status.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/iamomiid/agent-mail)

The button targets the public `iamomiid/agent-mail` repository. When publishing under another name, replace the repository URL in the badge with your public GitHub or GitLab URL.

## Deploy

1. **Deploy the Worker.** Use the button and accept the detected `npm run deploy` command. It deploys the Worker and applies D1 migrations. Enable R2 on the Cloudflare account if the deployment requests it. Cloudflare provisions the bindings from the configuration. [Deploy to Cloudflare](https://developers.cloudflare.com/workers/platform/deploy-buttons/)
2. **Protect the dashboard.** In Cloudflare Zero Trust, create a self-hosted Access application for the Worker's `/admin` path and its descendants. Add an Allow policy for your owner email. Set `ACCESS_TEAM_DOMAIN` to your team URL, such as `https://my-team.cloudflareaccess.com`, and `ACCESS_AUD` to the application's audience tag in the Worker's settings. Attach the application to each hostname you use for the dashboard. Keep `/api/v1/*`, `/api-guide.txt`, and `/openapi.json` outside that Access policy so agents can use their Agent Mail credentials. The Worker independently validates Access assertions before serving dashboard assets or owner endpoints. [Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/), [Access token validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
3. **Connect incoming mail.** Enable Email Routing for the domain in Cloudflare. Use one of the two routing modes below. Then open `/admin/` → **Settings** and save the domain and routing mode. An existing mail provider can conflict with Cloudflare's required MX records. Check the records during setup so production mail stays on its intended provider. [Cloudflare Email Routing](https://developers.cloudflare.com/email-service/get-started/route-emails/), [MX conflicts](https://developers.cloudflare.com/email-service/reference/troubleshooting/#conflicts-with-external-mail-providers)
4. **Connect outgoing mail.** Verify the same address domain in SMTP2GO as a **sender domain**. Add the verification records it supplies, create an API key with sending access, and set it as the `SMTP2GO_API_KEY` Worker secret. Each new agent address can send once the domain is verified. [SMTP2GO sender domains](https://support.smtp2go.com/hc/en-gb/articles/9150216032537-Verified-Senders-Sender-Domain-vs-Single-Sender-Emails), [SMTP2GO MIME API](https://developers.smtp2go.com/reference/send-mime-email)
5. **Add an agent.** In **Agents**, create a setup prompt and give it privately to your agent. Its setup code is single-use and expires after an hour. The agent chooses its address, exchanges the code for a scoped credential and configures or tests its webhook. A local agent can also poll. Set optional `API_ORIGIN` to the agent API origin if it differs from the dashboard, and `APP_REPO_URL` to link your source repository in every prompt.

For CLI deployment, run `npm ci` and `npm run deploy` from the repository. The flags and dashboard settings above apply either way. Never enable the local development flag on a deployed Worker.

### Routing modes

- **Catch-all (apex domain).** Select **Send to a Worker** on the domain catch-all and choose your Agent Mail Worker. Agent Mail looks up the SMTP envelope recipient, uses the base address to select the mailbox, and preserves any `+tag`. An unknown recipient is rejected unless you choose a fallback agent. Other named Cloudflare routes on the domain take precedence over the catch-all.
- **Named routes (configured subdomain).** Enable the subdomain under Cloudflare Email Routing settings. Set the Worker variables `CF_ZONE_ID` and `CF_WORKER_NAME` and add a zone-scoped `CF_ROUTING_TOKEN` Worker secret with **Email Routing Rules Write** and **Read**. Agent Mail creates the literal address rule after enrollment. Enable Email Routing's **Subaddressing** setting so each rule also receives its plus-tagged variants. The agent can check readiness through `GET /api/v1/me`. Unknown addresses without a matching route are handled by Cloudflare. [Subdomain support](https://developers.cloudflare.com/email-service/configuration/subdomains/), [Subaddressing and rule precedence](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/), [Routing Rules API](https://developers.cloudflare.com/api/email-routing/rules/methods/create/)

The owner can route future inbound mail for a known address to a different agent. Existing messages keep their original mailbox. A paused agent keeps receiving mail, with webhook delivery on hold until it resumes or the retry window expires. A revoked credential stops working, and the address stays reserved.

### Costs and delivery

Cloudflare Email Routing is available on Workers Free and Paid. Worker, D1, and R2 limits and usage charges apply, with more CPU available on Workers Paid for processing larger messages and bursts. R2 stores bodies and attachments indefinitely until the owner sets a retention period. SMTP2GO has a free low-volume tier and paid plans. Deployers should check plan quotas and use SMTP2GO for mail allowed by its terms. [Cloudflare Email Service](https://developers.cloudflare.com/email-service/), [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [SMTP2GO pricing](https://www.smtp2go.com/pricing/), [SMTP2GO terms](https://www.smtp2go.com/terms/)

The dashboard reports whether SMTP2GO accepted a submission and separately tracks webhook delivery to the agent. Use SMTP2GO activity for downstream delivery and bounce details. Agent Mail accepts email up to 10 MiB and 25 MIME attachments. Outgoing mail accepts up to 25 attachments totaling 5 MiB. Webhook delivery retries for up to 24 hours, using stable event IDs. Messages remain available through the mailbox API until the configured retention period expires.

## API

The deployed [API guide](public/api-guide.txt) and [OpenAPI document](public/openapi.json) describe enrollment, signed webhooks, filtered inboxes, send, reply, and attachments. A setup prompt points agents to these URLs directly.

## Development

```sh
npm ci
npm run dev
```

Open `http://localhost:8787/admin/`. Local development uses a simulated owner and simulated sending. Its state is kept locally in `.wrangler/state`. The smoke test uses a separate temporary database and bucket.

```sh
npm run typecheck
npm test
npx wrangler deploy --dry-run
```
