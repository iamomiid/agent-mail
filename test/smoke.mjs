import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const settingsDir = await mkdtemp(join(tmpdir(), "agent-mail-test-"));
const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const env = { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" };
const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};
const reserve = createServer();
const port = await listen(reserve);
await new Promise((resolve) => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const events = [];
let refuse = false;
const webhook = createServer(async (req, res) => {
  let payload = "";
  for await (const chunk of req) payload += chunk;
  events.push({ payload, headers: req.headers });
  res.writeHead(refuse ? 503 : 204).end();
});
const hookPort = await listen(webhook);
let worker;
let output = "";

function wrangle(...args) {
  return execFileSync(process.execPath, [wrangler, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function start(local) {
  worker = spawn(process.execPath, [wrangler, "dev", "--port", String(port), "--ip", "127.0.0.1", "--persist-to", settingsDir,
    "--test-scheduled", "--var", `LOCAL_DEV:${local ? "1" : "0"}`], { env, stdio: ["ignore", "pipe", "pipe"] });
  worker.stdout.on("data", (chunk) => { output += chunk; });
  worker.stderr.on("data", (chunk) => { output += chunk; });
  for (let i = 0; i < 80; i++) {
    if (worker.exitCode !== null) throw new Error("Wrangler stopped early.");
    if (await fetch(origin + "/", { redirect: "manual" }).then((result) => result.status === 302).catch(() => false)) return;
    await delay(150);
  }
  throw new Error("Wrangler did not start.");
}

async function stop() {
  if (worker && worker.exitCode === null && worker.signalCode === null) {
    const stopped = once(worker, "exit");
    worker.kill("SIGTERM");
    await stopped;
  }
}

async function request(path, { method = "GET", body, token, key, expected = 200 } = {}) {
  const headers = { origin };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = "Bearer " + token;
  if (key) headers["Idempotency-Key"] = key;
  const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const result = await response.text();
  assert.ok([expected].flat().includes(response.status), `${method} ${path} returned ${response.status}: ${result}`);
  return result ? JSON.parse(result) : null;
}

async function invite(label) {
  const result = await request("/admin/api/invites", { method: "POST", body: { label }, expected: 201 });
  return result.invites[0].code;
}

async function enroll(code, handle, expected = 201) {
  return request("/api/v1/enroll", { method: "POST", body: { code, handle }, expected });
}

async function inject(to, mailId = randomUUID()) {
  const from = "customer@sender.test";
  const raw = [
    `From: ${from}`, `To: ${to}`, "Reply-To: reply@sender.test", "Subject: Receipt",
    `Message-ID: <${mailId}@sender.test>`, "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="test-boundary"',
    "", "--test-boundary", "Content-Type: text/plain; charset=UTF-8", "", "Here is your receipt.",
    "--test-boundary", "Content-Type: text/plain", 'Content-Disposition: attachment; filename="receipt.txt"',
    "Content-Transfer-Encoding: base64", "", "cmVjZWlwdA==", "--test-boundary--", "",
  ].join("\r\n");
  const url = new URL("/cdn-cgi/local/email", origin);
  url.search = new URLSearchParams({ from, to });
  const result = await fetch(url, { method: "POST", body: raw });
  return { status: result.status, text: await result.text(), mailId };
}

async function scheduled() {
  const result = await fetch(origin + "/__scheduled");
  assert.equal(result.status, 200, await result.text());
}

async function until(check) {
  for (let i = 0; i < 50; i++) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error("Timed out waiting for expected activity.");
}

function verifyEvent(event, signingSecret, type) {
  const { payload, headers } = event;
  const expected = createHmac("sha256", Buffer.from(signingSecret.slice(6), "base64"))
    .update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${payload}`).digest("base64");
  assert.equal(headers["webhook-signature"], "v1," + expected);
  const eventBody = JSON.parse(payload);
  assert.equal(eventBody.type, type);
  assert.equal(eventBody.id, headers["webhook-id"]);
  return eventBody;
}

try {
  wrangle("d1", "migrations", "apply", "DB", "--local", "--persist-to", settingsDir);
  await start(false);
  assert.equal((await fetch(origin + "/admin/")).status, 503);
  assert.equal((await fetch(origin + "/admin/app.js")).status, 503);
  await request("/api/v1/me", { expected: 401 });
  await stop();

  await start(true);
  const dashboard = await fetch(origin + "/admin/");
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /Agent Mail/);
  assert.match(dashboard.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  const forged = await fetch(origin + "/admin/api/settings", { method: "PATCH", headers: { origin: "https://different.test" } });
  assert.equal(forged.status, 403);
  const initial = await request("/admin/api/overview");
  assert.equal(initial.settings.retentionDays, null);
  await request("/admin/api/settings", { method: "PATCH", body: { domain: "agents.test", routingMode: "catchall" } });

  const alice = await enroll(await invite("Hermes"), "hermes");
  const secondCode = await invite("OpenClaw");
  await enroll(secondCode, "hermes", 409);
  await enroll(secondCode, "postmaster", 409);
  const outcomes = await Promise.all([
    enroll(secondCode, "claw", [201, 401]),
    enroll(secondCode, "claw-other", [201, 401]),
  ]);
  assert.equal(outcomes.filter((result) => result.token).length, 1);
  assert.equal(outcomes.filter((result) => result.error?.code === "invalid_setup_code").length, 1);
  const afterEnrollment = await request("/admin/api/overview");
  assert.equal(afterEnrollment.agents.length, 2);
  await enroll(secondCode, "claw-third", 401);
  const bob = await enroll(await invite("Grokbot"), "grok");

  const hook = await request("/api/v1/webhook", { method: "PUT", token: alice.token, body: { url: `http://127.0.0.1:${hookPort}/notify`, bearer: "test-hook-token" } });
  const tested = await request("/api/v1/webhook/test", { method: "POST", token: alice.token });
  assert.equal(tested.delivered, true, JSON.stringify(tested));
  verifyEvent(events[0], hook.signingSecret, "webhook.test");
  assert.equal(events[0].headers.authorization, "Bearer test-hook-token");

  refuse = true;
  const first = await inject("Hermes+Receipts@agents.test");
  assert.equal(first.status, 200, first.text);
  const firstDelivery = await until(() => events[1]);
  const event = verifyEvent(firstDelivery, hook.signingSecret, "message.received");
  assert.equal(event.tag, "Receipts");
  assert.equal(event.recipient, "Hermes+Receipts@agents.test");
  assert.equal(event.body, undefined);
  const records = await request("/api/v1/messages?tag=receipts", { token: alice.token });
  assert.equal(records.messages.length, 1);
  const received = records.messages[0];
  assert.equal(received.id, event.messageId);
  assert.equal(received.attachmentCount, 1);
  assert.equal((await request("/api/v1/messages?after=" + records.nextCursor, { token: alice.token })).messages.length, 0);
  assert.equal((await request("/api/v1/messages?tag=projects", { token: alice.token })).messages.length, 0);
  await request("/api/v1/messages/" + received.id, { token: bob.token, expected: 404 });
  const opened = await request("/api/v1/messages/" + received.id, { token: alice.token });
  assert.match(opened.content.text, /Here is your receipt/);
  const attachment = await fetch(origin + `/api/v1/messages/${received.id}/attachments/0`, { headers: { Authorization: "Bearer " + alice.token } });
  assert.equal(attachment.status, 200);
  assert.equal(await attachment.text(), "receipt");
  assert.match(attachment.headers.get("content-disposition"), /receipt\.txt/);

  await until(async () => {
    const snapshot = await request("/admin/api/overview");
    return snapshot.activity.find((item) => item.id === received.id)?.webhookStatus === 503;
  });
  refuse = false;
  wrangle("d1", "execute", "DB", "--local", "--persist-to", settingsDir, "--command", "UPDATE webhook_jobs SET due_at = 0 WHERE state = 'pending'");
  await scheduled();
  const retried = verifyEvent(await until(() => events[2]), hook.signingSecret, "message.received");
  assert.equal(retried.id, event.id);
  assert.equal((await inject("Hermes+Receipts@agents.test", first.mailId)).status, 200);
  assert.equal((await request("/api/v1/messages?tag=receipts", { token: alice.token })).messages.length, 1);

  const replyInput = { text: "Thanks for the receipt.", attachments: [{ name: "note.txt", type: "text/plain", base64: "bm90ZQ==" }] };
  const sent = await request(`/api/v1/messages/${received.id}/reply`,
    { method: "POST", body: replyInput, key: "reply-once", token: alice.token, expected: 201 });
  assert.equal(sent.message.inReplyTo, received.messageId);
  assert.equal(sent.message.threadId, received.threadId);
  assert.equal(sent.message.to, "reply@sender.test");
  assert.equal(sent.message.state, "accepted");
  assert.equal(sent.message.providerId, "simulated-local");
  const repeated = await request(`/api/v1/messages/${received.id}/reply`,
    { method: "POST", body: replyInput, key: "reply-once", token: alice.token });
  assert.equal(repeated.message.id, sent.message.id);
  await request(`/api/v1/messages/${received.id}/reply`,
    { method: "POST", body: { text: "Different" }, key: "reply-once", token: alice.token, expected: 409 });

  const started = await request("/api/v1/messages/send", { method: "POST", body: {
    to: ["new@recipient.test"], subject: "New message", html: "<p>Hello</p>",
  }, key: "new-message", token: alice.token, expected: 201 });
  assert.equal(started.message.from, "hermes@agents.test");
  assert.equal(started.message.inReplyTo, null);

  await inject("unclaimed@agents.test");
  assert.equal((await request("/api/v1/messages", { token: bob.token })).messages.length, 0);
  await request("/admin/api/settings", { method: "PATCH", body: { fallbackAgent: bob.agent.id } });
  await inject("unclaimed+projects@agents.test");
  assert.equal((await request("/api/v1/messages?tag=projects", { token: bob.token })).messages.length, 1);
  await request("/admin/api/agents/" + alice.agent.id, { method: "PATCH", body: { routeTo: bob.agent.id } });
  await inject("hermes+rerouted@agents.test");
  assert.equal((await request("/api/v1/messages?tag=rerouted", { token: bob.token })).messages.length, 1);
  assert.equal((await request("/api/v1/messages?tag=receipts&direction=inbound", { token: alice.token })).messages.length, 1);

  await request("/admin/api/agents/" + alice.agent.id, { method: "PATCH", body: { state: "paused" } });
  await request("/api/v1/me", { token: alice.token, expected: 403 });
  await request("/admin/api/agents/" + alice.agent.id, { method: "PATCH", body: { state: "active" } });
  await request("/api/v1/me", { token: alice.token });

  wrangle("d1", "execute", "DB", "--local", "--persist-to", settingsDir, "--command", `UPDATE messages SET created_at = 100 WHERE id = '${received.id}'`);
  await scheduled();
  await request("/api/v1/messages/" + received.id, { token: alice.token });
  const retention = await request("/admin/api/retention-preview?days=30");
  assert.equal(retention.count, 1);
  await request("/admin/api/settings", { method: "PATCH", body: { retentionDays: 30 } });
  await scheduled();
  await request("/api/v1/messages/" + received.id, { token: alice.token, expected: 404 });
  await request("/admin/api/agents/" + alice.agent.id, { method: "PATCH", body: { state: "revoked" } });
  await request("/api/v1/me", { token: alice.token, expected: 401 });

  console.log("Agent Mail local smoke test passed.");
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop();
  await new Promise((resolve) => webhook.close(resolve));
  await rm(settingsDir, { recursive: true, force: true });
}
