import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

import { logger } from "../logger";
import { SEED_PACKAGES } from "./seed-data";
import type {
  AccountCode,
  AccountOrder,
  AdminPackage,
  CreateDepositInput,
  CreateOrderInput,
  CreatePackageInput,
  CreateUserInput,
  CreditDepositInput,
  CreditOutcome,
  DeletePackageOutcome,
  DepositRecord,
  DepositStatus,
  OrderLookup,
  OrderStatus,
  OrderSummary,
  Store,
  StorePackage,
  StorePackagePrice,
  UpdatePackageInput,
  UserRecord,
  UserWithSecret,
  WalletSummary,
} from "./types";

type SqliteStatement = {
  run: (...params: unknown[]) => unknown;
  get: (...params: unknown[]) => Record<string, unknown> | undefined;
  all: (...params: unknown[]) => Record<string, unknown>[];
};

type SqliteDatabase = {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatement;
  close: () => void;
};

type SqliteModule = {
  DatabaseSync: new (location: string) => SqliteDatabase;
};

/**
 * `node:sqlite` is part of Node 22.5+/24 but not of older runtimes, so it is
 * resolved at runtime through `require` instead of a static import. That keeps
 * the module loadable on hosts where the Postgres backend is used anyway.
 */
function loadSqlite(): SqliteModule {
  const require = createRequire(import.meta.url);
  // Built through a variable so bundlers leave the builtin specifier alone.
  const specifier = "node:" + "sqlite";
  const mod = require(specifier) as SqliteModule;
  if (!mod?.DatabaseSync) {
    throw new Error("node:sqlite is not available in this Node.js runtime");
  }
  return mod;
}

const SCHEMA_STATEMENTS = [
  `create table if not exists packages (
    id text primary key,
    title text not null,
    description text,
    price_kobo integer not null,
    total_odds text,
    match_count integer,
    betting_code text not null,
    active integer not null default 1,
    created_at text not null default (datetime('now'))
  )`,
  `create table if not exists orders (
    id text primary key,
    reference text unique not null,
    package_id text not null references packages(id),
    customer_email text not null,
    amount_kobo integer not null,
    status text not null default 'pending' check (status in ('pending', 'paid', 'failed')),
    paystack_transaction_id text,
    paid_at text,
    created_at text not null default (datetime('now'))
  )`,
  `create index if not exists orders_customer_email_idx on orders (customer_email)`,
  `create table if not exists deposits (
    id text primary key,
    reference text unique not null,
    email text not null,
    amount_pesewas integer not null check (amount_pesewas > 0),
    currency text not null default 'GHS',
    status text not null default 'pending' check (status in ('pending', 'success', 'failed')),
    channel text,
    paystack_transaction_id text,
    paid_at text,
    created_at text not null default (datetime('now'))
  )`,
  `create index if not exists deposits_email_idx on deposits (email, created_at desc)`,
  `create table if not exists wallets (
    email text primary key,
    balance_pesewas integer not null default 0,
    updated_at text not null default (datetime('now'))
  )`,
  // The unique constraint on deposit_reference is the hard guarantee that a
  // deposit can never credit a wallet twice, whatever path (verify or webhook)
  // gets there first.
  `create table if not exists wallet_credits (
    id text primary key,
    deposit_reference text unique not null,
    email text not null,
    amount_pesewas integer not null,
    created_at text not null default (datetime('now'))
  )`,
  // Customer accounts. email is the natural key the rest of the schema already
  // uses (orders and wallets are keyed by email), so an account is simply a
  // verified credential for that address.
  `create table if not exists users (
    id text primary key,
    email text unique not null,
    name text,
    password_hash text not null,
    created_at text not null default (datetime('now'))
  )`,
];

const DATABASE_FILENAME = "bet-code-hub.sqlite";
const IN_MEMORY_LOCATION = ":memory:";

/**
 * Ordered list of file locations to try, most durable first. An operator-set
 * path always wins; otherwise the persistent disk mount (/app/data in the
 * container image) is preferred over the working directory or a temp dir.
 */
function candidatePaths(): string[] {
  const configured = process.env["SQLITE_PATH"]?.trim();
  if (configured === IN_MEMORY_LOCATION) return [IN_MEMORY_LOCATION];

  const candidates: string[] = [];
  if (configured) candidates.push(configured);

  const dataDir = process.env["DATA_DIR"]?.trim();
  if (dataDir) candidates.push(path.join(dataDir, DATABASE_FILENAME));

  candidates.push(path.join(process.cwd(), "data", DATABASE_FILENAME));
  candidates.push(path.join(os.tmpdir(), DATABASE_FILENAME));

  return [...new Set(candidates)];
}

