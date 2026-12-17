import { type Agent, type Env, type Message, DAY, nowSeconds } from "./model";
import { signedHeaders } from "./security";

type HookAgent = Pick<Agent, "id" | "address" | "webhook_url" | "webhook_secret" | "webhook_bearer">;
type HookJob = { id: string; agent_id: string; attempts: number; expires_at: number };
const delays = [60, 300, 1800, 7200];

export function enqueue(env: Env, id: string, agentId: string, now: number): D1PreparedStatement {
  return env.DB.prepare(`
    INSERT OR IGNORE INTO webhook_jobs (id, agent_id, state, due_at, expires_at, updated_at)
    SELECT ?, id, 'pending', ?, ?, ? FROM agents
    WHERE id = ? AND webhook_url IS NOT NULL AND state <> 'revoked'
      AND EXISTS (SELECT 1 FROM messages WHERE id = ? AND state = 'stored')
  `).bind(id, now, now + DAY, now, agentId, id);
}

async function postEvent(agent: HookAgent, id: string, data: object): Promise<{ status: number | null; error: string | null }> {
  if (!agent.webhook_url || !agent.webhook_secret) return { status: null, error: "Webhook is disabled" };
  const body = JSON.stringify(data);
  const headers = await signedHeaders(agent.webhook_secret, id, body);
  if (agent.webhook_bearer) headers.set("Authorization", `Bearer ${agent.webhook_bearer}`);
  try {
    const response = await fetch(agent.webhook_url, {
      method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(7000),
    });
    if (response.body) await response.body.cancel().catch(() => undefined);
    return { status: response.status, error: response.ok ? null : `Endpoint returned HTTP ${response.status}` };
  } catch {
    return { status: null, error: "Endpoint could not be reached" };
  }
}

export function testWebhook(agent: HookAgent) {
  const id = "test_" + crypto.randomUUID();
  return postEvent(agent, id, {
    id, type: "webhook.test", agentId: agent.id, address: agent.address,
    text: "Agent Mail webhook test.", occurredAt: nowSeconds(),
  });
}

export async function deliverWebhook(env: Env, id: string): Promise<void> {
  const now = nowSeconds();
  const job = await env.DB.prepare(`
    UPDATE webhook_jobs SET attempts = attempts + 1, lease_until = ?, updated_at = ?
    WHERE id = ? AND state = 'pending' AND due_at <= ? AND expires_at > ?
      AND (lease_until IS NULL OR lease_until <= ?)
      AND EXISTS (SELECT 1 FROM agents WHERE id = webhook_jobs.agent_id AND state = 'active')
    RETURNING id, agent_id, attempts, expires_at
  `).bind(now + 60, now, id, now, now, now).first<HookJob>();
  if (!job) return;
  const [agent, message] = await Promise.all([
    env.DB.prepare("SELECT id, address, webhook_url, webhook_secret, webhook_bearer FROM agents WHERE id = ? AND state = 'active'").bind(job.agent_id).first<HookAgent>(),
    env.DB.prepare("SELECT * FROM messages WHERE id = ? AND state = 'stored'").bind(id).first<Message>(),
  ]);
  if (!message) return;

  const eventId = "evt_" + id;
  const result = agent ? await postEvent(agent, eventId, {
    id: eventId, type: "message.received", occurredAt: message.created_at, agentId: job.agent_id,
    messageId: message.id, recipient: message.recipient, tag: message.tag,
    text: `Agent Mail received an email. Fetch message ${message.id} using the Agent Mail API.`,
  }) : { status: null, error: "Agent is paused or revoked" };

  const finished = nowSeconds();
  const due = finished + (delays[job.attempts - 1] ?? delays[delays.length - 1]);
  const state = !result.error ? "delivered" : due >= job.expires_at ? "failed" : "pending";
  await env.DB.prepare(`
    UPDATE webhook_jobs SET state = ?, due_at = ?, updated_at = ?, lease_until = NULL, last_http_status = ?, last_error = ?
    WHERE id = ? AND attempts = ? AND state = 'pending'
  `).bind(state, due, finished, result.status, result.error, id, job.attempts).run();
}

export async function retryWebhooks(env: Env): Promise<void> {
  const now = nowSeconds();
  const { results } = await env.DB.prepare(`
    SELECT j.id FROM webhook_jobs j JOIN agents a ON a.id = j.agent_id
    WHERE j.state = 'pending' AND j.due_at <= ? AND j.expires_at > ?
      AND (j.lease_until IS NULL OR j.lease_until <= ?) AND a.state = 'active'
    ORDER BY j.due_at LIMIT 12
  `).bind(now, now, now).all<{ id: string }>();
  for (let i = 0; i < results.length; i += 4) {
    const attempts = await Promise.allSettled(results.slice(i, i + 4).map((job) => deliverWebhook(env, job.id)));
    if (attempts.some((attempt) => attempt.status === "rejected")) console.error("One or more webhook attempts could not be recorded.");
  }
}
