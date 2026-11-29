import { authConfigured, verifyIdToken } from "./firebase.js";
import { ensureUser, isPremium } from "./billing.js";

export function bearerToken(req) {
  const header = String(req.headers?.authorization || "");
  if (header.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  return "";
}

export async function authenticate(req) {
  if (!authConfigured) throw new Error("auth_not_configured");
  const token = bearerToken(req);
  if (!token) throw new Error("missing_token");
  const claims = await verifyIdToken(token);
  const user = await ensureUser({
    uid: claims.uid,
    email: claims.email,
    name: claims.name,
  });
  const premium = await isPremium(user.uid);
  return { ...user, premium };
}

export function requireAuth(req, res, next) {
  authenticate(req)
    .then((user) => {
      req.user = user;
      next();
    })
    .catch((err) => {
      const message = String(err?.message || err);
      if (message === "auth_not_configured") {
        return res.status(503).json({ error: "auth_not_configured" });
      }
      res.status(401).json({ error: "unauthorized", detail: message });
    });
}

export function requirePremium(req, res, next) {
  if (!req.user) return res.status(401).json({ error: "unauthorized" });
  if (!req.user.premium) {
    return res.status(403).json({ error: "premium_required", detail: "La suscripcion no esta activa." });
  }
  next();
}

export function requireOwner(req, res, next) {
  if (!req.user) return res.status(401).json({ error: "unauthorized" });
  if (req.user.role !== "owner") {
    return res.status(403).json({ error: "owner_required" });
  }
  next();
}