import { Hono, type Context } from "hono";
import {
  type Agent, type App, type Message, HttpError, MIB, address, agentView, decodeBase64, field, handlePattern,
  hash, invalid, messageView, nowSeconds, randomToken, readJson, settings,
} from "./model";
import { localDev, rateLimit, requireAgent, webhookSecret, webhookUrl } from "./security";
import { provisionAddress, routingConfigured } from "./routing";
import { getAttachment, getContent } from "./storage";
import { sendMail } from "./outbound";
import { testWebhook } from "./webhooks";

// Role addresses that mail providers, DMARC reports and abuse desks expect to reach a human.
const reservedHandles = new Set(["postmaster", "abuse", "hostmaster", "webmaster", "admin", "administrator", "root", "security", "noc", "mailer-daemon", "dmarc", "no-reply", "noreply"]);

export const enrollment = new Hono<App>();

enrollment.post("/", async (c) => {
  await rateLimit(c, c.env.ENROLL_LIMIT, c.req.header("cf-connecting-ip") ?? "unknown");
  const input = await readJson(c.req.raw);
  const code = field(input.code, "code", 64);
  if (!/^am_join_[\w-]{43}$/.test(code)) throw new HttpError(401, "invalid_setup_code", "Setup code is invalid or expired.");
  const handle = field(input.handle, "handle", 40).trim().toLowerCase();
  if (!handlePattern.test(handle) || handle.includes("..")) invalid("Choose a handle using lowercase letters, digits, dots, underscores or hyphens.");
  if (reservedHandles.has(handle)) throw new HttpError(409, "address_reserved", "That address is reserved for mail administration. Choose another handle.");
  const installation = await settings(c.env);
  if (!installation.domain) throw new HttpError(503, "domain_setup_required", "The owner must configure the mail domain.");
  const email = address(`${handle}@${installation.domain}`);
  if (!email || email.length > 90) invalid("The resulting address is too long for Cloudflare routing.");
  if (installation.routing_mode === "named" && !routingConfigured(c.env)) {
    throw new HttpError(503, "routing_setup_required", "The owner must configure Cloudflare routing automation.");
  }

  const id = "a_" + crypto.randomUUID();
  const token = randomToken("am_agent_");
  const now = nowSeconds();
  const codeHash = await hash(code);
  const ready = installation.routing_mode === "catchall";
  const [created] = await c.env.DB.batch<Agent>([
    c.env.DB.prepare(`
      INSERT INTO agents (id, label, address, token_hash, state, routing_status, created_at, updated_at)
      SELECT ?, invites.label, ?, ?, 'active', ?, ?, ? FROM invites, settings
      WHERE invites.token_hash = ? AND invites.consumed_at IS NULL AND invites.expires_at > ?
        AND settings.id = 1 AND settings.domain = ? AND settings.routing_mode = ?
      ON CONFLICT(address) DO NOTHING RETURNING *
    `).bind(id, email, await hash(token), ready ? "ready" : "pending", now, now, codeHash, now,
      installation.domain, installation.routing_mode),
    c.env.DB.prepare("UPDATE invites SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL AND EXISTS (SELECT 1 FROM agents WHERE id = ?)")
      .bind(now, codeHash, id),
  ]);

  const agent = created.results[0];
  if (!agent) {
    const invite = await c.env.DB.prepare("SELECT consumed_at FROM invites WHERE token_hash = ? AND expires_at > ?").bind(codeHash, now).first<{ consumed_at: number | null }>();
    if (!invite || invite.consumed_at !== null) throw new HttpError(401, "invalid_setup_code", "Setup code is invalid, used or expired.");
    const taken = await c.env.DB.prepare("SELECT id FROM agents WHERE address = ?").bind(email).first();
    throw new HttpError(409, taken ? "address_taken" : "setup_changed", taken ? "That address is already taken. Try another handle." : "Mail setup changed. Try enrollment again.");
  }

  if (!ready) c.executionCtx.waitUntil(provisionAddress(c.env, agent).catch(() => console.error("Could not provision a named address.")));
  return c.json({ agent: agentView(agent), token }, 201);
});

export const agentApi = new Hono<App>();
agentApi.use("*", requireAgent);

agentApi.get("/me", (c) => c.json({ agent: agentView(c.get("agent")) }));

agentApi.post("/routing/retry", async (c) => {
  const agent = c.get("agent");
  if (agent.routing_status !== "ready") await provisionAddress(c.env, agent);
  const current = (await c.env.DB.prepare("SELECT * FROM agents WHERE id = ?").bind(agent.id).first<Agent>())!;
  return c.json({ agent: agentView(current) });
});

agentApi.put("/webhook", async (c) => {
  const agent = c.get("agent");
  const input = await readJson(c.req.raw);
  const url = webhookUrl(field(input.url, "url", 2048), localDev(c.env, new URL(c.req.url)));
  const bearer = field(input.bearer, "bearer", 1024, false) || null;
  if (bearer && !/^[\x21-\x7e]+$/.test(bearer)) invalid("Webhook bearer credentials must contain only visible ASCII characters.");
  const secret = input.signingSecret === undefined ? webhookSecret() : field(input.signingSecret, "signingSecret", 60);
  if (!/^whsec_[A-Za-z0-9+/]{43}=$/.test(secret) || decodeBase64(secret.slice(6)).byteLength !== 32) {
    invalid("Use a Standard Webhooks secret with a whsec_ prefix and 32 base64-encoded bytes.");
  }
  const changed = await c.env.DB.prepare(`
    UPDATE agents SET webhook_url = ?, webhook_secret = ?, webhook_bearer = ?, updated_at = ?
    WHERE id = ? AND state = 'active' AND token_hash = ? RETURNING id
  `).bind(url, secret, bearer, nowSeconds(), agent.id, agent.token_hash).first();
  if (!changed) throw new HttpError(403, "agent_inactive", "This agent no longer has permission to update its webhook.");
  return c.json({ url, signingSecret: secret, authentication: bearer ? "signature_and_bearer" : "signature" });
});

