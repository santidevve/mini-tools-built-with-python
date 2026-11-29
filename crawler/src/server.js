import "./env.js";
import express from "express";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { Manager } from "./pipeline.js";
import { groupByWork } from "./work.js";
import { ChatSession } from "./chat.js";
import { authenticate, requireAuth, requireOwner } from "./auth.js";
import { authConfigured, authInitError } from "./firebase.js";
import { PLAN, activate, createPayment, getPayment, getSubscription, isPremium, listCustomers, listPayments, markPaid, pendingPayments, revoke, extend } from "./billing.js";
import { createOrder, getOrder, payConfigured, sandbox } from "./binance.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const GUI_DIST = path.resolve(ROOT, "..", "gui", "dist");
const SHOTS_DIR = path.resolve(ROOT, "screenshots");
const DL_DIR = path.resolve(ROOT, "downloads");
const PORT = Number(process.env.CRAWLER_PORT || 4310);

const app = express();
app.use(express.json({ limit: "256kb" }));

let wss;
function broadcast(type, payload, userId) {
  if (!wss) return;
  const msg = JSON.stringify({ type, payload });
  for (const client of wss.clients) {
    if (client.readyState !== 1) continue;
    if (userId && client.userId !== userId) continue;
    client.send(msg);
  }
}

const manager = new Manager({
  emit: (type, payload) => broadcast(type, payload, payload?.user_id),
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    sources: manager.chooseBase(),
    model: process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
    ai: Boolean(process.env.GROQ_API_KEY),
    auth: authConfigured,
    authError: authInitError,
    pay: payConfigured,
    sandbox,
    plan: { id: PLAN.id, amount: PLAN.amount, currency: PLAN.currency, days: PLAN.days },
  });
});

app.use("/covers", express.static(SHOTS_DIR));
app.use(express.static(GUI_DIST));

app.use(requireAuth);

app.get("/me", async (req, res) => {
  try {
    const subscription = await getSubscription(req.user.uid);
    res.json({ user: req.user, subscription });
  } catch (err) {
    res.json({ user: req.user, subscription: null, warning: String(err?.message || err) });
  }
});

app.get("/jobs", (req, res) => res.json(manager.getJobs(req.user.uid)));

app.post("/jobs", (req, res) => {
  const { query, voice } = req.body || {};
  if (!query || !String(query).trim()) {
    return res.status(400).json({ error: "A book request is required." });
  }
  const job = manager.createJob({ query, voice, userId: req.user.uid });
  res.status(201).json(manager.publicJob(job));
});

app.get("/jobs/:id", (req, res) => {
  const job = manager.getJob(req.params.id, req.user.uid);
  if (!job) return res.status(404).json({ error: "Job not found." });
  res.json(job);
});

app.get("/jobs/:id/events", (req, res) => {
  const job = manager.getJob(req.params.id, req.user.uid);
  if (!job) return res.status(404).json({ error: "Job not found." });
  res.json(manager.getEvents(req.params.id, req.user.uid));
});

for (const action of ["cancel", "pause", "resume"]) {
  app.post(`/jobs/:id/${action}`, (req, res) => {
    const job = manager[`${action}Job`](req.params.id, req.user.uid);
    if (!job) return res.status(404).json({ error: "Job not found." });
    res.json(job);
  });
}

app.post("/jobs/:id/choose", (req, res) => {
  const { candidateId } = req.body || {};
  const job = manager.chooseCandidate(req.params.id, candidateId, req.user.uid);
  if (!job) return res.status(404).json({ error: "Job or candidate not found." });
  res.json(job);
});

app.get("/sources", (_req, res) => res.json(manager.store.getSources()));
app.post("/sources", (req, res) => {
  const { id, name, base_url, kind } = req.body || {};
  if (!name || !base_url) {
    return res.status(400).json({ error: "A source name and base_url are required." });
  }
  const source = manager.store.addSource({ id, name, base_url, kind });
  res.status(201).json(source);
});
app.delete("/sources/:id", (req, res) => {
  const removed = manager.store.removeSource(req.params.id);
  if (!removed) return res.status(404).json({ error: "Source not found." });
  res.status(204).end();
});

app.get("/settings", (_req, res) => res.json(manager.store.getSettings()));
app.put("/settings", (req, res) => res.json(manager.updateSettings(req.body || {})));

