import PostalMime from "postal-mime";
import { type Env, MAX_ATTACH_COUNT, MAX_INBOUND, address, hash, headerText, messageIds, nowSeconds, settings } from "./model";
import { resolveRecipient } from "./routing";
import { type MailFile, fileName, fileType, putContent } from "./storage";
import { deliverWebhook, enqueue } from "./webhooks";

export async function receiveMail(email: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
  const installation = await settings(env);
  if (!installation.domain) throw new Error("Agent Mail is awaiting domain setup.");
  const route = await resolveRecipient(env, installation, email.to);
  if (!route) {
    email.setReject("Recipient is not configured in Agent Mail.");
    return;
  }
  if (email.rawSize > MAX_INBOUND) {
    email.setReject("Message exceeds the Agent Mail 10 MiB size limit.");
    return;
  }

  const raw = await new Response(email.raw).arrayBuffer();
  const id = "m_" + await hash(`${route.recipient}\n${email.from}\n${await hash(raw)}`);
  if (await env.DB.prepare("SELECT id FROM messages WHERE id = ? AND state <> 'staging'").bind(id).first()) return;

  let parsed;
  try {
    parsed = await PostalMime.parse(raw, { maxNestingDepth: 32, maxHeadersSize: 131072, attachmentEncoding: "arraybuffer" });
  } catch {
    email.setReject("Message MIME could not be parsed.");
    return;
  }
  if (parsed.attachments.length > MAX_ATTACH_COUNT) {
    email.setReject("Message has too many MIME attachments.");
    return;
  }

  const files: MailFile[] = parsed.attachments.map((file, index) => {
    const bytes = typeof file.content === "string" ? new TextEncoder().encode(file.content)
      : file.content instanceof ArrayBuffer ? file.content : Uint8Array.from(file.content);
    return { bytes, meta: { index, name: fileName(file.filename ?? ""), type: fileType(file.mimeType), size: bytes.byteLength } };
  });
  const from = parsed.from && "address" in parsed.from ? address(parsed.from.address ?? "") : null;
  const sender = from ?? address(email.from) ?? headerText(email.from).slice(0, 254);
  const preferred = parsed.replyTo?.[0];
  const replyTo = (preferred && "address" in preferred ? address(preferred.address ?? "") : null) ?? from ?? address(email.from);
  const subject = headerText(parsed.subject ?? "").slice(0, 500);
  const headerId = messageIds(parsed.messageId ?? "")[0] ?? null;
  const parent = messageIds(parsed.inReplyTo ?? "").at(-1) ?? null;
  const references = messageIds(parsed.references ?? "");
  const linked = [...new Set([...references, ...(parent ? [parent] : [])])];
  const thread = linked.length
    ? await env.DB.prepare(`
        SELECT thread_id FROM messages WHERE agent_id = ? AND state NOT IN ('staging', 'purging')
          AND header_id IN (${linked.map(() => "?").join(",")}) ORDER BY created_at LIMIT 1
      `).bind(route.agent.id, ...linked).first<string>("thread_id")
    : null;
  const now = nowSeconds();
  const stageUntil = now + 90;

  const staged = await env.DB.prepare(`
    INSERT INTO messages (id, agent_id, direction, state, sender, recipient, tag, subject, header_id,
      thread_id, reply_to, reply_parent, references_json, attachment_count, size, stage_until, created_at)
    VALUES (?, ?, 'inbound', 'staging', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET stage_until = excluded.stage_until
      WHERE messages.state = 'staging' AND messages.stage_until <= ?
    RETURNING agent_id
  `).bind(id, route.agent.id, sender, route.recipient, route.tag, subject, headerId, thread ?? id,
    replyTo, parent, JSON.stringify(references), files.length, raw.byteLength, stageUntil, now, now)
    .first<{ agent_id: string }>();

  if (!staged) {
    const existing = await env.DB.prepare("SELECT state FROM messages WHERE id = ?").bind(id).first<string>("state");
    if (existing === "staging") throw new Error("A previous attempt is still storing this message.");
    return;
  }

  try {
    await putContent(env, id, parsed.text ?? "", parsed.html || null, files);
    await env.DB.batch([
      env.DB.prepare("UPDATE messages SET state = 'stored', stage_until = NULL WHERE id = ? AND state = 'staging' AND stage_until = ?").bind(id, stageUntil),
      env.DB.prepare("INSERT OR IGNORE INTO mailbox_order (message_id) SELECT id FROM messages WHERE id = ? AND state = 'stored'").bind(id),
      enqueue(env, id, staged.agent_id, now),
    ]);
  } catch (error) {
    await env.DB.prepare("UPDATE messages SET stage_until = ? WHERE id = ? AND state = 'staging' AND stage_until = ?")
      .bind(nowSeconds(), id, stageUntil).run().catch(() => undefined);
    throw error;
  }
  ctx.waitUntil(deliverWebhook(env, id).catch(() => console.error("Could not run immediate webhook delivery.")));
}
