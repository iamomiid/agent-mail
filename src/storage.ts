import { type Attachment, type Content, type Env, type Message, DAY, HttpError, nowSeconds, settings } from "./model";

export interface MailFile {
  meta: Attachment;
  bytes: ArrayBuffer | Uint8Array<ArrayBuffer>;
}

const bodyKey = (id: string) => `mail/${id}/body.json`;
const fileKey = (id: string, index: number) => `mail/${id}/files/${index}`;

export function fileName(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim().slice(0, 180) || "attachment";
}

export function fileType(value: string): string {
  return /^[\w.+-]+\/[\w.+-]+$/.test(value) && value.length < 100 ? value.toLowerCase() : "application/octet-stream";
}

export async function putContent(env: Env, id: string, text: string, html: string | null, files: MailFile[]) {
  const content: Content = { text, html, attachments: files.map((file) => file.meta) };
  // Limit concurrent requests so a message with many parts stays inside Worker connection limits.
  for (let i = 0; i < files.length; i += 4) {
    await Promise.all(files.slice(i, i + 4).map((file) => env.MAIL.put(fileKey(id, file.meta.index), file.bytes)));
  }
  await env.MAIL.put(bodyKey(id), JSON.stringify(content));
}

export async function getContent(env: Env, id: string): Promise<Content | null> {
  return (await env.MAIL.get(bodyKey(id)))?.json<Content>() ?? null;
}

export async function getAttachment(env: Env, message: Message, index: number): Promise<Response> {
  if (!Number.isInteger(index) || index < 0 || index >= message.attachment_count) {
    throw new HttpError(404, "attachment_not_found", "Attachment not found.");
  }
  const content = await getContent(env, message.id);
  const meta = content?.attachments[index];
  const object = meta && await env.MAIL.get(fileKey(message.id, index));
  if (!meta || !object) throw new HttpError(404, "attachment_not_found", "Attachment not found.");

  const encoded = encodeURIComponent(meta.name).replace(/['()*]/g, (char) => "%" + char.charCodeAt(0).toString(16));
  return new Response(object.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${encoded}`,
      "Content-Length": String(object.size),
    },
  });
}

export async function cleanup(env: Env): Promise<void> {
  const current = nowSeconds();
  const installation = await settings(env);
  const cutoff = installation.retention_days === null ? 0 : current - installation.retention_days * DAY;

  await env.DB.batch([
    env.DB.prepare("DELETE FROM invites WHERE expires_at < ?").bind(current),
    env.DB.prepare("INSERT OR IGNORE INTO mailbox_order (message_id) SELECT id FROM messages WHERE state = 'sending' AND created_at < ?").bind(current - 300),
    env.DB.prepare("UPDATE messages SET state = 'uncertain', error = 'Sending was interrupted. Check Email Sending activity before resending.' WHERE state = 'sending' AND created_at < ?").bind(current - 300),
    env.DB.prepare("UPDATE webhook_jobs SET state = 'failed', lease_until = NULL, updated_at = ?, last_error = COALESCE(last_error, 'Delivery window expired') WHERE state = 'pending' AND expires_at <= ? AND (lease_until IS NULL OR lease_until <= ?)").bind(current, current, current),
  ]);

  const expired = await env.DB.prepare(`
    UPDATE messages SET state = 'purging'
    WHERE id IN (
      SELECT id FROM messages WHERE state = 'purging'
        OR (state = 'staging' AND created_at < ? AND stage_until < ?)
        OR (state NOT IN ('staging', 'sending') AND created_at < ?)
      ORDER BY created_at LIMIT 50
    )
    RETURNING id, attachment_count
  `).bind(current - DAY, current, cutoff).all<{ id: string; attachment_count: number }>();

  for (let i = 0; i < expired.results.length; i += 4) {
    await Promise.allSettled(expired.results.slice(i, i + 4).map(async (message) => {
      const keys = [bodyKey(message.id), ...Array.from({ length: message.attachment_count }, (_, index) => fileKey(message.id, index))];
      await env.MAIL.delete(keys);
      await env.DB.prepare("DELETE FROM messages WHERE id = ? AND state = 'purging'").bind(message.id).run();
    }));
  }
}
