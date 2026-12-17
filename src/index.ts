import { Hono } from "hono";
import { type App, type Env, type Agent, HttpError, nowSeconds } from "./model";
import { requireOwner } from "./security";
import { agentApi, enrollment } from "./agent";
import { adminApi } from "./admin";
import { receiveMail } from "./inbound";
import { provisionAddress } from "./routing";
import { cleanup } from "./storage";
import { retryWebhooks } from "./webhooks";

const app = new Hono<App>();

app.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  // A route can set its own policy (the sandboxed email HTML preview does); everything else gets the strict default.
  if (!c.res.headers.has("Content-Security-Policy")) {
    c.header("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  }
});

app.onError((error, c) => {
  if (error instanceof HttpError) {
    return c.json({ error: { code: error.code, message: error.message } }, error.status as 400);
  }
  console.error("Agent Mail request failed", error.name);
  return c.json({ error: { code: "internal_error", message: "Agent Mail could not complete this request." } }, 500);
});

app.notFound((c) => c.json({ error: { code: "not_found", message: "Route not found." } }, 404));

app.get("/", (c) => c.redirect("/admin/", 302));
app.get("/admin", (c) => c.redirect("/admin/", 307));
app.get("/openapi.json", (c) => c.env.ASSETS.fetch(c.req.raw));
app.get("/api-guide.txt", (c) => c.env.ASSETS.fetch(c.req.raw));

app.use("/admin/*", requireOwner);
app.route("/admin/api", adminApi);
app.get("/admin/*", (c) => {
  if (c.req.path.startsWith("/admin/api/") || c.req.path === "/admin/api") return c.notFound();
  // Dashboard pages (/admin/agents/…, /admin/settings, …) have no file extension: serve the app shell.
  const last = c.req.path.slice(c.req.path.lastIndexOf("/") + 1);
  if (!last.includes(".")) return c.env.ASSETS.fetch(new Request(new URL("/admin/", c.req.url), c.req.raw));
  return c.env.ASSETS.fetch(c.req.raw);
});

app.route("/api/v1/enroll", enrollment);
app.route("/api/v1", agentApi);

async function finishProvisioning(env: Env): Promise<void> {
  const { results } = await env.DB.prepare("SELECT id, address FROM agents WHERE routing_status = 'pending' AND state = 'active' AND (routing_lease IS NULL OR routing_lease <= ?) ORDER BY updated_at LIMIT 4")
    .bind(nowSeconds()).all<Pick<Agent, "id" | "address">>();
  await Promise.all(results.map((agent) => provisionAddress(env, agent)));
}

export default {
  fetch: app.fetch,
  email: receiveMail,
  async scheduled(_controller, env) {
    const jobs = await Promise.allSettled([cleanup(env), finishProvisioning(env)]);
    if (jobs.some((job) => job.status === "rejected")) console.error("Agent Mail maintenance will be retried.");
    await retryWebhooks(env);
  },
} satisfies ExportedHandler<Env>;
