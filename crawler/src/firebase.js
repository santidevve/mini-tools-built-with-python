import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SA = path.resolve(here, "..", "secrets", "service-account.json");

export const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH
  ? path.resolve(process.env.FIREBASE_SERVICE_ACCOUNT_PATH)
  : DEFAULT_SA;

export const authConfigured = existsSync(serviceAccountPath);
export const authInitError = authConfigured
  ? null
  : `No se encontro el service account (${serviceAccountPath}).`;

if (authConfigured) {
  try {
    if (getApps().length === 0) {
      initializeApp({
        credential: cert(serviceAccountPath),
        projectId: process.env.FIREBASE_PROJECT_ID || undefined,
      });
    }
  } catch (err) {
    console.error(`Firebase init failed: ${err?.message || err}`);
  }
}

export function verifyIdToken(token) {
  if (!authConfigured) throw new Error("auth_not_configured");
  return getAuth().verifyIdToken(String(token || ""));
}

export function db() {
  if (!authConfigured) throw new Error("auth_not_configured");
  return getFirestore();
}