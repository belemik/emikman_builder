import { join } from 'node:path';
import { HERO_HEADING, type HeadingProvider, type HeadingRequest } from './gateway';
import { openBudgetDatabase, type BudgetAttempt, type FakeUsage } from './usage-ledger';

/** Deterministic fixture for the synthetic event page. */
export function fakeHeadingProvider(value: string | ((heading: string) => string)): HeadingProvider {
  return { async suggest(request) {
    const replacement = typeof value === 'string' ? value : value(request.heading);
    return JSON.stringify({ path: HERO_HEADING, value: replacement });
  } };
}

/** Fake acceptance evidence lives outside the application ledger and survives its process. */
export function createFakeBudgetProvider(directory: string, id: string, fresh: boolean,
  value: string | ((heading: string) => string)) {
  const db = openBudgetDatabase(join(directory, 'ai-fake-evidence.sqlite'), fresh);
  try {
    if (fresh) {
      db.exec(`PRAGMA user_version=1;
        CREATE TABLE binding (id TEXT PRIMARY KEY) STRICT;
        CREATE TABLE usage (attempt TEXT PRIMARY KEY, digest TEXT NOT NULL, units INTEGER NOT NULL CHECK(units>=0)) STRICT;`);
      db.prepare('INSERT INTO binding VALUES(?)').run(id);
    }
    const bindings = db.prepare('SELECT id FROM binding').all();
    if (db.prepare('PRAGMA user_version').get()?.user_version !== 1 || bindings.length !== 1 || bindings[0]?.id !== id) {
      throw Error('AI_FAKE_EVIDENCE_BINDING');
    }
    const provider = fakeHeadingProvider(value);
    return {
      async send(attempt: BudgetAttempt, request: HeadingRequest, signal: AbortSignal) {
        const usage: FakeUsage = { ...attempt, units: 3 };
        db.prepare('INSERT INTO usage VALUES(?,?,?)').run(usage.attemptId, usage.digest, usage.units);
        return { raw: await provider.suggest(request, { model: 'fake-heading-v1', maxOutputTokens: 128, signal }), usage };
      },
      readUsage(attempt: BudgetAttempt): FakeUsage | undefined {
        const row = db.prepare('SELECT digest,units FROM usage WHERE attempt=?').get(attempt.attemptId);
        if (typeof row?.digest === 'string' && typeof row.units === 'number') {
          return { attemptId: attempt.attemptId, digest: row.digest, units: row.units };
        }
      },
      close: () => db.close(),
    };
  } catch (error) { db.close(); throw error; }
}
