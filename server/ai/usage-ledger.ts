import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { HeadingBudgetSnapshot, HeadingBudgetStatus } from '../../src/projects/heading-proposal.dto';

export type AttemptState = 'RESERVED' | 'DISPATCHING' | 'UNKNOWN' | 'SETTLED' | 'RELEASED';
type Scope = { account: string; projectId: string };
export type BudgetCommand = Scope & { operationId: string; digest: string };
export type BudgetAttempt = { attemptId: string; digest: string };
export type FakeUsage = BudgetAttempt & { units: number };

type Row = {
  attempt_id: string; digest: string; state: AttemptState; reserved: number; charged: number | null;
};
type Admission = { kind: 'admitted'; attempt: BudgetAttempt } | { kind: 'limit' | 'status' | 'conflict' | 'blocked' | 'denied' | 'refused' };
type Policy = { id: string; cap: number; reserve: number };

// Also used for the independent, local Fake Provider evidence store.
export function openBudgetDatabase(path: string, fresh: boolean): DatabaseSync {
  const parent = dirname(path), owner = process.getuid?.(), directory = lstatSync(parent);
  if (realpathSync(parent) !== parent || !directory.isDirectory() || directory.uid !== owner
    || (directory.mode & 0o777) !== 0o700) throw Error('AI_BUDGET_DIRECTORY');
  if (fresh) closeSync(openSync(path, 'wx', 0o600));
  for (const [file, required] of [[path, true], [path + '-wal', false], [path + '-shm', false]] as const) {
    try {
      const metadata = lstatSync(file);
      if (!metadata.isFile() || metadata.nlink !== 1 || metadata.uid !== owner
        || (metadata.mode & 0o777) !== 0o600) throw Error('AI_BUDGET_FILE');
    } catch (error) {
      if (required || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const db = new DatabaseSync(path, { allowExtension: false, enableForeignKeyConstraints: true });
  try {
    db.exec('PRAGMA busy_timeout=100; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
    if (fresh) db.exec('PRAGMA journal_mode=WAL');
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal'
      || db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw Error('AI_BUDGET_INTEGRITY');
    return db;
  } catch (error) { db.close(); throw error; }
}

const refusalSchema = `
  CREATE TABLE refused_operations (
    operation_id TEXT PRIMARY KEY, account TEXT NOT NULL, project TEXT NOT NULL
  ) STRICT;
  PRAGMA user_version=2;
`;

const maxUnits = 1_000_000_000;
const integerUnits = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= maxUnits;

export class UsageLedger {
  private readonly db: DatabaseSync;

  constructor(directory: string, private readonly policy: Readonly<Policy>, fresh: boolean) {
    if (!integerUnits(policy.reserve) || !integerUnits(policy.cap) || !policy.reserve) throw Error('AI_BUDGET_POLICY');
    const db = this.db = openBudgetDatabase(join(directory, 'ai-budget.sqlite'), fresh);
    try {
      if (fresh) this.transaction(() => {
        db.exec(`
          CREATE TABLE policy (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL,
            cap INTEGER NOT NULL CHECK(cap BETWEEN 0 AND 1000000000),
            reserve INTEGER NOT NULL CHECK(reserve BETWEEN 1 AND 1000000000),
            blocked INTEGER NOT NULL DEFAULT 0 CHECK(blocked IN (0,1))
          ) STRICT;
          CREATE TABLE attempts (
            attempt_id TEXT PRIMARY KEY, account TEXT NOT NULL, project TEXT NOT NULL,
            operation_id TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('RESERVED','DISPATCHING','UNKNOWN','SETTLED','RELEASED')),
            reserved INTEGER NOT NULL CHECK(reserved BETWEEN 1 AND 1000000000),
            charged INTEGER CHECK(charged BETWEEN 0 AND reserved),
            CHECK((state='SETTLED' AND charged IS NOT NULL AND charged>0)
              OR (state='RELEASED' AND charged IS NOT NULL AND charged=0)
              OR (state IN ('RESERVED','DISPATCHING','UNKNOWN') AND charged IS NULL))
          ) STRICT;
          CREATE INDEX attempts_scope ON attempts(account,project);
          CREATE TABLE events (
            attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id), kind TEXT NOT NULL,
            units INTEGER, recorded_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY(attempt_id,kind)
          ) STRICT;
          CREATE UNIQUE INDEX one_final_event ON events(attempt_id)
            WHERE kind IN ('SETTLED','RELEASED','RELEASED_UNSENT');
        `);
        db.prepare('INSERT INTO policy(singleton,id,cap,reserve) VALUES(1,?,?,?)').run(policy.id, policy.cap, policy.reserve);
        db.exec(refusalSchema);
      });
      const schemaVersion = () => db.prepare('PRAGMA user_version').get()?.user_version;
      const version = schemaVersion();
      const stored = db.prepare('SELECT id,cap,reserve FROM policy WHERE singleton=1').get();
      if ((version !== 1 && version !== 2) || stored?.id !== policy.id
        || stored?.cap !== policy.cap || stored?.reserve !== policy.reserve
        || db.prepare('PRAGMA foreign_key_check').all().length) throw Error('AI_BUDGET_BINDING');
      if (version === 1) this.transaction(() => {
        if (schemaVersion() === 1) db.exec(refusalSchema);
      });
    } catch (error) { db.close(); throw error; }
  }

  close() { this.db.close(); }

  private transaction<T>(work: () => T, begin: 'BEGIN' | 'BEGIN IMMEDIATE' = 'BEGIN IMMEDIATE'): T {
    this.db.exec(begin);
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private row(attemptId: string) {
    return this.db.prepare('SELECT * FROM attempts WHERE attempt_id=?').get(attemptId) as Row | undefined;
  }

  private event(attemptId: string, kind: string, units: number | null = null) {
    this.db.prepare('INSERT INTO events(attempt_id,kind,units) VALUES(?,?,?)').run(attemptId, kind, units);
  }

  private remaining() {
    const used = this.db.prepare('SELECT coalesce(sum(coalesce(charged,reserved)),0) AS units FROM attempts').get()?.units;
    if (typeof used !== 'number' || !integerUnits(used) || used > this.policy.cap) throw Error('AI_BUDGET_BALANCE');
    return this.policy.cap - used;
  }

  reserve(command: BudgetCommand): Admission {
    return this.transaction(() => {
      const previous = this.db.prepare('SELECT account,project,digest FROM attempts WHERE operation_id=?')
        .get(command.operationId);
      if (previous) {
        if (previous.account !== command.account || previous.project !== command.projectId) return { kind: 'denied' };
        return { kind: previous.digest === command.digest ? 'status' : 'conflict' };
      }
      const refused = this.db.prepare('SELECT account,project FROM refused_operations WHERE operation_id=?').get(command.operationId);
      if (refused) return { kind: refused.account === command.account && refused.project === command.projectId ? 'refused' : 'denied' };
      if (this.scopePending(command) || this.blocked()) return { kind: 'blocked' };
      if (this.remaining() < this.policy.reserve) return { kind: 'limit' };
      const attempt = { attemptId: randomUUID(), digest: command.digest };
      this.db.prepare("INSERT INTO attempts VALUES(?,?,?,?,?,'RESERVED',?,NULL)")
        .run(attempt.attemptId, command.account, command.projectId, command.operationId, command.digest, this.policy.reserve);
      this.event(attempt.attemptId, 'RESERVED');
      return { kind: 'admitted', attempt };
    });
  }

  claim(attempt: BudgetAttempt): boolean {
    return this.transaction(() => {
      const changed = this.db.prepare(`UPDATE attempts SET state='DISPATCHING' WHERE attempt_id=? AND digest=?
        AND state='RESERVED' AND (SELECT blocked FROM policy WHERE singleton=1)=0`).run(attempt.attemptId, attempt.digest);
      if (changed.changes !== 1) return false;
      this.event(attempt.attemptId, 'DISPATCHING');
      return true;
    });
  }

  unknown(attempt: BudgetAttempt) {
    this.transaction(() => {
      if (this.db.prepare("UPDATE attempts SET state='UNKNOWN' WHERE attempt_id=? AND digest=? AND state='DISPATCHING'")
        .run(attempt.attemptId, attempt.digest).changes) this.event(attempt.attemptId, 'UNKNOWN');
    });
  }

  releaseUnsent(attempt: BudgetAttempt) {
    this.transaction(() => {
      if (this.db.prepare("UPDATE attempts SET state='RELEASED',charged=0 WHERE attempt_id=? AND digest=? AND state='RESERVED'")
        .run(attempt.attemptId, attempt.digest).changes) this.event(attempt.attemptId, 'RELEASED_UNSENT', 0);
    });
  }

  settle(attempt: BudgetAttempt, usage: FakeUsage): boolean {
    return this.transaction(() => {
      const current = this.row(attempt.attemptId);
      if (!current || current.digest !== attempt.digest || current.state === 'RESERVED') return false;
      const matches = usage.attemptId === attempt.attemptId && usage.digest === attempt.digest;
      const valid = matches && integerUnits(usage.units) && usage.units <= current.reserved;
      if (valid && current.charged === usage.units) return true;
      if (!valid || current.charged !== null) {
        this.db.prepare('UPDATE policy SET blocked=1 WHERE singleton=1').run();
        if (matches && Number.isSafeInteger(usage.units) && usage.units > current.reserved) {
          this.db.prepare(`INSERT INTO events(attempt_id,kind,units) VALUES(?,'OVER_RESERVE',?)
            ON CONFLICT(attempt_id,kind) DO UPDATE SET units=excluded.units,recorded_at=excluded.recorded_at
            WHERE excluded.units>events.units`).run(attempt.attemptId, usage.units);
        } else {
          this.db.prepare("INSERT OR IGNORE INTO events(attempt_id,kind,units) VALUES(?,'EVIDENCE_CONFLICT',?)")
            .run(attempt.attemptId, matches && Number.isSafeInteger(usage.units) ? usage.units : null);
        }
        if (current.state === 'DISPATCHING') {
          this.db.prepare("UPDATE attempts SET state='UNKNOWN' WHERE attempt_id=?").run(attempt.attemptId);
          this.event(attempt.attemptId, 'UNKNOWN');
        }
        return false;
      }
      const state = usage.units === 0 ? 'RELEASED' : 'SETTLED';
      this.db.prepare('UPDATE attempts SET state=?,charged=? WHERE attempt_id=?').run(state, usage.units, attempt.attemptId);
      this.event(attempt.attemptId, state, usage.units);
      return true;
    });
  }

  private scopedRow(scope: Scope, operationId?: string) {
    return (operationId
      ? this.db.prepare('SELECT * FROM attempts WHERE account=? AND project=? AND operation_id=?').get(scope.account, scope.projectId, operationId)
      : this.db.prepare(`SELECT * FROM attempts WHERE account=? AND project=?
        ORDER BY (state IN ('RESERVED','DISPATCHING','UNKNOWN')) DESC, rowid DESC LIMIT 1`).get(scope.account, scope.projectId)) as Row | undefined;
  }

  private attemptStatus(row: Row | undefined, blocked: boolean): HeadingBudgetStatus {
    if (!row) return { state: blocked ? 'BLOCKED' : 'NONE' };
    if (row.state === 'SETTLED' || row.state === 'RELEASED') return { state: row.state, units: row.charged! };
    return { state: 'UNKNOWN' };
  }

  private scopePending(scope: Scope): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM attempts WHERE account=? AND project=? AND state IN ('RESERVED','DISPATCHING','UNKNOWN')")
      .get(scope.account, scope.projectId));
  }

  private blocked(): boolean {
    return this.db.prepare('SELECT blocked FROM policy WHERE singleton=1').get()?.blocked !== 0;
  }

  private operationStatus(scope: Scope, operationId: string | undefined, row: Row | undefined, blocked: boolean): HeadingBudgetStatus {
    if (!row && operationId && this.db.prepare('SELECT 1 FROM refused_operations WHERE operation_id=? AND account=? AND project=?')
      .get(operationId, scope.account, scope.projectId)) return { state: 'NOT_ADMITTED' };
    return this.attemptStatus(row, blocked);
  }

  status(scope: Scope, operationId?: string): HeadingBudgetStatus {
    return this.operationStatus(scope, operationId, this.scopedRow(scope, operationId), this.blocked());
  }

  snapshot(scope: Scope, operationId?: string, confirmUnregistered = false): HeadingBudgetSnapshot {
    const read = (): HeadingBudgetSnapshot => {
      const row = this.scopedRow(scope, operationId);
      const blocked = this.blocked();
      return {
        status: this.operationStatus(scope, operationId, row, blocked),
        quote: {
          reserveUnits: this.policy.reserve,
          // A quote reveals eligibility, not other projects' or accounts' share of the test balance.
          reserveAvailable: !blocked && !this.scopePending(scope) && this.remaining() >= this.policy.reserve,
          heldUnits: row && row.charged === null ? row.reserved : 0,
        },
      };
    };
    const snapshot = this.transaction(read, 'BEGIN');
    if (!confirmUnregistered || !operationId || snapshot.status.state !== 'NONE') return snapshot;
    return this.transaction(() => {
      // Only a committed refusal can retire an absent ID. Reservation checks this
      // fence under the same writer lock. Every dispatch requires a durable attempt.
      this.db.prepare(`INSERT INTO refused_operations(operation_id,account,project)
        SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM attempts WHERE operation_id=?)
        AND (SELECT blocked FROM policy WHERE singleton=1)=0 ON CONFLICT(operation_id) DO NOTHING`)
        .run(operationId, scope.account, scope.projectId, operationId);
      return read();
    });
  }

  recover(readUsage: (attempt: BudgetAttempt) => FakeUsage | undefined) {
    const pending = this.db.prepare("SELECT * FROM attempts WHERE state IN ('RESERVED','DISPATCHING','UNKNOWN')").all() as Row[];
    for (const row of pending) {
      const attempt = { attemptId: row.attempt_id, digest: row.digest };
      if (row.state === 'RESERVED') this.releaseUnsent(attempt);
      else {
        const usage = readUsage(attempt);
        if (usage) this.settle(attempt, usage);
        else this.unknown(attempt);
      }
    }
  }
}
