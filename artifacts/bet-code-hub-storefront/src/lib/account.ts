/**
 * Client helpers for the BKAY customer account API.
 *
 * The session lives in an HttpOnly cookie, so every call uses
 * `credentials: "same-origin"` and never touches the token itself.
 */

export type AccountUser = {
  id: string;
  email: string;
  name: string | null;
  createdAt: string;
};

export type AccountOrder = {
  reference: string;
  title: string;
  amountKobo: number;
  status: string;
  paidAt: string | null;
  createdAt: string;
};

export type AccountCode = {
  reference: string;
  title: string;
  code: string;
  paidAt: string | null;
};

export class AccountApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "AccountApiError";
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      ...init,
    });
  } catch {
    throw new AccountApiError("Could not reach the server. Check your connection and try again.", 0);
  }

  const payload = (await response.json().catch(() => null)) as
    | (Record<string, unknown> & { error?: unknown })
    | null;

  if (!response.ok) {
    const message =
      typeof payload?.error === "string" && payload.error.length > 0
        ? payload.error
        : "Something went wrong. Please try again.";
    throw new AccountApiError(message, response.status);
  }

  return payload as T;
}

export async function fetchAccount(): Promise<AccountUser | null> {
  const data = await request<{ user: AccountUser | null }>("/auth/me");
  return data.user;
}

export async function registerAccount(input: {
  email: string;
  password: string;
  name?: string;
}): Promise<AccountUser> {
  const data = await request<{ user: AccountUser }>("/auth/register", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return data.user;
}

export async function loginAccount(input: { email: string; password: string }): Promise<AccountUser> {
  const data = await request<{ user: AccountUser }>("/auth/login", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return data.user;
}

export async function logoutAccount(): Promise<void> {
  await request<{ ok: boolean }>("/auth/logout", { method: "POST" });
}

export async function fetchAccountOrders(): Promise<AccountOrder[]> {
  const data = await request<{ orders: AccountOrder[] }>("/account/orders");
  return data.orders;
}

export async function fetchAccountCodes(): Promise<AccountCode[]> {
  const data = await request<{ codes: AccountCode[] }>("/account/codes");
  return data.codes;
}
