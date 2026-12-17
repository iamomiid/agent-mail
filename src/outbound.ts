import { Buffer } from "node:buffer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import {
  type Agent, type Env, type Message, type MessageState, HttpError, MAX_ATTACH_COUNT, MAX_ATTACHMENTS,
  address, asObject, base64, decodeBase64, field, hash, headerText, invalid, nowSeconds,
} from "./model";
import { type MailFile, fileName, fileType, putContent } from "./storage";

interface Delivery {
  state: Extract<MessageState, "accepted" | "partial" | "failed" | "uncertain">;
  providerId: string | null;
  error: string | null;
}

type SendRecord = Message & { request_hash: string };

export function sendingConfigured(env: Env, dev: boolean): boolean {
  return dev || !!env.SMTP2GO_API_KEY;
}

function recipients(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value];
  if (!list.length || list.length > 20) invalid("Provide between 1 and 20 recipient addresses.");
  return [...new Set(list.map((item) => {
    const parsed = address(field(item, "recipient", 254));
    if (!parsed) invalid("Recipients must be valid email addresses.");
    return parsed;
  }))];
}

function parseFiles(value: unknown): MailFile[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ATTACH_COUNT) invalid("Provide up to 25 attachments.");
  let total = 0;
  return value.map((item, index) => {
    const entry = asObject(item);
    if (typeof entry.base64 !== "string") invalid("Provide base64 attachment content.");
    const bytes = decodeBase64(field(entry.base64, "attachment.base64", Math.ceil(MAX_ATTACHMENTS / 3) * 4, false));
    total += bytes.byteLength;
    if (total > MAX_ATTACHMENTS) throw new HttpError(413, "attachments_too_large", "Attachments exceed 5 MiB combined.");
    const meta = {
      index, name: fileName(field(entry.name, "attachment.name", 180)),
      type: fileType(field(entry.type, "attachment.type", 100, false)), size: bytes.byteLength,
    };
    return { meta, bytes };
  });
}

async function submit(env: Env, mime: string, dev: boolean): Promise<Delivery> {
  if (dev) return { state: "accepted", providerId: "simulated-local", error: null };
  const unknown: Delivery = {
    state: "uncertain", providerId: null,
    error: "SMTP2GO did not confirm the result. Check the provider before resending.",
  };
  try {
    const response = await fetch("https://api.smtp2go.com/v3/email/mime", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/json", "X-Smtp2go-Api-Key": env.SMTP2GO_API_KEY! },
      body: JSON.stringify({ api_key: env.SMTP2GO_API_KEY, mime_email: mime, fastaccept: false }),
    });
    const data = await response.json<{
      email_response?: { succeeded?: number; failed?: number; email_id?: string; failures?: string[] };
      data?: { succeeded?: number; failed?: number; email_id?: string; failures?: string[]; error_code?: string };
    }>().catch(() => null);
    const result = data?.email_response ?? data?.data;
    if (response.status >= 500) return unknown;
    if (!response.ok) {
      return { state: "failed", providerId: null, error: `SMTP2GO rejected the request (HTTP ${response.status}).` };
    }
    const providerId = typeof result?.email_id === "string" ? result.email_id.slice(0, 100) : null;
    if ((result?.succeeded ?? 0) > 0) {
      return result?.failed ? { state: "partial", providerId, error: "SMTP2GO accepted only some recipients." }
        : { state: "accepted", providerId, error: null };
    }
    if ((result?.failed ?? 0) > 0 || data?.data?.error_code) {
      return { state: "failed", providerId, error: "SMTP2GO rejected the email. See provider activity for details." };
    }
    return unknown;
  } catch {
    return unknown;
  }
}

