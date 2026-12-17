import { Hono } from "hono";
import {
  type Agent, type App, type Message, type Settings, DAY, HttpError, agentView, domainName, field, hash, invalid,
  messageView, nowSeconds, randomToken, readJson, settings,
} from "./model";
import { sendingConfigured } from "./outbound";
import { provisionAddress, routingConfigured } from "./routing";
import { localDev } from "./security";
import { getAttachment, getContent } from "./storage";

export const adminApi = new Hono<App>();

function retentionDays(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 3650) {
    invalid("Retention must be indefinite or between 1 and 3650 days.");
  }
  return value;
}

function settingsView(value: Settings) {
  return {
    domain: value.domain, routingMode: value.routing_mode, fallbackAgent: value.fallback_agent,
    retentionDays: value.retention_days,
  };
}

type Activity = Message & { label: string; webhook_state: string | null; attempts: number | null; last_http_status: number | null; last_error: string | null };

adminApi.get("/overview", async (c) => {
  const env = c.env;
  const [installation, agents, activity, stats] = await Promise.all([
    settings(env),
    env.DB.prepare("SELECT * FROM agents ORDER BY created_at DESC, address LIMIT 500").all<Agent>(),
    env.DB.prepare(`
      SELECT m.*, a.label, w.state AS webhook_state, w.attempts, w.last_http_status, w.last_error
      FROM messages m JOIN agents a ON a.id = m.agent_id LEFT JOIN webhook_jobs w ON w.id = m.id
      WHERE m.state NOT IN ('staging', 'purging') ORDER BY m.created_at DESC, m.id DESC LIMIT 100
    `).all<Activity>(),
    env.DB.prepare(`
      SELECT (SELECT COUNT(*) FROM agents WHERE state = 'active') AS agents,
        (SELECT COUNT(*) FROM messages WHERE direction = 'inbound' AND state = 'stored' AND created_at >= ?) AS received,
        (SELECT COUNT(*) FROM messages WHERE direction = 'outbound' AND state IN ('accepted', 'partial') AND created_at >= ?) AS sent,
        (SELECT COUNT(*) FROM webhook_jobs WHERE state = 'pending') AS pending,
        (SELECT COUNT(*) FROM webhook_jobs WHERE state = 'failed' AND updated_at >= ?) AS failed
    `).bind(nowSeconds() - DAY, nowSeconds() - DAY, nowSeconds() - DAY).first(),
  ]);

  const currentUrl = new URL(c.req.url);
  return c.json({
    owner: c.get("owner"),
    settings: settingsView(installation),
    setup: {
      apiOrigin: env.API_ORIGIN ? new URL(env.API_ORIGIN).origin : currentUrl.origin,
      repoUrl: env.APP_REPO_URL ?? null,
      sending: sendingConfigured(env, localDev(env, currentUrl)),
      namedRouting: routingConfigured(env),
      local: localDev(env, currentUrl),
    },
    stats,
    agents: agents.results.map(agentView),
    activity: activity.results.map((entry) => ({
      ...messageView(entry), agentLabel: entry.label, webhookState: entry.webhook_state,
      webhookAttempts: entry.attempts, webhookStatus: entry.last_http_status, webhookError: entry.last_error,
    })),
  });
});

adminApi.post("/invites", async (c) => {
  const input = await readJson(c.req.raw);
  const label = field(input.label, "label", 80).trim();
  const installation = await settings(c.env);
  if (!installation.domain) throw new HttpError(409, "domain_setup_required", "Configure a mail domain before creating invitations.");
  const count = input.count ?? 1;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > 10) invalid("Create between 1 and 10 invitations.");
  const expiresAt = nowSeconds() + 3600;
  const invites = Array.from({ length: count }, (_, index) => ({
    code: randomToken("am_join_"), label: count === 1 ? label : `${label} ${index + 1}`, expiresAt,
  }));
  const statements = await Promise.all(invites.map(async (invite) => c.env.DB.prepare("INSERT INTO invites (token_hash, label, expires_at) VALUES (?, ?, ?)")
    .bind(await hash(invite.code), invite.label, expiresAt)));
  await c.env.DB.batch(statements);
  return c.json({ invites }, 201);
});

adminApi.get("/retention-preview", async (c) => {
  const days = retentionDays(Number(c.req.query("days")));
  const cutoff = nowSeconds() - days! * DAY;
  const count = await c.env.DB.prepare("SELECT COUNT(*) AS count FROM messages WHERE created_at < ? AND state NOT IN ('staging', 'sending', 'purging')")
    .bind(cutoff).first<number>("count");
  return c.json({ count: count ?? 0 });
});

adminApi.patch("/settings", async (c) => {
  const input = await readJson(c.req.raw);
  const existing = await settings(c.env);
  const domain = input.domain === undefined ? existing.domain : domainName(field(input.domain, "domain", 80));
  if (input.domain !== undefined && !domain) invalid("Enter a domain such as example.com without a protocol or path.");
  const mode = input.routingMode ?? existing.routing_mode;
  if (mode !== "named" && mode !== "catchall") invalid("routingMode must be named or catchall.");
  const retention = input.retentionDays === undefined ? existing.retention_days : retentionDays(input.retentionDays);
  const requestedFallback = input.fallbackAgent === undefined ? existing.fallback_agent : input.fallbackAgent;
  const fallback = mode === "named" ? null : requestedFallback;
  if (fallback !== null && (typeof fallback !== "string" || !/^a_[\w-]{36}$/.test(fallback))) invalid("Select a valid fallback agent.");
  if (mode === "named" && !routingConfigured(c.env) && (mode !== existing.routing_mode || domain !== existing.domain)) {
    throw new HttpError(409, "routing_setup_required", "Named routes require CF_ROUTING_TOKEN, CF_ZONE_ID and CF_WORKER_NAME.");
  }

  const updated = await c.env.DB.prepare(`
    UPDATE settings SET domain = ?, routing_mode = ?, retention_days = ?, fallback_agent = ?
    WHERE id = 1 AND domain IS ? AND routing_mode = ? AND retention_days IS ? AND fallback_agent IS ?
      AND (NOT EXISTS (SELECT 1 FROM agents) OR (domain IS ? AND routing_mode = ?))
      AND (? IS NULL OR EXISTS (SELECT 1 FROM agents WHERE id = ? AND state <> 'revoked'))
    RETURNING *
  `).bind(domain, mode, retention, fallback, existing.domain, existing.routing_mode, existing.retention_days,
    existing.fallback_agent, domain, mode, fallback, fallback).first<Settings>();
  if (!updated) throw new HttpError(409, "settings_conflict", "Refresh the dashboard and check the fallback agent. The mail domain and routing mode are fixed after an address is claimed.");
  return c.json({ settings: settingsView(updated) });
});

