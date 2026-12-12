import { Router, type IRouter, type Request } from "express";

import {
  clearSessionCookie,
  createSessionToken,
  hashPassword,
  readCookie,
  readSessionUserId,
  SESSION_COOKIE,
  sessionCookie,
  verifyPassword,
} from "../lib/account-auth";
import { getStore } from "../lib/store";
import type { UserRecord } from "../lib/store/types";

const router: IRouter = Router();

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;
const MAX_NAME_LENGTH = 60;
const ACCOUNT_LIST_LIMIT = 50;

/** Simple in-memory throttle: 8 failed attempts per IP+email per 15 minutes. */
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 8;
const attempts = new Map<string, { count: number; resetAt: number }>();

function attemptKey(req: Request, email: string): string {
  const ip = req.ip ?? "unknown";
  return `${ip}:${email.toLowerCase()}`;
}

function tooManyAttempts(key: string): boolean {
  const entry = attempts.get(key);
  if (!entry) return false;
  if (entry.resetAt < Date.now()) {
    attempts.delete(key);
    return false;
  }
  return entry.count >= MAX_ATTEMPTS;
}

function recordFailure(key: string): void {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || entry.resetAt < now) {
    attempts.set(key, { count: 1, resetAt: now + ATTEMPT_WINDOW_MS });
    return;
  }
  entry.count += 1;
}

function clearFailures(key: string): void {
  attempts.delete(key);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Reads the signed-in user from the session cookie, or null. */
export async function currentAccount(req: Request): Promise<UserRecord | null> {
  const token = readCookie(req.headers.cookie, SESSION_COOKIE);
  const userId = readSessionUserId(token);
  if (!userId) return null;

  const user = await getStore().findUserById(userId);
  return user;
}

function isSecureRequest(req: Request): boolean {
  return req.secure || req.headers["x-forwarded-proto"] === "https";
}

function publicUser(user: UserRecord) {
  return { id: user.id, email: user.email, name: user.name, createdAt: user.createdAt };
}

router.post("/auth/register", async (req, res, next) => {
  try {
    const email = text(req.body?.email).toLowerCase();
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const name = text(req.body?.name) || null;

    if (!EMAIL_PATTERN.test(email)) {
      res.status(400).json({ error: "Enter a valid email address." });
      return;
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      res.status(400).json({ error: `Use at least ${MIN_PASSWORD_LENGTH} characters for your password.` });
      return;
    }
    if (name && name.length > MAX_NAME_LENGTH) {
      res.status(400).json({ error: `Keep your name under ${MAX_NAME_LENGTH} characters.` });
      return;
    }

    const passwordHash = await hashPassword(password);
    const created = await getStore().createUser({ email, name, passwordHash });

    if (created === "email_taken") {
      res.status(409).json({ error: "An account already exists for that email. Sign in instead." });
      return;
    }

    res.setHeader("Set-Cookie", sessionCookie(createSessionToken(created.id), isSecureRequest(req)));
    res.status(201).json({ user: publicUser(created) });
  } catch (error) {
    next(error);
  }
});

router.post("/auth/login", async (req, res, next) => {
  try {
    const email = text(req.body?.email).toLowerCase();
    const password = typeof req.body?.password === "string" ? req.body.password : "";

    if (!EMAIL_PATTERN.test(email) || password.length === 0) {
      res.status(400).json({ error: "Enter your email and password." });
      return;
    }

    const key = attemptKey(req, email);
    if (tooManyAttempts(key)) {
      res.status(429).json({ error: "Too many sign-in attempts. Wait a few minutes and try again." });
      return;
    }

    const found = await getStore().findUserByEmail(email);
    // Same message and shape whether the email is unknown or the password is
    // wrong, so the endpoint cannot be used to enumerate accounts.
    if (!found || !(await verifyPassword(password, found.passwordHash))) {
      recordFailure(key);
      res.status(401).json({ error: "That email and password do not match an account." });
      return;
    }

    clearFailures(key);
    res.setHeader("Set-Cookie", sessionCookie(createSessionToken(found.user.id), isSecureRequest(req)));
    res.json({ user: publicUser(found.user) });
  } catch (error) {
    next(error);
  }
});

router.post("/auth/logout", (req, res) => {
  res.setHeader("Set-Cookie", clearSessionCookie(isSecureRequest(req)));
  res.json({ ok: true });
});

router.get("/auth/me", async (req, res, next) => {
  try {
    const user = await currentAccount(req);
    res.json({ user: user ? publicUser(user) : null });
  } catch (error) {
    next(error);
  }
});

/** The signed-in customer's orders, so the account page can show history. */
router.get("/account/orders", async (req, res, next) => {
  try {
    const user = await currentAccount(req);
    if (!user) {
      res.status(401).json({ error: "Sign in to see your orders." });
      return;
    }

    const orders = await getStore().listAccountOrders(user.email, ACCOUNT_LIST_LIMIT);
    res.json({ orders });
  } catch (error) {
    next(error);
  }
});

/**
 * Codes for paid orders placed with the signed-in email. This is the account
 * shortcut: a customer who signed up with the address they paid with does not
 * have to retype a reference to see what they bought.
 */
router.get("/account/codes", async (req, res, next) => {
  try {
    const user = await currentAccount(req);
    if (!user) {
      res.status(401).json({ error: "Sign in to see your codes." });
      return;
    }

    const codes = await getStore().listAccountCodes(user.email, ACCOUNT_LIST_LIMIT);
    res.json({ codes });
  } catch (error) {
    next(error);
  }
});

export default router;