/**
 * Creates a directory tree one segment at a time.
 *
 * `fs.mkdirSync(dir, { recursive: true })` can spin without ever throwing when
 * the parent filesystem keeps answering `ENOENT` (seen with pseudo filesystems
 * such as /proc), which would hang startup instead of letting us fall through to
 * the next candidate. This bounded walk always terminates.
 */
function ensureDirectory(directory: string): void {
  const segments = path.resolve(directory).split(path.sep).filter(Boolean);
  let current: string = path.sep;

  for (const segment of segments) {
    current = path.join(current, segment);

    let exists = false;
    try {
      exists = fs.statSync(current).isDirectory();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
    }

    if (exists) continue;
    if (fs.existsSync(current)) {
      throw new Error(`${current} exists but is not a directory`);
    }
    fs.mkdirSync(current);
  }
}

/**
 * Opens the first candidate location that is actually usable. A read-only or
 * missing mount must not silently degrade to a throwaway in-memory database on
 * the first attempt, so every candidate gets a real write test before the
 * in-memory database is chosen as a last resort.
 */
function openDatabase(DatabaseSync: SqliteModule["DatabaseSync"]): {
  database: SqliteDatabase;
  location: string;
} {
  for (const candidate of candidatePaths()) {
    if (candidate === IN_MEMORY_LOCATION) {
      logger.warn("No persistent SQLite location configured; using an in-memory database");
      return { database: new DatabaseSync(IN_MEMORY_LOCATION), location: IN_MEMORY_LOCATION };
    }

    try {
      ensureDirectory(path.dirname(candidate));
      const database = new DatabaseSync(candidate);
      // `pragma journal_mode = WAL` needs a writable directory; running it here
      // proves the mount is genuinely usable before we commit to it.
      database.exec("pragma journal_mode = WAL");
      return { database, location: candidate };
    } catch (error) {
      logger.warn({ candidate, err: error }, "SQLite location is not usable; trying the next one");
    }
  }

  logger.error("No writable SQLite location found; falling back to an in-memory database");
  return { database: new DatabaseSync(IN_MEMORY_LOCATION), location: IN_MEMORY_LOCATION };
}

function toNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") return Number(value);
  return Number(value ?? 0);
}

function toText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function mapDeposit(row: Record<string, unknown>): DepositRecord {
  return {
    reference: String(row["reference"]),
    email: String(row["email"]),
    amountPesewas: toNumber(row["amount_pesewas"]),
    status: String(row["status"]) as DepositStatus,
    channel: toText(row["channel"]),
    paystackTransactionId: toText(row["paystack_transaction_id"]),
    paidAt: toText(row["paid_at"]),
    createdAt: String(row["created_at"] ?? ""),
  };
}

function mapAdminPackage(row: Record<string, unknown>): AdminPackage {
  return {
    id: String(row["id"]),
    title: String(row["title"]),
    description: toText(row["description"]),
    pricePesewas: toNumber(row["price_kobo"]),
    totalOdds: toText(row["total_odds"]),
    matchCount: row["match_count"] === null || row["match_count"] === undefined
      ? null
      : toNumber(row["match_count"]),
    bettingCode: String(row["betting_code"] ?? ""),
    active: toNumber(row["active"]) === 1,
    createdAt: String(row["created_at"] ?? ""),
  };
}

function mapUser(row: Record<string, unknown>): UserRecord {
  return {
    id: String(row["id"]),
    email: String(row["email"]),
    name: toText(row["name"]),
    createdAt: String(row["created_at"] ?? ""),
  };
}

const ADMIN_PACKAGE_COLUMNS =
  "id, title, description, price_kobo, total_odds, match_count, betting_code, active, created_at";

/**
 * Embedded SQLite backend. Used when DATABASE_URL is not configured so the
 * storefront is data-driven out of the box: the schema is created and the
 * starter catalogue is seeded on first boot.
 */
