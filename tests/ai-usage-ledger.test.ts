import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createFakeBudgetProvider } from '../server/ai/fake-provider';
import { HERO_HEADING, IMPROVE_HEADING } from '../server/ai/gateway';
import { UsageLedger, type BudgetAttempt, type BudgetCommand } from '../server/ai/usage-ledger';

const request = { task: IMPROVE_HEADING, path: HERO_HEADING, heading: 'Synthetic fixture' } as const;
const command = (projectId = 'project-a', account = 'owner-a'): BudgetCommand => ({
  account, projectId, operationId: randomUUID(), digest: 'c'.repeat(64),
});
const policy = { id: 'synthetic-fixture', cap: 10, reserve: 6 };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'zarya-ai-ledger-test-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return {
    dir,
    ledger: (fresh = false) => new UsageLedger(dir, policy, fresh),
    fake: (fresh = false) => createFakeBudgetProvider(dir, policy.id, fresh, 'Proposed synthetic heading'),
  };
}

function admitted(ledger: UsageLedger, input: BudgetCommand): BudgetAttempt {
  const admission = ledger.reserve(input);
  assert.equal(admission.kind, 'admitted');
  return admission.attempt;
}

function report(t: TestContext, directory: string, stage: string, expected: {
  providerCalls: number; reservations: number; debits: number; remaining: number; states: string; anomalies?: number;
}) {
  const ledger = new DatabaseSync(join(directory, 'ai-budget.sqlite'), { readOnly: true });
  const provider = new DatabaseSync(join(directory, 'ai-fake-evidence.sqlite'), { readOnly: true });
  try {
    const row = ledger.prepare(`SELECT
      (SELECT count(*) FROM events WHERE kind='RESERVED') AS reservations,
      (SELECT count(*) FROM events WHERE kind='SETTLED') AS debits,
      (SELECT count(*) FROM events WHERE kind IN ('EVIDENCE_CONFLICT','OVER_RESERVE')) AS anomalies,
      (SELECT cap FROM policy)-coalesce(sum(coalesce(charged,reserved)),0) AS remaining,
      coalesce(group_concat(state,','),'EMPTY') AS states FROM (SELECT * FROM attempts ORDER BY rowid)`).get();
    const snapshot = { ...row, providerCalls: provider.prepare('SELECT count(*) AS n FROM usage').get()?.n };
    assert.deepEqual(snapshot, { anomalies: 0, ...expected });
    t.diagnostic(JSON.stringify({ stage, ...snapshot, documentWrites: 0, documentBoundary: 'not invoked by ledger harness' }));
  } finally { provider.close(); ledger.close(); }
}