app.get("/library", (req, res) => {
  const lib = manager.store
    .getLibrary(req.user.uid)
    .filter((b) => b.file_path && existsSync(b.file_path));
  if (req.query.group === "1") return res.json(groupByWork(lib));
  res.json(lib);
});

const sendLibraryFile = (req, res) => {
  const job = manager.store.getJob(req.params.jobId, req.user.uid);
  const file = job?.file_path ? path.resolve(job.file_path) : null;
  if (!file || !file.startsWith(DL_DIR) || !existsSync(file)) {
    return res.status(404).json({ error: "File not found." });
  }
  res.sendFile(file);
};
app.get("/library/:jobId/file", sendLibraryFile);
app.get("/library/:jobId/file.epub", sendLibraryFile);
app.get("/library/:jobId/cover", (req, res) => {
  const job = manager.store.getJob(req.params.jobId, req.user.uid);
  if (!job) return res.status(404).end();
  const cover = path.join(SHOTS_DIR, req.params.jobId, "detail.png");
  if (!existsSync(cover)) return res.status(404).end();
  res.sendFile(cover);
});

const FREE_LISTS = 3;

app.get("/lists", (req, res) => res.json(manager.store.getLists(req.user.uid)));
app.post("/lists", async (req, res) => {
  const { name, description, items } = req.body || {};
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: "A list name is required." });
  }
  if (!req.user.premium && manager.store.getLists(req.user.uid).length >= FREE_LISTS) {
    return res
      .status(403)
      .json({ error: "list_limit", detail: `El plan gratuito permite ${FREE_LISTS} listas.` });
  }
  const list = manager.store.addList({ name, description, items, user_id: req.user.uid });
  res.status(201).json(list);
});
app.put("/lists/:id", (req, res) => {
  const list = manager.store.updateList(req.params.id, req.body || {}, req.user.uid);
  if (!list) return res.status(404).json({ error: "List not found." });
  res.json(list);
});
app.delete("/lists/:id", (req, res) => {
  const removed = manager.store.removeList(req.params.id, req.user.uid);
  if (!removed) return res.status(404).json({ error: "List not found." });
  res.status(204).end();
});

app.get("/billing/plan", (_req, res) => {
  res.json({ plan: PLAN, pay: payConfigured, sandbox });
});

app.get("/billing/subscription", async (req, res) => {
  try {
    const subscription = await getSubscription(req.user.uid);
    res.json({ subscription, premium: req.user.premium });
  } catch (err) {
    res.status(503).json({ error: String(err?.message || err) });
  }
});

async function reconcileOne(payment) {
  const order = await getOrder(payment.merchant_trade_no || payment.order_id);
  if (order.status !== "PAID") return { payment, order, activated: false };
  const amountOk =
    order.amount == null || Math.abs(Number(order.amount) - PLAN.amount) < 0.0001;
  const currencyOk =
    !order.currency || String(order.currency).toUpperCase() === PLAN.currency.toUpperCase();
  if (!amountOk || !currencyOk) {
    return { payment, order, activated: false, mismatch: true };
  }
  await markPaid(payment.id, { status: "PAID", paid_at: order.paidAt || undefined });
  await activate(payment.uid, PLAN.days, { payment_id: payment.id });
  return { payment, order, activated: true };
}

app.post("/billing/orders", async (req, res) => {
  if (!payConfigured) return res.status(503).json({ error: "pay_not_configured" });
  try {
    const pending = await pendingPayments(req.user.uid, 1);
    if (pending.length) {
      return res.json({ payment: pending[0], reused: true });
    }
    const merchantTradeNo = `OB-${req.user.uid}-${Date.now()}`;
    const order = await createOrder({
      merchantTradeNo,
      amount: PLAN.amount,
      currency: PLAN.currency,
      uid: req.user.uid,
    });
    const payment = await createPayment({
      uid: req.user.uid,
      orderId: order.orderId,
      amount: PLAN.amount,
      currency: PLAN.currency,
      sandbox,
    });
    res.status(201).json({ payment, order });
  } catch (err) {
    res.status(502).json({ error: String(err?.message || err) });
  }
});