export async function sendMail(env: Env, agent: Agent, input: Record<string, unknown>, key: string, dev: boolean, parent?: Message) {
  if (!/^[\w.:-]{8,128}$/.test(key)) invalid("Send an Idempotency-Key header with 8 to 128 URL-safe characters.");
  const requestHash = await hash(JSON.stringify([parent?.id ?? null, input]));
  const lookup = () => env.DB.prepare("SELECT * FROM messages WHERE agent_id = ? AND send_key = ?")
    .bind(agent.id, key).first<SendRecord>();

  const replay = (prior: SendRecord) => {
    if (prior.request_hash !== requestHash) throw new HttpError(409, "idempotency_conflict", "This Idempotency-Key was already used for a different request.");
    if (prior.state === "purging") throw new HttpError(410, "message_expired", "The original message is being deleted.");
    return { message: prior, replayed: true };
  };
  const prior = await lookup();
  if (prior) return replay(prior);
  if (!sendingConfigured(env, dev)) throw new HttpError(503, "outbound_setup_required", "The owner must configure SMTP2GO sending.");
  if (agent.routing_status !== "ready") throw new HttpError(409, "address_not_ready", "The address is awaiting Cloudflare routing provisioning.");

  const to = parent ? recipients(parent.reply_to ?? parent.sender) : recipients(input.to);
  const subject = parent ? (/^re:/i.test(parent.subject) ? parent.subject : `Re: ${parent.subject}`)
    : headerText(field(input.subject, "subject", 500));
  const text = field(input.text, "text", 512_000, false);
  const html = field(input.html, "html", 512_000, false) || null;
  if (!text.trim() && !html?.trim()) invalid("Provide text or HTML for the message.");
  const files = parseFiles(input.attachments);
  const id = "m_" + crypto.randomUUID();
  const emailId = `<${id}@${agent.address.split("@")[1]}>`;
  const references = parent ? [...new Set([
    ...(JSON.parse(parent.references_json) as string[]), ...(parent.header_id ? [parent.header_id] : []),
  ])].slice(-20) : [];
  const mime = new MailComposer({
    from: agent.address,
    to,
    subject,
    messageId: emailId,
    inReplyTo: parent?.header_id ?? undefined,
    references,
    text: text || undefined,
    html: html ?? undefined,
    attachments: files.map((file) => ({
      filename: file.meta.name, contentType: file.meta.type, content: Buffer.from(new Uint8Array(file.bytes)),
    })),
    disableFileAccess: true,
    disableUrlAccess: true,
    newline: "windows",
  });
  const raw = await mime.compile().build();
  const now = nowSeconds();

  const reserved = await env.DB.prepare(`
    INSERT INTO messages (id, agent_id, direction, state, sender, recipient, tag, subject, header_id, thread_id,
      reply_parent, references_json, attachment_count, size, send_key, request_hash, created_at)
    SELECT ?, id, 'outbound', 'sending', address, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      FROM agents WHERE id = ? AND state = 'active' AND token_hash = ?
    ON CONFLICT(agent_id, send_key) DO NOTHING RETURNING id
  `).bind(id, to.join(", "), parent?.tag ?? null, subject, emailId, parent?.thread_id ?? id,
    parent?.header_id ?? null, JSON.stringify(references), files.length, raw.byteLength, key, requestHash, now,
    agent.id, agent.token_hash).first();
  if (!reserved) {
    const existing = await lookup();
    if (existing) return replay(existing);
    throw new HttpError(403, "agent_inactive", "This agent no longer has permission to send.");
  }

  let result: Delivery;
  try {
    await putContent(env, id, text, html, files);
    result = await submit(env, base64(raw), dev);
  } catch {
    result = { state: "failed", providerId: null, error: "Agent Mail could not store the outgoing message." };
  }

  await env.DB.batch([
    env.DB.prepare("UPDATE messages SET state = ?, provider_id = ?, error = ? WHERE id = ? AND state IN ('sending', 'uncertain')")
      .bind(result.state, result.providerId, result.error, id),
    env.DB.prepare("INSERT OR IGNORE INTO mailbox_order (message_id) VALUES (?)").bind(id),
  ]);
  const message = (await lookup())!;
  return { message, replayed: false };
}
