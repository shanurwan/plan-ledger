import { DatabaseSync } from 'node:sqlite'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, site TEXT NOT NULL, expires_at INTEGER NOT NULL,
  family TEXT -- the sign-in it was made from, when a website signed the visitor in
) STRICT;

-- A site's sign-in. Each refresh token works once; the next one stays in the same family.
CREATE TABLE IF NOT EXISTS refresh_tokens (
  hash TEXT PRIMARY KEY, family TEXT NOT NULL, account_id TEXT NOT NULL, site TEXT NOT NULL, site_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS refresh_tokens_family ON refresh_tokens (family);

-- The last state read from each store. One account can have a row in more than one store.
CREATE TABLE IF NOT EXISTS subscriptions (
  store TEXT NOT NULL, store_id TEXT NOT NULL, account_id TEXT NOT NULL, plan TEXT NOT NULL,
  status TEXT NOT NULL, period_start INTEGER NOT NULL, period_end INTEGER NOT NULL,
  replaces TEXT, unpaid_since INTEGER, checked_at INTEGER NOT NULL,
  PRIMARY KEY (store, store_id)
) STRICT;
CREATE INDEX IF NOT EXISTS subscriptions_account ON subscriptions (account_id);

CREATE TABLE IF NOT EXISTS store_events (
  store TEXT NOT NULL, event_id TEXT NOT NULL, store_id TEXT NOT NULL,
  received_at INTEGER NOT NULL, processed_at INTEGER,
  PRIMARY KEY (store, event_id)
) STRICT;

-- spent: charged to the user. held: reserved by answers still being written.
-- stop_loss: what stopped answers cost us beyond what they were charged.
CREATE TABLE IF NOT EXISTS budgets (
  account_id TEXT NOT NULL, period_start INTEGER NOT NULL,
  spent INTEGER NOT NULL DEFAULT 0 CHECK (spent >= 0), held INTEGER NOT NULL DEFAULT 0 CHECK (held >= 0),
  stop_loss INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, period_start)
) STRICT;

-- What the user asked for: one row and one charge, however many attempts it took.
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, idem_key TEXT NOT NULL, body_hash TEXT NOT NULL,
  period_start INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('open', 'settled')),
  held INTEGER NOT NULL, charged INTEGER NOT NULL DEFAULT 0, runs INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, settled_at INTEGER,
  UNIQUE (account_id, idem_key)
) STRICT;
CREATE INDEX IF NOT EXISTS requests_open ON requests (state) WHERE state = 'open';

-- What we sent to a provider: one row per call, including the calls nobody is charged for.
CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY, request_id TEXT NOT NULL REFERENCES requests (id),
  provider TEXT NOT NULL, model TEXT NOT NULL, provider_ref TEXT,
  outcome TEXT NOT NULL, usage_source TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  cost INTEGER NOT NULL DEFAULT 0, billed INTEGER,
  started_at INTEGER NOT NULL, ended_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS attempts_request ON attempts (request_id);
CREATE UNIQUE INDEX IF NOT EXISTS attempts_ref ON attempts (provider, provider_ref) WHERE provider_ref IS NOT NULL;
`

export type Db = DatabaseSync

export function openDb(path: string): Db {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
  db.exec(SCHEMA)
  return db
}

/** Runs fn in one write transaction. fn must be synchronous. */
export function tx<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}