export function createSqliteStore(): Store {
  let database: SqliteDatabase | null = null;
  let location = "";

  function open(): SqliteDatabase {
    if (database) return database;

    const { DatabaseSync } = loadSqlite();
    const opened = openDatabase(DatabaseSync);
    database = opened.database;
    location = opened.location;

    database.exec("pragma foreign_keys = ON");
    return database;
  }

  return {
    kind: "sqlite",

    async bootstrap(): Promise<void> {
      const db = open();

      for (const statement of SCHEMA_STATEMENTS) {
        db.exec(statement);
      }

      const insert = db.prepare(
        `insert or ignore into packages
          (id, title, description, price_kobo, total_odds, match_count, betting_code, active)
         values (?, ?, ?, ?, ?, ?, ?, 1)`,
      );

      let seeded = 0;
      for (const pkg of SEED_PACKAGES) {
        const result = insert.run(
          pkg.id,
          pkg.title,
          pkg.description,
          pkg.priceKobo,
          pkg.totalOdds,
          pkg.matchCount,
          pkg.bettingCode,
        ) as { changes?: number | bigint } | undefined;
        seeded += Number(result?.changes ?? 0);
      }

      logger.info({ backend: "sqlite", location, seeded }, "Database ready");
    },

    // --- Customer accounts ------------------------------------------------
    async createUser(input: CreateUserInput): Promise<UserRecord | "email_taken"> {
      const db = open();
      const email = input.email.trim().toLowerCase();

      const existing = db.prepare("select id from users where email = ? limit 1").get(email);
      if (existing) return "email_taken";

      const id = randomUUID();
      try {
        db.prepare("insert into users (id, email, name, password_hash) values (?, ?, ?, ?)").run(
          id,
          email,
          input.name,
          input.passwordHash,
        );
      } catch {
        // A concurrent registration won the unique email index.
        return "email_taken";
      }

      const row = db
        .prepare("select id, email, name, created_at from users where id = ? limit 1")
        .get(id);

      if (!row) throw new Error("User insert did not return a row");
      return mapUser(row);
    },

    async findUserByEmail(email: string): Promise<UserWithSecret | null> {
      const row = open()
        .prepare(
          "select id, email, name, password_hash, created_at from users where email = ? limit 1",
        )
        .get(email.trim().toLowerCase());

      if (!row) return null;
      return { user: mapUser(row), passwordHash: String(row["password_hash"]) };
    },

    async findUserById(id: string): Promise<UserRecord | null> {
      const row = open()
        .prepare("select id, email, name, created_at from users where id = ? limit 1")
        .get(id);

      return row ? mapUser(row) : null;
    },

    async listAccountOrders(email: string, limit: number): Promise<AccountOrder[]> {
      const rows = open()
        .prepare(
          `select o.reference, p.title, o.amount_kobo, o.status, o.paid_at, o.created_at
             from orders o
             join packages p on p.id = o.package_id
            where lower(o.customer_email) = ?
            order by o.created_at desc
            limit ?`,
        )
        .all(email.trim().toLowerCase(), limit);

      return rows.map((row) => ({
        reference: String(row["reference"]),
        title: String(row["title"]),
        amountKobo: toNumber(row["amount_kobo"]),
        status: String(row["status"]) as OrderStatus,
        paidAt: row["paid_at"] === null || row["paid_at"] === undefined ? null : String(row["paid_at"]),
        createdAt: row["created_at"] === null || row["created_at"] === undefined ? "" : String(row["created_at"]),
      }));
    },

    async listAccountCodes(email: string, limit: number): Promise<AccountCode[]> {
      const rows = open()
        .prepare(
          `select o.reference, p.title, p.betting_code, o.paid_at
             from orders o
             join packages p on p.id = o.package_id
            where lower(o.customer_email) = ? and o.status = 'paid'
            order by o.paid_at desc, o.created_at desc
            limit ?`,
        )
        .all(email.trim().toLowerCase(), limit);

      return rows.map((row) => ({
        reference: String(row["reference"]),
        title: String(row["title"]),
        code: String(row["betting_code"]),
        paidAt: row["paid_at"] === null || row["paid_at"] === undefined ? null : String(row["paid_at"]),
      }));
    },

    async listActivePackages(): Promise<StorePackage[]> {
      const rows = open()
        .prepare(
          `select id, title, description, price_kobo, total_odds, match_count
             from packages
            where active = 1
            order by price_kobo asc`,
        )
        .all();

      return rows.map((row) => ({
        id: String(row["id"]),
        title: String(row["title"]),
        description: row["description"] === null ? null : String(row["description"]),
        price_kobo: toNumber(row["price_kobo"]),
        total_odds: row["total_odds"] === null ? null : String(row["total_odds"]),
        match_count: row["match_count"] === null || row["match_count"] === undefined
          ? null
          : toNumber(row["match_count"]),
      }));
    },

    async findActivePackage(id: string): Promise<StorePackagePrice | null> {
      const row = open()
        .prepare("select id, price_kobo from packages where id = ? and active = 1 limit 1")
        .get(id);

      if (!row) return null;
      return { id: String(row["id"]), priceKobo: toNumber(row["price_kobo"]) };
    },

    async listAllPackages(): Promise<AdminPackage[]> {
      const rows = open()
        .prepare(
          `select ${ADMIN_PACKAGE_COLUMNS}
             from packages
            order by created_at desc, title asc`,
        )
        .all();

      return rows.map(mapAdminPackage);
    },

    async createPackage(input: CreatePackageInput): Promise<AdminPackage> {
      const db = open();
      const id = randomUUID();

      db.prepare(
        `insert into packages
          (id, title, description, price_kobo, total_odds, match_count, betting_code, active)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.title,
        input.description,
        input.pricePesewas,
        input.totalOdds,
        input.matchCount,
        input.bettingCode,
        input.active ? 1 : 0,
      );

      const row = db
        .prepare(`select ${ADMIN_PACKAGE_COLUMNS} from packages where id = ? limit 1`)
        .get(id);

      if (!row) throw new Error("Package insert did not return a row");
      return mapAdminPackage(row);
    },

    async updatePackage(id: string, patch: UpdatePackageInput): Promise<AdminPackage | null> {
      const db = open();
      const sets: string[] = [];
      const params: unknown[] = [];

      if (patch.title !== undefined) {
        sets.push("title = ?");
        params.push(patch.title);
      }
      if (patch.description !== undefined) {
        sets.push("description = ?");
        params.push(patch.description);
      }
      if (patch.pricePesewas !== undefined) {
        sets.push("price_kobo = ?");
        params.push(patch.pricePesewas);
      }
      if (patch.totalOdds !== undefined) {
        sets.push("total_odds = ?");
        params.push(patch.totalOdds);
      }
      if (patch.matchCount !== undefined) {
        sets.push("match_count = ?");
        params.push(patch.matchCount);
      }
      if (patch.bettingCode !== undefined) {
        sets.push("betting_code = ?");
        params.push(patch.bettingCode);
      }
      if (patch.active !== undefined) {
        sets.push("active = ?");
        params.push(patch.active ? 1 : 0);
      }

      if (sets.length > 0) {
        db.prepare(`update packages set ${sets.join(", ")} where id = ?`).run(...params, id);
      }

      const row = db
        .prepare(`select ${ADMIN_PACKAGE_COLUMNS} from packages where id = ? limit 1`)
        .get(id);

      return row ? mapAdminPackage(row) : null;
    },

    async deletePackage(id: string): Promise<DeletePackageOutcome> {
      const db = open();

      const existing = db.prepare("select id from packages where id = ? limit 1").get(id);
      if (!existing) return "not_found";

      // Orders keep a foreign key to the package, so a sold code is retired by
      // deactivating it instead of deleting the history behind it.
      const orders = db
        .prepare("select count(*) as n from orders where package_id = ?")
        .get(id);
      if (toNumber(orders?.["n"]) > 0) return "has_orders";

      db.prepare("delete from packages where id = ?").run(id);
      return "deleted";
    },

    async createOrder(input: CreateOrderInput): Promise<void> {
      open()
        .prepare(
          `insert into orders (id, reference, package_id, customer_email, amount_kobo, status)
           values (?, ?, ?, ?, ?, 'pending')`,
        )
        .run(
          randomUUID(),
          input.reference,
          input.packageId,
          input.customerEmail.trim().toLowerCase(),
          input.amountKobo,
        );
    },

    async updateOrderStatus(
      reference: string,
      status: OrderStatus,
      currentStatus?: OrderStatus,
    ): Promise<void> {
      const db = open();
      if (currentStatus) {
        db.prepare("update orders set status = ? where reference = ? and status = ?").run(
          status,
          reference,
          currentStatus,
        );
        return;
      }
      db.prepare("update orders set status = ? where reference = ?").run(status, reference);
    },

    async getOrderSummary(reference: string): Promise<OrderSummary | null> {
      const row = open()
        .prepare("select id, amount_kobo, status from orders where reference = ? limit 1")
        .get(reference);

      if (!row) return null;
      return {
        id: String(row["id"]),
        amountKobo: toNumber(row["amount_kobo"]),
        status: String(row["status"]) as OrderStatus,
      };
    },

    async markOrderPaid(input: {
      reference: string;
      transactionId?: string | number | null;
    }): Promise<boolean> {
      const result = open()
        .prepare(
          `update orders
              set status = 'paid',
                  paid_at = datetime('now'),
                  paystack_transaction_id = ?
            where reference = ? and status <> 'paid'`,
        )
        .run(
          input.transactionId === undefined || input.transactionId === null
            ? null
            : String(input.transactionId),
          input.reference,
        ) as { changes?: number | bigint } | undefined;

      return Number(result?.changes ?? 0) > 0;
    },

    async lookupOrder(input: { reference: string; email: string }): Promise<OrderLookup | null> {
      const row = open()
        .prepare(
          `select o.status as status, p.title as title, p.betting_code as code
             from orders o
             join packages p on p.id = o.package_id
            where o.reference = ? and lower(o.customer_email) = ?
            limit 1`,
        )
        .get(input.reference, input.email.trim().toLowerCase());

      if (!row) return null;
      return {
        status: String(row["status"]) as OrderStatus,
        title: String(row["title"]),
        code: String(row["code"]),
      };
    },

    async createDeposit(input: CreateDepositInput): Promise<void> {
      open()
        .prepare(
          `insert into deposits (id, reference, email, amount_pesewas, status, channel)
           values (?, ?, ?, ?, 'pending', ?)`,
        )
        .run(
          randomUUID(),
          input.reference,
          input.email.trim().toLowerCase(),
          input.amountPesewas,
          input.channel,
        );
    },

    async getDeposit(reference: string): Promise<DepositRecord | null> {
      const row = open()
        .prepare(
          `select reference, email, amount_pesewas, status, channel,
                  paystack_transaction_id, paid_at, created_at
             from deposits
            where reference = ?
            limit 1`,
        )
        .get(reference);
      return row ? mapDeposit(row) : null;
    },

    async updateDepositStatus(
      reference: string,
      status: DepositStatus,
      currentStatus?: DepositStatus,
    ): Promise<void> {
      if (currentStatus) {
        open()
          .prepare(`update deposits set status = ? where reference = ? and status = ?`)
          .run(status, reference, currentStatus);
        return;
      }
      open().prepare(`update deposits set status = ? where reference = ?`).run(status, reference);
    },

    async creditDeposit(input: CreditDepositInput): Promise<CreditOutcome> {
      const db = open();
      // BEGIN IMMEDIATE takes the write lock up front, so two concurrent
      // callers (webhook + verify) cannot both pass the status check.
      db.exec("begin immediate");
      try {
        const row = db
          .prepare(`select email, amount_pesewas, status from deposits where reference = ? limit 1`)
          .get(input.reference);

        if (!row) {
          db.exec("rollback");
          return "not_found";
        }

        const email = String(row["email"]);
        const amountPesewas = toNumber(row["amount_pesewas"]);
        const status = String(row["status"]) as DepositStatus;

        if (status === "success") {
          db.exec("rollback");
          return "already_credited";
        }

        if (
          typeof input.amountPesewas === "number" &&
          Number.isFinite(input.amountPesewas) &&
          input.amountPesewas !== amountPesewas
        ) {
          db.exec("rollback");
          return "amount_mismatch";
        }

        const inserted = db
          .prepare(
            `insert or ignore into wallet_credits (id, deposit_reference, email, amount_pesewas)
             values (?, ?, ?, ?)`,
          )
          .run(randomUUID(), input.reference, email, amountPesewas) as
          | { changes?: number | bigint }
          | undefined;

        if (Number(inserted?.changes ?? 0) === 0) {
          db.exec("rollback");
          return "already_credited";
        }

        db.prepare(
          `update deposits
              set status = 'success',
                  paid_at = datetime('now'),
                  paystack_transaction_id = ?
            where reference = ?`,
        ).run(
          input.transactionId === undefined || input.transactionId === null
            ? null
            : String(input.transactionId),
          input.reference,
        );

        db.prepare(
          `insert into wallets (email, balance_pesewas, updated_at)
           values (?, ?, datetime('now'))
           on conflict(email) do update
             set balance_pesewas = wallets.balance_pesewas + excluded.balance_pesewas,
                 updated_at = datetime('now')`,
        ).run(email, amountPesewas);

        db.exec("commit");
        return "credited";
      } catch (error) {
        try {
          db.exec("rollback");
        } catch {
          // The transaction was already rolled back.
        }
        throw error;
      }
    },

    async listDeposits(email: string, limit: number): Promise<DepositRecord[]> {
      const rows = open()
        .prepare(
          `select reference, email, amount_pesewas, status, channel,
                  paystack_transaction_id, paid_at, created_at
             from deposits
            where email = ?
            order by created_at desc, reference desc
            limit ?`,
        )
        .all(email.trim().toLowerCase(), limit);
      return rows.map(mapDeposit);
    },

    async getWallet(email: string): Promise<WalletSummary> {
      const normalised = email.trim().toLowerCase();
      const row = open()
        .prepare(`select balance_pesewas from wallets where email = ? limit 1`)
        .get(normalised);
      return {
        email: normalised,
        balancePesewas: row ? toNumber(row["balance_pesewas"]) : 0,
      };
    },
  };
}
