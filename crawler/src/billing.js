import { db, authConfigured } from "./firebase.js";

const DAY = 24 * 60 * 60 * 1000;
const CACHE_TTL = 20000;
const premiumCache = new Map();

export const PLAN = {
  id: "premium-30d",
  name: "OpenBooks Premium",
  days: 30,
  amount: Number(process.env.BINANCE_PLAN_PRICE || 5),
  currency: process.env.BINANCE_PLAN_CURRENCY || "USDT",
};

export const ownerEmail = (process.env.OWNER_EMAIL || "").toLowerCase();

function assertConfigured() {
  if (!authConfigured) throw new Error("billing_not_configured");
}

function usersCol() {
  return db().collection("users");
}
function subsCol() {
  return db().collection("subscriptions");
}
function paymentsCol() {
  return db().collection("payments");
}

export async function ensureUser({ uid, email, name }) {
  assertConfigured();
  const ref = usersCol().doc(uid);
  const snap = await ref.get();
  const role = ownerEmail && String(email || "").toLowerCase() === ownerEmail ? "owner" : "member";
  if (!snap.exists) {
    await ref.set({
      uid,
      email: email || null,
      name: name || null,
      role,
      created_at: new Date().toISOString(),
      last_seen_at: new Date().toISOString(),
    });
    return { uid, email: email || null, name: name || null, role };
  }
  const data = snap.data() || {};
  const patch = { last_seen_at: new Date().toISOString() };
  if (data.role !== role) patch.role = role;
  if (email && data.email !== email) patch.email = email;
  if (Object.keys(patch).length > 1) await ref.update(patch);
  return { uid, email: email || data.email || null, name: name || data.name || null, role };
}

export async function getUser(uid) {
  assertConfigured();
  const snap = await usersCol().doc(uid).get();
  if (!snap.exists) return null;
  return { uid: snap.id, ...(snap.data() || {}) };
}

export async function getSubscription(uid) {
  assertConfigured();
  const snap = await subsCol().doc(uid).get();
  if (!snap.exists) return { status: "none", plan: null, expires_at: null, days_left: 0 };
  const data = snap.data() || {};
  const expires = data.expires_at?.toDate ? data.expires_at.toDate() : null;
  const days_left = expires ? Math.ceil((expires.getTime() - Date.now()) / DAY) : 0;
  const status = data.revoked ? "revoked" : days_left > 0 ? "active" : "expired";
  return { status, plan: data.plan || null, expires_at: expires, days_left, updated_at: data.updated_at || null };
}

export function invalidate(uid) {
  premiumCache.delete(uid);
}

export async function isPremium(uid) {
  const hit = premiumCache.get(uid);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.premium;
  let premium = false;
  try {
    const sub = await getSubscription(uid);
    premium = sub.status === "active";
  } catch {
    premium = false;
  }
  premiumCache.set(uid, { premium, at: Date.now() });
  return premium;
}

function addDays(date, days) {
  const base = date && date.getTime() > Date.now() ? date : new Date();
  return new Date(base.getTime() + days * DAY);
}

export async function activate(uid, days, extra = {}) {
  assertConfigured();
  const current = await getSubscription(uid);
  const expires_at = addDays(current.expires_at, days);
  const payload = {
    status: "active",
    plan: PLAN.id,
    revoked: false,
    expires_at,
    updated_at: new Date().toISOString(),
    ...extra,
  };
  await subsCol().doc(uid).set(payload, { merge: true });
  invalidate(uid);
  return getSubscription(uid);
}

export async function extend(uid, days) {
  return activate(uid, days, { extended_at: new Date().toISOString() });
}

export async function revoke(uid) {
  assertConfigured();
  await subsCol().doc(uid).set(
    { status: "revoked", revoked: true, expires_at: new Date(), updated_at: new Date().toISOString() },
    { merge: true }
  );
  invalidate(uid);
  return getSubscription(uid);
}

export async function createPayment({ uid, orderId, amount, currency, sandbox }) {
  assertConfigured();
  const id = `pay-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const payload = {
    id,
    uid,
    order_id: orderId,
    merchant_trade_no: orderId,
    amount,
    currency,
    sandbox: Boolean(sandbox),
    status: "PENDING",
    created_at: new Date().toISOString(),
  };
  await paymentsCol().doc(id).set(payload);
  return { id, ...payload };
}

export async function getPayment(id) {
  assertConfigured();
  const snap = await paymentsCol().doc(id).get();
  if (!snap.exists) return null;
  return { id: snap.id, ...(snap.data() || {}) };
}

export async function markPaid(id, { status = "PAID", paid_at } = {}) {
  assertConfigured();
  await paymentsCol().doc(id).set(
    { status, paid_at: paid_at || new Date().toISOString(), updated_at: new Date().toISOString() },
    { merge: true }
  );
  return getPayment(id);
}

export async function pendingPayments(uid, limit = 5) {
  assertConfigured();
  const snap = await paymentsCol().where("uid", "==", uid).orderBy("created_at", "desc").limit(20).get();
  return snap.docs
    .map((d) => ({ id: d.id, ...(d.data() || {}) }))
    .filter((p) => p.status === "PENDING")
    .slice(0, limit);
}

export async function listPayments(uid, limit = 20) {
  assertConfigured();
  const snap = await paymentsCol().where("uid", "==", uid).orderBy("created_at", "desc").limit(limit).get();
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
}

export async function listCustomers(limit = 100) {
  assertConfigured();
  const snap = await usersCol().orderBy("created_at", "desc").limit(limit).get();
  const out = [];
  for (const doc of snap.docs) {
    const uid = doc.id;
    const user = { uid, ...(doc.data() || {}) };
    let sub = { status: "none", plan: null, expires_at: null, days_left: 0 };
    try {
      sub = await getSubscription(uid);
    } catch {
      /* keep defaults */
    }
    out.push({
      uid,
      email: user.email || null,
      name: user.name || null,
      role: user.role || "member",
      created_at: user.created_at || null,
      last_seen_at: user.last_seen_at || null,
      status: sub.status,
      plan: sub.plan,
      expires_at: sub.expires_at,
      days_left: sub.days_left,
    });
  }
  return out;
}

export async function setRole(uid, role) {
  assertConfigured();
  await usersCol().doc(uid).set({ role, updated_at: new Date().toISOString() }, { merge: true });
  return getUser(uid);
}