adminApi.patch("/agents/:id", async (c) => {
  const input = await readJson(c.req.raw);
  const agent = await c.env.DB.prepare("SELECT * FROM agents WHERE id = ?").bind(c.req.param("id")).first<Agent>();
  if (!agent) throw new HttpError(404, "agent_not_found", "Agent not found.");
  if (agent.state === "revoked") throw new HttpError(409, "agent_revoked", "This agent's access has been revoked.");
  const state = input.state ?? agent.state;
  if (state !== "active" && state !== "paused" && state !== "revoked") invalid("state must be active, paused or revoked.");
  const routeTo = input.routeTo === undefined ? agent.route_to : input.routeTo;
  if (routeTo !== null && (typeof routeTo !== "string" || !/^a_[\w-]{36}$/.test(routeTo) || routeTo === agent.id)) {
    invalid("Choose another agent or reset the route to this mailbox.");
  }
  const now = nowSeconds();

  const [updated] = await c.env.DB.batch<Agent>([
    c.env.DB.prepare(`
      UPDATE agents SET state = ?, route_to = ?, updated_at = ?,
        token_hash = CASE WHEN ? = 'revoked' THEN NULL ELSE token_hash END,
        webhook_url = CASE WHEN ? = 'revoked' THEN NULL ELSE webhook_url END,
        webhook_secret = CASE WHEN ? = 'revoked' THEN NULL ELSE webhook_secret END,
        webhook_bearer = CASE WHEN ? = 'revoked' THEN NULL ELSE webhook_bearer END
      WHERE id = ? AND state = ? AND route_to IS ? AND (? IS NULL OR EXISTS (SELECT 1 FROM agents WHERE id = ? AND state <> 'revoked'))
      RETURNING *
    `).bind(state, routeTo, now, state, state, state, state, agent.id, agent.state, agent.route_to, routeTo, routeTo),
    c.env.DB.prepare(`
      UPDATE settings SET fallback_agent = NULL WHERE fallback_agent = ? AND EXISTS (SELECT 1 FROM agents WHERE id = ? AND state = 'revoked')
    `).bind(agent.id, agent.id),
    c.env.DB.prepare(`
      UPDATE webhook_jobs SET state = 'failed', updated_at = ?, last_error = 'Agent access revoked'
      WHERE agent_id = ? AND state = 'pending' AND EXISTS (SELECT 1 FROM agents WHERE id = ? AND state = 'revoked')
    `).bind(now, agent.id, agent.id),
  ]);
  if (!updated.results.length) throw new HttpError(409, "route_conflict", "The agent or route changed. Refresh the dashboard and try again.");
  return c.json({ agent: agentView(updated.results[0]) });
});

adminApi.post("/agents/:id/routing/retry", async (c) => {
  const agent = await c.env.DB.prepare("SELECT * FROM agents WHERE id = ? AND state <> 'revoked'").bind(c.req.param("id")).first<Agent>();
  if (!agent) throw new HttpError(404, "agent_not_found", "Active address not found.");
  if (agent.routing_status !== "ready") await provisionAddress(c.env, agent);
  const updated = (await c.env.DB.prepare("SELECT * FROM agents WHERE id = ?").bind(agent.id).first<Agent>())!;
  return c.json({ agent: agentView(updated) });
});

async function ownerMessage(env: App["Bindings"], id: string): Promise<Message> {
  const message = await env.DB.prepare("SELECT * FROM messages WHERE id = ? AND state NOT IN ('staging', 'purging')").bind(id).first<Message>();
  if (!message) throw new HttpError(404, "message_not_found", "Message not found.");
  return message;
}

adminApi.get("/messages/:id", async (c) => {
  const message = await ownerMessage(c.env, c.req.param("id"));
  const content = await getContent(c.env, message.id);
  return c.json({
    message: messageView(message),
    content: content ? { text: content.text, hasHtml: !!content.html?.trim(), attachments: content.attachments } : null,
  });
});

// Email HTML is untrusted. It is served on its own response with a sandbox policy: no scripts, no
// same-origin access, no network loads (remote images are tracking pixels), and only frameable by the dashboard.
adminApi.get("/messages/:id/html", async (c) => {
  const message = await ownerMessage(c.env, c.req.param("id"));
  const html = (await getContent(c.env, message.id))?.html;
  if (!html) throw new HttpError(404, "html_not_found", "This message has no HTML body.");
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    },
  });
});

adminApi.get("/messages/:id/attachments/:index", async (c) => {
  const message = await ownerMessage(c.env, c.req.param("id"));
  const index = c.req.param("index");
  if (!/^\d+$/.test(index)) throw new HttpError(404, "attachment_not_found", "Attachment not found.");
  return getAttachment(c.env, message, Number(index));
});
