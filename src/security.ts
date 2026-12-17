import type { Context, MiddlewareHandler } from "hono";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { type App, type Agent, type Env, HttpError, decodeBase64, base64, hash, nowSeconds } from "./model";

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const encoder = new TextEncoder();

export function localDev(env: Env, url: URL): boolean {
  return env.LOCAL_DEV === "1" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export const requireOwner: MiddlewareHandler<App> = async (c, next) => {
  const url = new URL(c.req.url);
  if (!["GET", "HEAD"].includes(c.req.method) && c.req.header("origin") !== url.origin) {
    throw new HttpError(403, "invalid_origin", "Open the dashboard to change settings.");
  }

  if (localDev(c.env, url)) {
    c.set("owner", "owner@local.test");
    return next();
  }

  const issuer = c.env.ACCESS_TEAM_DOMAIN?.replace(/\/$/, "");
  const audience = c.env.ACCESS_AUD;
  if (!issuer || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/i.test(issuer) || !audience) {
    throw new HttpError(503, "access_setup_required", "Set ACCESS_TEAM_DOMAIN and ACCESS_AUD for the dashboard's Cloudflare Access application.");
  }

  const token = c.req.header("cf-access-jwt-assertion");
  if (!token) throw new HttpError(401, "access_required", "Sign in through the Cloudflare Access application for /admin.");
  let keySet = keySets.get(issuer);
  if (!keySet) {
    keySet = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
    keySets.set(issuer, keySet);
  }

  try {
    const { payload } = await jwtVerify(token, keySet, {
      issuer, audience, algorithms: ["RS256"], requiredClaims: ["exp", "sub", "email"],
    });
    if (typeof payload.email !== "string" || !payload.email) throw new Error("Missing user identity");
    c.set("owner", payload.email);
  } catch {
    throw new HttpError(401, "invalid_access_session", "The Cloudflare Access session could not be verified.");
  }
  return next();
};

export const requireAgent: MiddlewareHandler<App> = async (c, next) => {
  const bearer = c.req.header("authorization")?.match(/^Bearer (am_agent_[\w-]{43})$/i)?.[1];
  if (!bearer) throw new HttpError(401, "agent_token_required", "Send a valid agent token as a Bearer credential.");
  const agent = await c.env.DB.prepare("SELECT * FROM agents WHERE token_hash = ?").bind(await hash(bearer)).first<Agent>();
  if (!agent) throw new HttpError(401, "invalid_agent_token", "Agent token is invalid or has been revoked.");
  if (agent.state !== "active") throw new HttpError(403, "agent_paused", "This agent is paused.");
  await rateLimit(c, c.env.AGENT_LIMIT, agent.id);
  c.set("agent", agent);
  return next();
};

export async function rateLimit(c: Context<App>, binding: RateLimit, key: string): Promise<void> {
  if (localDev(c.env, new URL(c.req.url))) return;
  if (!(await binding.limit({ key })).success) {
    c.header("Retry-After", "60");
    throw new HttpError(429, "rate_limit", "Too many requests. Try again in a minute.");
  }
}

export function webhookUrl(value: string, local = false): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new HttpError(400, "invalid_webhook", "Enter a valid HTTPS webhook URL."); }
  const localTarget = local && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const publicTarget = url.protocol === "https:" && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(url.hostname)
    && !/^\d+(?:\.\d+)+$/.test(url.hostname) && !url.hostname.endsWith(".localhost");
  if ((!publicTarget && !localTarget) || url.username || url.password || url.hash) {
    throw new HttpError(400, "invalid_webhook", "Use a public HTTPS URL without embedded credentials or a fragment.");
  }
  return url.href;
}

export function webhookSecret(): string {
  return "whsec_" + base64(crypto.getRandomValues(new Uint8Array(32)));
}

export async function signedHeaders(secret: string, id: string, body: string): Promise<Headers> {
  const timestamp = String(nowSeconds());
  const key = await crypto.subtle.importKey("raw", decodeBase64(secret.slice(6)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${id}.${timestamp}.${body}`));
  return new Headers({
    "Content-Type": "application/json",
    "Webhook-Id": id,
    "Webhook-Timestamp": timestamp,
    "Webhook-Signature": `v1,${base64(new Uint8Array(signature))}`,
  });
}