app.get("/billing/orders/:id", async (req, res) => {
  try {
    const payment = await getPayment(req.params.id);
    if (!payment || payment.uid !== req.user.uid) {
      return res.status(404).json({ error: "Payment not found." });
    }
    if (payment.status === "PENDING") {
      const result = await reconcileOne(payment);
      return res.json({ payment: result.payment, order: result.order, activated: result.activated });
    }
    res.json({ payment, activated: false });
  } catch (err) {
    res.status(502).json({ error: String(err?.message || err) });
  }
});

app.post("/billing/reconcile", async (_req, res) => {
  if (!payConfigured) return res.status(503).json({ error: "pay_not_configured" });
  try {
    const pending = await pendingPayments(req.user.uid, 5);
    const results = [];
    for (const payment of pending) {
      try {
        results.push(await reconcileOne(payment));
      } catch (err) {
        results.push({ payment, error: String(err?.message || err) });
      }
    }
    res.json({ results });
  } catch (err) {
    res.status(502).json({ error: String(err?.message || err) });
  }
});

app.get("/admin/customers", requireOwner, async (_req, res) => {
  try {
    res.json(await listCustomers());
  } catch (err) {
    res.status(503).json({ error: String(err?.message || err) });
  }
});

app.get("/admin/customers/:uid", requireOwner, async (req, res) => {
  try {
    const [subscription, payments] = await Promise.all([
      getSubscription(req.params.uid),
      listPayments(req.params.uid),
    ]);
    res.json({ uid: req.params.uid, subscription, payments });
  } catch (err) {
    res.status(503).json({ error: String(err?.message || err) });
  }
});

app.post("/admin/customers/:uid/extend", requireOwner, async (req, res) => {
  const days = Number(req.body?.days || PLAN.days);
  if (!Number.isFinite(days) || days <= 0 || days > 365) {
    return res.status(400).json({ error: "days must be between 1 and 365" });
  }
  try {
    res.json(await extend(req.params.uid, days));
  } catch (err) {
    res.status(503).json({ error: String(err?.message || err) });
  }
});

app.post("/admin/customers/:uid/revoke", requireOwner, async (req, res) => {
  try {
    res.json(await revoke(req.params.uid));
  } catch (err) {
    res.status(503).json({ error: String(err?.message || err) });
  }
});

const server = createServer(app);
wss = new WebSocketServer({ server, path: "/ws" });
wss.on("error", (err) => console.error(`WS error: ${err?.message || err}`));

wss.on("connection", (ws) => {
  let session = null;
  const send = (type, payload) => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type, payload }));
  };

  ws.on("message", async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (!session) {
      if (msg?.type !== "auth") {
        send("auth.error", { message: "Falta autenticacion." });
        ws.close();
        return;
      }
      try {
        const user = await authenticate({ headers: { authorization: `Bearer ${msg.payload?.token || ""}` } });
        ws.userId = user.uid;
        const settings = manager.store.getSettings();
        session = new ChatSession({
          manager,
          userId: user.uid,
          model: settings.model,
          send,
        });
        send("snapshot", { jobs: manager.getJobs(user.uid), settings });
        send("chat.session", {
          sessionId: `sess-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          user: { uid: user.uid, email: user.email, role: user.role, premium: user.premium },
        });
      } catch (err) {
        send("auth.error", { message: String(err?.message || err) });
        ws.close();
      }
      return;
    }

    if (msg?.type === "chat.send") {
      let premium = false;
      try {
        premium = await isPremium(session.userId);
      } catch {
        premium = false;
      }
      if (!premium) {
        send("chat.error", {
          message: "El asistente IA es exclusivo del plan Premium. Renueva tu suscripcion.",
        });
        return;
      }
      await session.handleTurn(msg.payload?.text);
    } else if (msg?.type === "chat.reset") session.reset();
  });
  ws.on("error", () => {});
});

server.on("error", (err) => {
  if (err?.code === "EADDRINUSE") {
    console.error(`Port ${PORT} already in use. Stop the other process or set CRAWLER_PORT.`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Crawler GUI + API listening on http://127.0.0.1:${PORT}`);
  console.log(`AI: ${process.env.GROQ_API_KEY ? "Groq enabled" : "heuristics only (set GROQ_API_KEY)"}`);
  console.log(`Auth: ${authConfigured ? "Firebase OK" : "disabled"}`);
  console.log(`Pay: ${payConfigured ? `Binance Pay (${sandbox ? "sandbox" : "prod"})` : "not configured"}`);
});