function launch(directory: string, stage: string, input: BudgetCommand) {
  const modules = [new URL('../server/ai/usage-ledger.ts', import.meta.url).href,
    new URL('../server/ai/fake-provider.ts', import.meta.url).href];
  const program = `
    import { UsageLedger } from ${JSON.stringify(modules[0])};
    import { createFakeBudgetProvider } from ${JSON.stringify(modules[1])};
    import assert from 'node:assert/strict';
    import { once } from 'node:events';
    const dir = ${JSON.stringify(directory)};
    const policy = ${JSON.stringify(policy)};
    const stage = ${JSON.stringify(stage)};
    const command = ${JSON.stringify(input)};
    const ledger = new UsageLedger(dir, policy, false);
    const fake = createFakeBudgetProvider(dir, policy.id, false, 'Fixture');
    const stop = async message => {
      process.send(message);
      await once(process, 'message');
    };
    const races = stage === 'race' || stage === 'reserve-refusal-race';
    if (stage === 'refusal-race') {
      await stop('ready');
      process.send(ledger.snapshot(command, command.operationId, true).status.state);
    } else {
      if (races) await stop('ready');
      const admission = ledger.reserve(command);
      if (admission.kind !== 'admitted') {
        assert.ok(admission.kind === 'limit' || (stage === 'reserve-refusal-race' && admission.kind === 'refused'));
        process.send(admission.kind);
      } else {
        const attempt = admission.attempt;
        if (stage === 'reserved') await stop('reserved');
        assert.ok(ledger.claim(attempt));
        if (stage === 'claimed') await stop('claimed');
        const pending = fake.send(attempt, ${JSON.stringify(request)}, new AbortController().signal);
        if (stage === 'accepted') await stop('accepted');
        const result = await pending;
        if (stage === 'result') {
          assert.equal(result.usage.units, 3);
          await stop('result');
        }
        if (races) await stop('admitted');
        assert.ok(ledger.settle(attempt, result.usage));
      }
    }
    fake.close(); ledger.close(); process.disconnect();
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exit = once(child, 'exit');
  function next() {
    return Promise.race([
      once(child, 'message').then(([message]) => message),
      exit.then(([code, signal]) => { throw Error('Fixture exited before barrier: ' + code + ' ' + signal); }),
    ]);
  }
  return { child, exit, next };
}

for (const stage of ['reserved', 'claimed', 'accepted', 'result']) test('SIGKILL and reopen at ' + stage, { timeout: 15_000 }, async t => {
  const f = fixture(t);
  f.ledger(true).close(); f.fake(true).close();
  const original = command();
  const { child, exit, next } = launch(f.dir, stage, original);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  assert.equal(await next(), stage);
  const called = stage === 'accepted' || stage === 'result' ? 1 : 0;
  report(t, f.dir, stage + ' barrier', { providerCalls: called, reservations: 1, debits: 0, remaining: 4,
    states: stage === 'reserved' ? 'RESERVED' : 'DISPATCHING' });
  assert.ok(child.kill('SIGKILL'));
  assert.deepEqual(await exit, [null, 'SIGKILL']);

  const ledger = f.ledger();
  const fake = f.fake();
  try {
    const recovered = stage === 'reserved' ? 'RELEASED' : called ? 'SETTLED' : 'UNKNOWN';
    ledger.recover(fake.readUsage);
    const expected = recovered === 'SETTLED' ? { state: recovered, units: 3 }
      : recovered === 'RELEASED' ? { state: recovered, units: 0 } : { state: recovered };
    assert.deepEqual(ledger.status(original, original.operationId), expected);
    assert.deepEqual(ledger.reserve(original), { kind: 'status' });
    if (recovered === 'UNKNOWN') assert.deepEqual(ledger.reserve(command()), { kind: 'blocked' });
    ledger.recover(fake.readUsage);
    assert.deepEqual(ledger.status(original), expected);
    report(t, f.dir, stage + ' reopened twice', {
      providerCalls: called, reservations: 1, debits: called, remaining: called ? 7 : recovered === 'RELEASED' ? 10 : 4, states: recovered,
    });
  } finally { fake.close(); ledger.close(); }
});

test('two processes race for the last reserve, one dispatch and one rejection', { timeout: 15_000 }, async t => {
  const f = fixture(t);
  f.ledger(true).close(); f.fake(true).close();
  const workers = [launch(f.dir, 'race', command()), launch(f.dir, 'race', command('project-b','owner-b'))];
  t.after(() => { for (const { child } of workers) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  assert.deepEqual(await Promise.all(workers.map(worker => worker.next())), ['ready', 'ready']);
  const results = workers.map(worker => worker.next());
  workers.forEach(worker => worker.child.send('start'));
  const admissions = await Promise.all(results);
  assert.deepEqual([...admissions].sort(), ['admitted', 'limit']);
  report(t, f.dir, 'parallel admission', { providerCalls: 1, reservations: 1, debits: 0, remaining: 4, states: 'DISPATCHING' });
  workers[admissions.indexOf('admitted')].child.send('settle');
  assert.deepEqual(await Promise.all(workers.map(worker => worker.exit)), [[0,null],[0,null]]);
  report(t, f.dir, 'parallel after quiet reopen', { providerCalls: 1, reservations: 1, debits: 1, remaining: 7, states: 'SETTLED' });
});

test('reservation and confirmed refusal contend for the same operation across processes', { timeout: 15_000 }, async t => {
  const f = fixture(t);
  f.ledger(true).close(); f.fake(true).close();
  const cmd = command();
  const workers = [launch(f.dir, 'reserve-refusal-race', cmd), launch(f.dir, 'refusal-race', cmd)];
  t.after(() => { for (const { child } of workers) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  assert.deepEqual(await Promise.all(workers.map(worker => worker.next())), ['ready', 'ready']);
  const results = workers.map(worker => worker.next());
  workers.forEach(worker => worker.child.send('start'));
  const [reservation, status] = await Promise.all(results);
  if (reservation === 'admitted') {
    assert.equal(status, 'UNKNOWN');
    workers[0].child.send('settle');
  } else {
    assert.equal(reservation, 'refused');
    assert.equal(status, 'NOT_ADMITTED');
  }
  assert.deepEqual(await Promise.all(workers.map(worker => worker.exit)), [[0,null],[0,null]]);
  report(t, f.dir, 'same ID admission versus refusal', reservation === 'admitted'
    ? { providerCalls: 1, reservations: 1, debits: 1, remaining: 7, states: 'SETTLED' }
    : { providerCalls: 0, reservations: 0, debits: 0, remaining: 10, states: 'EMPTY' });
});

test('reconciliation distinguishes known zero from missing evidence and quarantines an overage', async t => {
  const f = fixture(t);
  let ledger = f.ledger(true);
  f.fake(true).close();
  const first = command();
  try {
    const a = admitted(ledger, first);
    assert.ok(ledger.claim(a));
    ledger.recover(() => undefined);
    assert.deepEqual(ledger.status(first), { state: 'UNKNOWN' });
    report(t, f.dir, 'no evidence', { providerCalls: 0, reservations: 1, debits: 0, remaining: 4, states: 'UNKNOWN' });
    assert.ok(ledger.settle(a, { ...a, units: 0 }));
    assert.ok(ledger.settle(a, { ...a, units: 0 }));
    assert.deepEqual(ledger.status(first, first.operationId), { state: 'RELEASED', units: 0 });
    report(t, f.dir, 'proved zero twice', { providerCalls: 0, reservations: 1, debits: 0, remaining: 10, states: 'RELEASED' });

    const b = admitted(ledger, command());
    assert.ok(ledger.claim(b));
    assert.equal(ledger.settle(b, { ...b, digest: 'd'.repeat(64), units: 0 }), false);
    for (const units of [11, 12, 12, 11]) assert.equal(ledger.settle(b, { ...b, units }), false);
  } finally { ledger.close(); }
  ledger = f.ledger();
  try {
    assert.deepEqual(ledger.reserve(command('project-b')), { kind: 'blocked' });
    assert.deepEqual(ledger.status(command('project-b')), { state: 'BLOCKED' });
    report(t, f.dir, 'overage after reopen', { providerCalls: 0, reservations: 2, debits: 0, remaining: 4,
      states: 'RELEASED,UNKNOWN', anomalies: 2 });
    const sql = new DatabaseSync(join(f.dir, 'ai-budget.sqlite'), { readOnly: true });
    try { assert.equal(sql.prepare("SELECT units FROM events WHERE kind='OVER_RESERVE'").get()?.units, 12); }
    finally { sql.close(); }
  } finally { ledger.close(); }
});

test('duplicate and conflicting digest stay bound to the exact owner and project; missing stores fail closed', async t => {
  const f = fixture(t);
  const ledger = f.ledger(true);
  const fake = f.fake(true);
  const first = command();
  try {
    const a = admitted(ledger, first);
    assert.ok(ledger.claim(a));
    assert.deepEqual(ledger.reserve(first), { kind: 'status' });
    assert.deepEqual(ledger.reserve({ ...first, digest: 'd'.repeat(64) }), { kind: 'conflict' });
    for (const other of [{ ...first, projectId: 'other' }, { ...first, account: 'other' }]) {
      assert.deepEqual(ledger.status(other, first.operationId), { state: 'NONE' });
      assert.deepEqual(ledger.reserve(other), { kind: 'denied' });
    }
    const result = await fake.send(a, request, new AbortController().signal);
    assert.ok(ledger.settle(a, result.usage));
    assert.ok(ledger.settle(a, result.usage));
    assert.deepEqual(ledger.reserve({ ...first, projectId: 'other' }), { kind: 'denied' });
    report(t, f.dir, 'repeat before and after charge', { providerCalls: 1, reservations: 1, debits: 1, remaining: 7, states: 'SETTLED' });
  } finally { fake.close(); ledger.close(); }
  assert.throws(() => new UsageLedger(f.dir, { ...policy, id: 'other' }, false), /AI_BUDGET_BINDING/);
  unlinkSync(join(f.dir, 'ai-fake-evidence.sqlite'));
  assert.throws(() => f.fake(), { code: 'ENOENT' });
  unlinkSync(join(f.dir, 'ai-budget.sqlite'));
  assert.throws(() => f.ledger(), { code: 'ENOENT' });
});

test('reconciliation evidence with another attempt or digest leaves the intended reserve held', t => {
  const f = fixture(t);
  const ledger = f.ledger(true);
  f.fake(true).close();
  try {
    const input = command();
    const a = admitted(ledger, input);
    assert.ok(ledger.claim(a));
    assert.equal(ledger.settle(a, { ...a, attemptId: randomUUID(), units: 0 }), false);
    assert.equal(ledger.settle(a, { ...a, digest: 'd'.repeat(64), units: 0 }), false);
    assert.deepEqual(ledger.status(input), { state: 'UNKNOWN' });
    assert.deepEqual(ledger.reserve(command('another-project')), { kind: 'blocked' });
    report(t, f.dir, 'evidence identity mismatch', { providerCalls: 0, reservations: 1, debits: 0,
      remaining: 4, states: 'UNKNOWN', anomalies: 1 });
  } finally { ledger.close(); }
});

test('budget snapshot quotes policy and only discloses the authorized operation hold and charge', t => {
  const f = fixture(t);
  const ledger = f.ledger(true);
  f.fake(true).close();
  const original = command();
  const other = command('project-b', 'owner-b');
  const quote = (reserveAvailable: boolean, heldUnits = 0) => ({ reserveUnits: policy.reserve, reserveAvailable, heldUnits });
  try {
    assert.deepEqual(ledger.snapshot(original), { status: { state: 'NONE' }, quote: quote(true) });
    const attempt = admitted(ledger, original);
    assert.ok(ledger.claim(attempt));
    ledger.unknown(attempt);
    assert.deepEqual(ledger.snapshot(original, original.operationId), { status: { state: 'UNKNOWN' }, quote: quote(false, 6) });
    assert.deepEqual(ledger.snapshot(other, original.operationId), { status: { state: 'NONE' }, quote: quote(false) });
    assert.ok(ledger.settle(attempt, { ...attempt, units: 0 }));
    assert.deepEqual(ledger.snapshot(original), { status: { state: 'RELEASED', units: 0 }, quote: quote(true) });
    const next = admitted(ledger, command());
    assert.ok(ledger.claim(next));
    assert.ok(ledger.settle(next, { ...next, units: 3 }));
    assert.deepEqual(ledger.snapshot(original), { status: { state: 'SETTLED', units: 3 }, quote: quote(true) });
    assert.deepEqual(ledger.snapshot(original, original.operationId), { status: { state: 'RELEASED', units: 0 }, quote: quote(true) });
    report(t, f.dir, 'status quote and settled usage', { providerCalls: 0, reservations: 2, debits: 1, remaining: 7,
      states: 'RELEASED,SETTLED' });
  } finally { ledger.close(); }
});

test('only a committed scoped refusal retires an unregistered ID across connections and reopen', t => {
  const f = fixture(t);
  const a = f.ledger(true);
  const b = f.ledger();
  const cmd = command();
  const blocker = new DatabaseSync(join(f.dir, 'ai-budget.sqlite'));
  try {
    assert.deepEqual(a.snapshot(cmd, cmd.operationId).status, { state: 'NONE' });
    blocker.exec('BEGIN IMMEDIATE');
    assert.throws(() => a.snapshot(cmd, cmd.operationId, true), /locked/);
    assert.deepEqual(b.snapshot(cmd, cmd.operationId).status, { state: 'NONE' });
    blocker.exec('ROLLBACK');

    assert.deepEqual(a.snapshot(cmd, cmd.operationId, true), {
      status: { state: 'NOT_ADMITTED' }, quote: { reserveUnits: 6, reserveAvailable: true, heldUnits: 0 },
    });
    assert.deepEqual(b.reserve(cmd), { kind: 'refused' });
    assert.deepEqual(b.reserve({ ...cmd, digest: 'd'.repeat(64) }), { kind: 'refused' });
    for (const foreign of [{ ...cmd, account: 'owner-b' }, { ...cmd, projectId: 'project-b' }]) {
      assert.deepEqual(b.snapshot(foreign, cmd.operationId, true).status, { state: 'NONE' });
      assert.deepEqual(b.reserve(foreign), { kind: 'denied' });
    }
    assert.deepEqual(b.snapshot(cmd).status, { state: 'NONE' });
    const newCommand = command();
    const attempt = admitted(b, newCommand);
    assert.deepEqual(a.snapshot(newCommand, newCommand.operationId, true).status, { state: 'UNKNOWN' });
    assert.deepEqual(a.reserve(newCommand), { kind: 'status' });
    assert.ok(b.claim(attempt));
    assert.deepEqual(a.snapshot(newCommand, newCommand.operationId, true).status, { state: 'UNKNOWN' });
  } finally { blocker.close(); b.close(); a.close(); }

  const reopened = f.ledger();
  try {
    assert.deepEqual(reopened.snapshot(cmd, cmd.operationId).status, { state: 'NOT_ADMITTED' });
    assert.deepEqual(reopened.snapshot(cmd, cmd.operationId, true).status, { state: 'NOT_ADMITTED' });
    assert.deepEqual(reopened.reserve(cmd), { kind: 'refused' });
  } finally { reopened.close(); }
});

test('schema v1 migrates without removing an existing attempt or changing its debit', t => {
  const f = fixture(t);
  const old = f.ledger(true);
  const cmd = command();
  const saved = admitted(old, cmd);
  assert.ok(old.claim(saved));
  assert.ok(old.settle(saved, { ...saved, units: 3 }));
  old.close();
  const db = new DatabaseSync(join(f.dir, 'ai-budget.sqlite'));
  try { db.exec('DROP TABLE refused_operations; PRAGMA user_version=1'); }
  finally { db.close(); }
  const upgraded = f.ledger();
  try {
    assert.deepEqual(upgraded.snapshot(cmd, cmd.operationId, true), {
      status: { state: 'SETTLED', units: 3 }, quote: { reserveUnits: 6, reserveAvailable: true, heldUnits: 0 },
    });
    const absent = command();
    assert.deepEqual(upgraded.snapshot(absent, absent.operationId, true).status, { state: 'NOT_ADMITTED' });
    assert.deepEqual(upgraded.reserve(absent), { kind: 'refused' });
  } finally { upgraded.close(); }
});
