import { type Agent, type Env, type Settings, address, nowSeconds, settings } from "./model";

export function routingConfigured(env: Env): boolean {
  return !!(env.CF_ROUTING_TOKEN && env.CF_ZONE_ID && env.CF_WORKER_NAME);
}

interface Rule {
  enabled?: boolean;
  matchers: { type: string; value?: string }[];
  actions: { type: string; value: string[] }[];
}

export async function provisionAddress(env: Env, agent: Pick<Agent, "id" | "address">): Promise<void> {
  const installation = await settings(env);
  if (installation.routing_mode !== "named") return;
  const now = nowSeconds();
  const lease = now + 90;
  const claimed = await env.DB.prepare(`
    UPDATE agents SET routing_lease = ?, routing_status = 'pending', updated_at = ?
    WHERE id = ? AND state = 'active' AND routing_status <> 'ready'
      AND (routing_lease IS NULL OR routing_lease <= ?) RETURNING id
  `).bind(lease, now, agent.id, now).first();
  if (!claimed) return;

  let error: string | null = null;
  try {
    await ensureRule(env, agent.address);
  } catch (reason) {
    error = reason instanceof Error ? reason.message : "Routing rule could not be created.";
  }
  await env.DB.prepare("UPDATE agents SET routing_status = ?, routing_error = ?, updated_at = ?, routing_lease = NULL WHERE id = ? AND routing_lease = ? AND state <> 'revoked'")
    .bind(error ? "error" : "ready", error, nowSeconds(), agent.id, lease).run();
}

async function ensureRule(env: Env, email: string): Promise<void> {
  if (!routingConfigured(env)) throw new Error("Set CF_ROUTING_TOKEN, CF_ZONE_ID and CF_WORKER_NAME.");
  const url = new URL(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(env.CF_ZONE_ID!)}/email/routing/rules`);
  const headers = { Authorization: `Bearer ${env.CF_ROUTING_TOKEN}`, "Content-Type": "application/json" };
  const makeRequest = (url: URL, init: RequestInit = {}) => fetch(url, {
    ...init, headers, redirect: "error", signal: AbortSignal.timeout(8000),
  });
  const action = { type: "worker", value: [env.CF_WORKER_NAME!] };
  const create = await makeRequest(url, {
    method: "POST",
    body: JSON.stringify({ enabled: true, name: `Agent Mail · ${email}`, matchers: [{ type: "literal", field: "to", value: email }], actions: [action] }),
  });
  const outcome = await create.json<{ success: boolean; errors?: { code: number }[] }>().catch(() => null);
  if (create.ok && outcome?.success) return;
  if (create.status === 401 || create.status === 403) throw new Error("Cloudflare denied the routing token. Check its Email Routing Rules Write permission and zone.");

  // A previous attempt can create the rule even if its response never arrived.
  for (let page = 1; page <= 4; page++) {
    url.search = new URLSearchParams({ page: String(page), per_page: "50" }).toString();
    const current = await makeRequest(url);
    const data = await current.json<{ result?: Rule[]; result_info?: { total_pages: number } }>().catch(() => null);
    if (!current.ok || !data?.result) break;
    const existing = data.result.find((rule) => rule.matchers.some((matcher) => matcher.type === "literal" && matcher.value?.toLowerCase() === email));
    if (existing) {
      if (existing.enabled && existing.actions.some((item) => item.type === "worker" && item.value.includes(env.CF_WORKER_NAME!))) return;
      throw new Error("This address already has a different Cloudflare routing rule.");
    }
    if (page >= (data.result_info?.total_pages ?? 1)) break;
  }
  const code = outcome?.errors?.[0]?.code;
  throw new Error(`Cloudflare could not create the routing rule (HTTP ${create.status}${code ? `, code ${code}` : ""}). Check Email Routing and the Worker name.`);
}

export async function resolveRecipient(env: Env, installation: Settings, to: string) {
  const recipient = address(to);
  if (!recipient || !installation.domain) return null;
  const [local, domain] = recipient.split("@");
  if (domain !== installation.domain) return null;
  const plus = local.indexOf("+");
  const base = (plus === -1 ? local : local.slice(0, plus)).toLowerCase() + "@" + domain;
  const rawTag = plus === -1 ? "" : local.slice(plus + 1);
  const tag = rawTag || null;

  const route = await env.DB.prepare(`
    SELECT source.state AS source_state, target.* FROM agents source
    JOIN agents target ON target.id = COALESCE(source.route_to, source.id)
    WHERE source.address = ?
  `).bind(base).first<Agent & { source_state: Agent["state"] }>();
  if (route) {
    return route.source_state !== "revoked" && route.state !== "revoked" ? { agent: route, recipient, tag } : null;
  }

  if (installation.routing_mode !== "catchall" || !installation.fallback_agent) return null;
  const fallback = await env.DB.prepare("SELECT * FROM agents WHERE id = ? AND state <> 'revoked'")
    .bind(installation.fallback_agent).first<Agent>();
  return fallback ? { agent: fallback, recipient, tag } : null;
}