agentApi.delete("/webhook", async (c) => {
  const agent = c.get("agent");
  const now = nowSeconds();
  await c.env.DB.batch([
    c.env.DB.prepare(`
      UPDATE agents SET webhook_url = NULL, webhook_secret = NULL, webhook_bearer = NULL, updated_at = ?
      WHERE id = ? AND state = 'active' AND token_hash = ?
    `).bind(now, agent.id, agent.token_hash),
    c.env.DB.prepare(`
      UPDATE webhook_jobs SET state = 'failed', updated_at = ?, last_error = 'Webhook disabled'
      WHERE agent_id = ? AND state = 'pending'
        AND EXISTS (SELECT 1 FROM agents WHERE id = ? AND token_hash = ? AND state = 'active' AND webhook_url IS NULL)
    `).bind(now, agent.id, agent.id, agent.token_hash),
  ]);
  return c.body(null, 204);
});

agentApi.post("/webhook/test", async (c) => {
  const agent = c.get("agent");
  if (!agent.webhook_url) throw new HttpError(409, "webhook_not_configured", "Register a webhook before testing it.");
  const result = await testWebhook(agent);
  return c.json({ delivered: !result.error, httpStatus: result.status, error: result.error });
});

agentApi.get("/messages", async (c) => {
  const rawCursor = c.req.query("after") ?? "0";
  const rawLimit = c.req.query("limit") ?? "50";
  const direction = c.req.query("direction");
  const tag = c.req.query("tag");
  const thread = c.req.query("threadId");
  const after = Number(rawCursor);
  const limit = Number(rawLimit);
  if (!/^\d+$/.test(rawCursor) || !Number.isSafeInteger(after)) invalid("after must be a nonnegative cursor.");
  if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid("limit must be from 1 to 100.");
  if (direction && direction !== "inbound" && direction !== "outbound") invalid("direction must be inbound or outbound.");
  if (tag !== undefined && (!tag || tag.length > 63 || /[\s\x00-\x1f\x7f]/.test(tag))) invalid("tag is invalid.");
  if (thread !== undefined && !/^m_[\w-]{1,64}$/.test(thread)) invalid("threadId is invalid.");

  const clauses = ["m.agent_id = ?", "o.seq > ?", "m.state NOT IN ('staging', 'purging')"];
  const parameters: (string | number)[] = [c.get("agent").id, after];
  if (direction) { clauses.push("m.direction = ?"); parameters.push(direction); }
  if (tag !== undefined) { clauses.push("m.tag = ? COLLATE NOCASE"); parameters.push(tag); }
  if (thread !== undefined) { clauses.push("m.thread_id = ?"); parameters.push(thread); }
  const { results } = await c.env.DB.prepare(`
    SELECT m.*, o.seq FROM mailbox_order o JOIN messages m ON m.id = o.message_id
    WHERE ${clauses.join(" AND ")} ORDER BY o.seq LIMIT ?
  `).bind(...parameters, limit + 1).all<Message & { seq: number }>();
  const page = results.slice(0, limit);
  return c.json({ messages: page.map(messageView), nextCursor: page.at(-1)?.seq ?? after, hasMore: results.length > limit });
});

async function ownMessage(c: Context<App>): Promise<Message> {
  const message = await c.env.DB.prepare("SELECT * FROM messages WHERE id = ? AND agent_id = ? AND state NOT IN ('staging', 'purging')")
    .bind(c.req.param("id"), c.get("agent").id).first<Message>();
  if (!message) throw new HttpError(404, "message_not_found", "Message not found.");
  return message;
}

agentApi.get("/messages/:id", async (c) => {
  const message = await ownMessage(c);
  const content = await getContent(c.env, message.id);
  return c.json({ ...messageView(message), content });
});

agentApi.get("/messages/:id/attachments/:index", async (c) => {
  const message = await ownMessage(c);
  const index = c.req.param("index");
  if (!/^\d+$/.test(index)) throw new HttpError(404, "attachment_not_found", "Attachment not found.");
  return getAttachment(c.env, message, Number(index));
});

async function send(c: Context<App>, parent?: Message) {
  const input = await readJson(c.req.raw, 10 * MIB);
  const result = await sendMail(c.env, c.get("agent"), input, c.req.header("idempotency-key") ?? "",
    localDev(c.env, new URL(c.req.url)), parent);
  const status = result.message.state === "sending" ? 202 : result.replayed ? 200 : 201;
  return c.json({ message: messageView(result.message), replayed: result.replayed }, status);
}

agentApi.post("/messages/send", (c) => send(c));
agentApi.post("/messages/:id/reply", async (c) => {
  const parent = await ownMessage(c);
  if (parent.direction !== "inbound") throw new HttpError(400, "inbound_required", "Reply to an inbound message or start a new message.");
  return send(c, parent);
});
