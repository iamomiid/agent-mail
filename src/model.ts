export interface Env {
  DB: D1Database;
  MAIL: R2Bucket;
  ASSETS: Fetcher;
  ENROLL_LIMIT: RateLimit;
  AGENT_LIMIT: RateLimit;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  API_ORIGIN?: string;
  APP_REPO_URL?: string;
  SMTP2GO_API_KEY?: string;
  CF_ROUTING_TOKEN?: string;
  CF_ZONE_ID?: string;
  CF_WORKER_NAME?: string;
  LOCAL_DEV?: string;
}

export type AgentState = "active" | "paused" | "revoked";
export type RoutingStatus = "ready" | "pending" | "error";
export type MessageState = "staging" | "stored" | "sending" | "accepted" | "partial" | "failed" | "uncertain" | "purging";

export interface Settings {
  domain: string | null;
  routing_mode: "catchall" | "named";
  fallback_agent: string | null;
  retention_days: number | null;
}

export interface Agent {
  id: string;
  label: string;
  address: string;
  token_hash: string | null;
  state: AgentState;
  route_to: string | null;
  routing_status: RoutingStatus;
  routing_error: string | null;
  webhook_url: string | null;
  webhook_secret: string | null;
  webhook_bearer: string | null;
  created_at: number;
  updated_at: number;
}

export interface Message {
  id: string;
  agent_id: string;
  direction: "inbound" | "outbound";
  state: MessageState;
  sender: string;
  recipient: string;
  tag: string | null;
  subject: string;
  header_id: string | null;
  thread_id: string;
  reply_to: string | null;
  reply_parent: string | null;
  references_json: string;
  attachment_count: number;
  size: number;
  provider_id: string | null;
  error: string | null;
  created_at: number;
}

export interface Attachment {
  index: number;
  name: string;
  type: string;
  size: number;
}

export interface Content {
  text: string;
  html: string | null;
  attachments: Attachment[];
}

export type App = { Bindings: Env; Variables: { agent: Agent; owner: string } };

export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export const DAY = 86_400;
export const MIB = 1024 * 1024;
export const MAX_INBOUND = 10 * MIB;
export const MAX_ATTACHMENTS = 5 * MIB;
export const MAX_ATTACH_COUNT = 25;
export const nowSeconds = () => Math.floor(Date.now() / 1000);

export function invalid(message: string): never {
  throw new HttpError(400, "invalid_request", message);
}

export async function settings(env: Env): Promise<Settings> {
  const row = await env.DB.prepare("SELECT domain, routing_mode, fallback_agent, retention_days FROM settings WHERE id = 1").first<Settings>();
  if (!row) throw new HttpError(503, "setup_required", "Apply the Agent Mail database migrations.");
  return row;
}

export function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("Expected a JSON object.");
  return value as Record<string, unknown>;
}

export async function readJson(request: Request, limit = 16_384): Promise<Record<string, unknown>> {
  if (Number(request.headers.get("content-length")) > limit) {
    throw new HttpError(413, "body_too_large", "Request body exceeds the allowed size.");
  }
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json") || !request.body) {
    throw new HttpError(415, "expected_json", "Send an application/json request body.");
  }

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let length = 0;
  let input = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new HttpError(413, "body_too_large", "Request body exceeds the allowed size.");
      }
      input += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return asObject(JSON.parse(input + decoder.decode()));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    invalid("Malformed JSON.");
  }
}

export function field(value: unknown, name: string, limit: number, required = true): string {
  if (value === undefined && !required) return "";
  if (typeof value !== "string" || value.length > limit || (required && !value.trim())) {
    invalid(`${name} must be a ${required ? "nonempty " : ""}string of at most ${limit} characters.`);
  }
  return value;
}

export function headerText(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
}

const domainPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const localPattern = /^[a-z0-9!#$%&'*+\-/=?^_`{|}~]+(?:\.[a-z0-9!#$%&'*+\-/=?^_`{|}~]+)*$/i;
export const handlePattern = /^[a-z0-9](?:[a-z0-9._-]{0,38}[a-z0-9])?$/;

export function domainName(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  return domainPattern.test(normalized) && !/^\d+$/.test(normalized.split(".").at(-1)!) ? normalized : null;
}

export function address(value: string): string | null {
  const trimmed = value.trim();
  const [local, domain, extra] = trimmed.split("@");
  if (trimmed.length > 254 || !local || local.length > 64 || !domain || extra !== undefined) return null;
  const normalized = domainName(domain);
  return localPattern.test(local) && normalized ? `${local}@${normalized}` : null;
}

export function messageIds(input: string): string[] {
  return [...input.matchAll(/<[^<>\x00-\x20\x7f]{1,253}>/g)].map((match) => match[0]).slice(-25);
}

export function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  } catch {
    invalid("An attachment contains invalid base64 data.");
  }
}

export function randomToken(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return prefix + base64(bytes).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

export async function hash(value: string | ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", typeof value === "string" ? new TextEncoder().encode(value) : value);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function agentView(agent: Agent) {
  return {
    id: agent.id, label: agent.label, address: agent.address, state: agent.state,
    routeTo: agent.route_to, routingStatus: agent.routing_status, routingError: agent.routing_error,
    webhookUrl: agent.webhook_url, createdAt: agent.created_at,
  };
}

export function messageView(message: Message) {
  return {
    id: message.id, agentId: message.agent_id, direction: message.direction, state: message.state,
    from: message.sender, to: message.recipient, tag: message.tag, subject: message.subject,
    messageId: message.header_id, threadId: message.thread_id, replyTo: message.reply_to,
    inReplyTo: message.reply_parent, references: JSON.parse(message.references_json) as string[],
    attachmentCount: message.attachment_count, bytes: message.size, providerId: message.provider_id,
    error: message.error, createdAt: message.created_at,
  };
}
