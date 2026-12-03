import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createHeadingGateway, dispatchFakeWithBudget, HERO_HEADING, IMPROVE_HEADING } from '../server/ai/gateway';
import { createFakeBudgetProvider, fakeHeadingProvider } from '../server/ai/fake-provider';
import { openAiHeadingProvider } from '../server/ai/openai-provider';
import { UsageLedger } from '../server/ai/usage-ledger';
import { validateWebPage } from '../src/web-page/validate';

const payload = readFileSync(new URL('./fixtures/web-page/event.valid.json', import.meta.url), 'utf8');
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const input = {
  task: IMPROVE_HEADING,
  path: HERO_HEADING,
  base: { revisionId: 'synthetic-r1', sha256: sha256(payload), payload },
};
const policy = {
  model: 'fixture-model', timeoutMs: 2_000, maxRequestBytes: 4096, maxRequests: 8,
  maxOutputTokens: 96, outputTokenBudget: 768,
};
const value = 'День открытых мастерских: загляните за кулисы';
const proposalText = JSON.stringify({ path: HERO_HEADING, value });
const rejected = (code: string) => ({ kind: 'rejected', code });

test('validates a single proposal pinned to exact UTF-8 source bytes without mutation', async () => {
  const base = validateWebPage(payload);
  assert.ok(base.valid);
  const propose = createHeadingGateway(fakeHeadingProvider(value), policy);
  const result = await propose(input);
  assert.deepEqual(result, { kind: 'proposal', contract: '0.1', revisionId: input.base.revisionId,
    sha256: input.base.sha256, change: { path: HERO_HEADING, before: base.value.hero.heading, after: value } });
  assert.equal(input.base.payload, payload);
  assert.equal(sha256(input.base.payload), input.base.sha256);
  const candidate = validateWebPage(JSON.stringify({ ...base.value, hero: { ...base.value.hero, heading: value } }));
  assert.ok(candidate.valid);
  assert.deepEqual({ ...candidate.value, hero: { ...candidate.value.hero, heading: base.value.hero.heading } },
    base.value);
});

test('bad input, scope, size, document and pin are rejected without calling the provider', async () => {
  let calls = 0;
  const provider = { async suggest() { calls++; return proposalText; } };
  const propose = createHeadingGateway(provider, policy);
  assert.deepEqual(await propose(null), rejected('INVALID_SCOPE'));
  assert.deepEqual(await propose({ ...input, path: '/hero/body/text' }), rejected('INVALID_SCOPE'));
  assert.deepEqual(await propose({ ...input, base: null }), rejected('INVALID_BASE'));
  assert.deepEqual(await propose({ ...input, base: { ...input.base, payload: payload + '\n' } }), rejected('INVALID_BASE'));
  assert.deepEqual(await propose({ ...input, base: { ...input.base, payload: '{}', sha256: sha256('{}') } }),
    rejected('INVALID_BASE'));
  const padded = payload + 'я'.repeat(2100);
  assert.deepEqual(await propose({ ...input, base: { ...input.base, payload: padded } }), rejected('REQUEST_TOO_LARGE'));
  assert.equal(calls, 0);
});

test('closed response rejects paths, extra changes, unknown fields, duplicate keys and invalid text', async () => {
  const cases = [
    'not json', ' '.repeat(1025),
    '{"path":"/hero/body/text","value":"other"}',
    '{"path":"/hero/heading","value":"ok","apply":true}',
    '{"path":"/hero/heading","value":"a","value":"b"}',
    '{"path":"/hero/heading","value":"\\ud800"}',
    '{"path":"/hero/heading","value":17}',
    JSON.stringify([JSON.parse(proposalText)]),
    ...['', ' '.repeat(5), 'ю'.repeat(101), '<b>hello</b>', 'text\nline']
      .map(invalid => JSON.stringify({ path: HERO_HEADING, value: invalid })),
  ];
  for (const raw of cases) {
    const propose = createHeadingGateway({ async suggest() { return raw; } }, policy);
    assert.deepEqual(await propose(input), rejected('INVALID_RESPONSE'), raw.slice(0, 80));
  }
  const base = validateWebPage(payload);
  assert.ok(base.valid);
  assert.deepEqual(await createHeadingGateway(fakeHeadingProvider(base.value.hero.heading), policy)(input),
    rejected('NO_CHANGE'));
});

test('budget reserves before dispatch and counts failures without exposing provider errors', async () => {
  for (const limits of [{ maxRequests: 1 }, { outputTokenBudget: 96 }]) {
    let calls = 0;
    const propose = createHeadingGateway({ async suggest() {
      calls++;
      throw Error('internal confidential provider error');
    } }, { ...policy, ...limits });
    assert.deepEqual(await propose(input), rejected('PROVIDER_ERROR'));
    assert.deepEqual(await propose(input), rejected('BUDGET_EXHAUSTED'));
    assert.equal(calls, 1);
  }
  assert.throws(() => createHeadingGateway(fakeHeadingProvider(value), { ...policy, timeoutMs: 0 }),
    /INVALID_GATEWAY_POLICY/);
});

test('a concurrent burst dispatches once and cannot spend beyond either admission limit', async () => {
  for (const limits of [{ maxRequests: 2 }, { outputTokenBudget: 193 }]) {
    let calls = 0;
    let release: () => void = () => assert.fail('Provider was not dispatched');
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const propose = createHeadingGateway({ async suggest(request) {
      calls++;
      assert.ok(Object.isFrozen(request));
      await barrier;
      return proposalText;
    } }, { ...policy, ...limits });

    const attempt = propose(input);
    const concurrent = await Promise.all(Array.from({ length: 32 }, () => propose(input)));
    assert.deepEqual(concurrent, Array.from({ length: 32 }, () => rejected('BUSY')));
    assert.equal(calls, 1);
    release();
    assert.equal((await attempt).kind, 'proposal');
    assert.equal((await propose({ ...input, base: { ...input.base, revisionId: 'synthetic-r2' } })).kind, 'proposal');
    assert.deepEqual(await propose(input), rejected('BUDGET_EXHAUSTED'));
    assert.equal(calls, 2);
  }
});

test('timeout aborts and keeps admission closed until the outstanding provider settles', async () => {
  let finish: (raw: string) => void = () => assert.fail('Provider did not start');
  const reply = new Promise<string>(resolve => { finish = resolve; });
  let signal: AbortSignal | undefined;
  const propose = createHeadingGateway({ suggest(_request, options) {
    signal = options.signal;
    return reply;
  } }, { ...policy, timeoutMs: 25, outputTokenBudget: 192 });
  const pending = propose(input);
  assert.deepEqual(await propose(input), rejected('BUSY'));
  assert.deepEqual(await pending, rejected('TIMEOUT'));
  assert.ok(signal?.aborted);
  assert.deepEqual(await propose(input), rejected('BUSY'));
  finish(proposalText);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await propose(input)).kind, 'proposal');
  assert.deepEqual(await propose(input), rejected('BUDGET_EXHAUSTED'));
});

test('OpenAI adapter builds the bounded request and parses the reply using a stub transport', async () => {
  let calls = 0;
  const provider = openAiHeadingProvider({
    readApiKey: () => 'synthetic-test-credential',
    async transport(url, init) {
      calls++;
      assert.equal(url, 'https://api.openai.com/v1/responses');
      assert.equal(init.redirect, 'error');
      assert.equal(init.method, 'POST');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer synthetic-test-credential');
      assert.equal(init.signal?.aborted, false);
      assert.equal(typeof init.body, 'string');
      const body = JSON.parse(init.body as string);
      const sent = JSON.parse(body.input);
      assert.deepEqual(Object.keys(sent).sort(), ['heading', 'path', 'task']);
      assert.equal(sent.path, HERO_HEADING);
      assert.equal(body.model, policy.model);
      assert.equal(body.max_output_tokens, policy.maxOutputTokens);
      assert.equal(body.store, false);
      assert.equal(body.text.format.strict, true);
      assert.deepEqual(body.text.format.schema.properties.path.enum, [HERO_HEADING]);
      return Response.json({ status: 'completed', output: [
        { type: 'reasoning' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: proposalText }] },
      ] });
    },
  });
  const result = await createHeadingGateway(provider, policy)(input);
  assert.equal(calls, 1);
  assert.equal(result.kind, 'proposal');
  assert.doesNotMatch(JSON.stringify(result), /synthetic-test-credential/);
});

test('OpenAI adapter rejects errors, refusals, incomplete and oversized outputs', async () => {
  for (const response of [
    new Response('internal upstream error', { status: 503 }),
    new Response('x'.repeat(32_769)),
    Response.json({ status: 'incomplete', output: [] }),
    Response.json({ status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'private' }] },
    ] }),
  ]) {
    const provider = openAiHeadingProvider({
      readApiKey: () => 'synthetic-test-credential',
      async transport() { return response; },
    });
    assert.deepEqual(await createHeadingGateway(provider, policy)(input), rejected('PROVIDER_ERROR'));
  }
  let called = false;
  const unconfigured = openAiHeadingProvider({
    readApiKey: () => undefined,
    async transport() { called = true; return new Response(); },
  });
  assert.deepEqual(await createHeadingGateway(unconfigured, policy)(input), rejected('PROVIDER_ERROR'));
  assert.equal(called, false);
});

function budgetFixture(t: TestContext) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'zarya-ai-gateway-test-'));
  const config = { id: 'fake-fixture', cap: 10, reserve: 6 };
  let ledger = new UsageLedger(directory, config, true);
  let fake = createFakeBudgetProvider(directory, config.id, true, value);
  let calls = 0;
  t.after(() => { fake.close(); ledger.close(); rmSync(directory, { force: true, recursive: true }); });
  const command = () => ({ account: 'fixture-owner', projectId: 'fixture-project', operationId: randomUUID(), digest: input.base.sha256 });
  return {
    command, directory,
    get ledger() { return ledger; },
    send: (...args: Parameters<typeof fake.send>) => { calls++; return fake.send(...args); },
    reopen() {
      fake.close(); ledger.close();
      ledger = new UsageLedger(directory, config, false);
      fake = createFakeBudgetProvider(directory, config.id, false, value);
      ledger.recover(fake.readUsage);
    },
    report(stage: string, expected: [number, number, number, number, string, number]) {
      const db = new DatabaseSync(join(directory, 'ai-budget.sqlite'), { readOnly: true });
      const evidence = new DatabaseSync(join(directory, 'ai-fake-evidence.sqlite'), { readOnly: true });
      try {
        const counters = db.prepare(`SELECT
          (SELECT count(*) FROM events WHERE kind='RESERVED') AS reservations,
          (SELECT count(*) FROM events WHERE kind='SETTLED') AS debits,
          (SELECT cap FROM policy)-coalesce(sum(coalesce(charged,reserved)),0) AS remaining,
          coalesce(group_concat(state,','),'EMPTY') AS states FROM (SELECT * FROM attempts ORDER BY rowid)`).get()!;
        const accepted = evidence.prepare('SELECT count(*) AS n FROM usage').get()?.n;
        assert.deepEqual([calls, counters.reservations, counters.debits, counters.remaining, counters.states, accepted], expected);
        t.diagnostic(JSON.stringify({ stage, providerCalls: calls, providerAcceptances: accepted, ...counters,
          documentWrites: 0, documentBoundary: 'not invoked by gateway harness' }));
      } finally { evidence.close(); db.close(); }
    },
  };
}

test('durable Fake checks storage and settles once before returning a validated proposal', async t => {
  const f = budgetFixture(t);
  const propose = createHeadingGateway({ async suggest() { assert.fail('Legacy path reached'); } }, policy);
  const id = f.command();
  const invalid = await propose({ ...input, path: '/different' }, dispatchFakeWithBudget(f.ledger, id, f.send));
  assert.deepEqual(invalid, rejected('INVALID_SCOPE'));
  f.report('rejected input before reservation', [0,0,0,10,'EMPTY',0]);
  assert.equal((await propose(input, dispatchFakeWithBudget(f.ledger, id, async (...args) => {
    f.report('before provider call', [0,1,0,4,'DISPATCHING',0]);
    return f.send(...args);
  }))).kind, 'proposal');
  assert.deepEqual(await propose(input, dispatchFakeWithBudget(f.ledger, id, f.send)), rejected('AI_STATUS_REQUIRED'));
  assert.deepEqual(await propose(input, dispatchFakeWithBudget(f.ledger, { ...id, digest: 'd'.repeat(64) }, f.send)), rejected('AI_OPERATION_CONFLICT'));
  f.reopen();
  assert.deepEqual(f.ledger.status(id, id.operationId), { state: 'SETTLED', units: 3 });
  f.report('success and duplicate after restart', [1,1,1,7,'SETTLED',1]);
  assert.deepEqual(await propose(input, dispatchFakeWithBudget(f.ledger, f.command(), async (...args) => {
    const reply = await f.send(...args);
    return { ...reply, raw: 'invalid' };
  })), rejected('INVALID_RESPONSE'));
  assert.deepEqual(await propose(input, dispatchFakeWithBudget(f.ledger, f.command(), f.send)), rejected('AI_BUDGET_EXHAUSTED'));
  f.reopen();
  f.report('invalid candidate charged; insufficient budget denied', [2,2,2,4,'SETTLED,SETTLED',2]);
});

test('lost provider reply holds the reserve until independent Fake evidence is reopened', async t => {
  const f = budgetFixture(t);
  const id = f.command();
  const propose = createHeadingGateway(fakeHeadingProvider(value), policy);
  const dispatch = dispatchFakeWithBudget(f.ledger, id, async (...args) => {
    await f.send(...args);
    throw Error('Synthetic loss after acceptance');
  });
  assert.deepEqual(await propose(input, dispatch), rejected('AI_STATUS_REQUIRED'));
  assert.deepEqual(f.ledger.status(id), { state: 'UNKNOWN' });
  assert.deepEqual(await propose(input, dispatchFakeWithBudget(f.ledger, f.command(), f.send)), rejected('AI_SCOPE_BLOCKED'));
  f.report('lost reply before restart', [1,1,0,4,'UNKNOWN',1]);
  f.reopen();
  f.reopen();
  assert.deepEqual(f.ledger.status(id), { state: 'SETTLED', units: 3 });
  f.report('lost reply after two reopens', [1,1,1,7,'SETTLED',1]);
});

test('timeout preserves reserve and a late outcome settles without returning a proposal', async t => {
  const f = budgetFixture(t);
  const id = f.command();
  const propose = createHeadingGateway(fakeHeadingProvider(value), { ...policy, timeoutMs: 35 });
  let release!: () => void;
  let completed!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const completion = new Promise<void>(resolve => { completed = resolve; });
  const dispatch = dispatchFakeWithBudget(f.ledger, id, async (...args) => {
    const reply = await f.send(...args);
    await barrier;
    assert.equal(args[2].aborted, true);
    completed();
    return reply;
  });
  try {
    assert.deepEqual(await propose(input, dispatch), rejected('AI_STATUS_REQUIRED'));
    assert.deepEqual(f.ledger.status(id), { state: 'UNKNOWN' });
    f.report('timeout holds budget', [1,1,0,4,'UNKNOWN',1]);
  } finally { release(); }
  await completion;
  await new Promise(resolve => setImmediate(resolve));
  f.reopen();
  assert.deepEqual(f.ledger.status(id, id.operationId), { state: 'SETTLED', units: 3 });
  f.report('late response after reopen', [1,1,1,7,'SETTLED',1]);
});

test('SQLite failure before admission calls no provider; failure during settle is recoverable', async t => {
  const f = budgetFixture(t);
  const blocker = new DatabaseSync(join(f.directory, 'ai-budget.sqlite'));
  const propose = createHeadingGateway(fakeHeadingProvider(value), policy);
  const id = f.command();
  try {
    blocker.exec('BEGIN IMMEDIATE');
    assert.deepEqual(await propose(input, dispatchFakeWithBudget(f.ledger, id, f.send)), rejected('AI_BUDGET_UNAVAILABLE'));
    f.report('busy storage before admission', [0,0,0,10,'EMPTY',0]);
    blocker.exec('ROLLBACK');
    const dispatch = dispatchFakeWithBudget(f.ledger, id, async (...args) => {
      const reply = await f.send(...args);
      blocker.exec('BEGIN IMMEDIATE');
      return reply;
    });
    assert.deepEqual(await propose(input, dispatch), rejected('AI_STATUS_REQUIRED'));
    f.report('busy storage after provider', [1,1,0,4,'DISPATCHING',1]);
    blocker.exec('ROLLBACK');
  } finally { blocker.close(); }
  f.reopen();
  f.report('busy storage recovered', [1,1,1,7,'SETTLED',1]);
});

test('pre-reserve contention needs a fenced check before a fresh Fake request may proceed', async t => {
  const f = budgetFixture(t);
  const blocker = new DatabaseSync(join(f.directory, 'ai-budget.sqlite'));
  const propose = createHeadingGateway(fakeHeadingProvider(value), policy);
  const original = f.command();
  try {
    blocker.exec('BEGIN IMMEDIATE');
    assert.deepEqual(await propose(input, dispatchFakeWithBudget(f.ledger, original, f.send)), rejected('AI_BUDGET_UNAVAILABLE'));
    assert.deepEqual(f.ledger.snapshot(original, original.operationId).status, { state: 'NONE' });
    assert.throws(() => f.ledger.snapshot(original, original.operationId, true), /locked/);
    f.report('before verified refusal', [0,0,0,10,'EMPTY',0]);
    blocker.exec('ROLLBACK');
    assert.deepEqual(f.ledger.snapshot(original, original.operationId, true).status, { state: 'NOT_ADMITTED' });
    assert.deepEqual(await propose(input, dispatchFakeWithBudget(f.ledger, original, f.send)), rejected('AI_ADMISSION_REFUSED'));
    f.report('committed refusal and replay', [0,0,0,10,'EMPTY',0]);
    assert.equal((await propose(input, dispatchFakeWithBudget(f.ledger, f.command(), f.send))).kind, 'proposal');
    f.report('fresh user intent', [1,1,1,7,'SETTLED',1]);
  } finally { blocker.close(); }
});

for (const failure of ['reserve commit response lost', 'claim busy'] as const) {
  test(`an admitted reservation survives ${failure} without a provider call or refusal proof`, async t => {
    const f = budgetFixture(t);
    const ledger = f.ledger;
    const reserve = ledger.reserve.bind(ledger);
    const claim = ledger.claim.bind(ledger);
    const blocker = new DatabaseSync(join(f.directory, 'ai-budget.sqlite'));
    const propose = createHeadingGateway(fakeHeadingProvider(value), policy);
    const cmd = f.command();
    try {
      if (failure === 'reserve commit response lost') {
        ledger.reserve = input => { reserve(input); throw Error('Synthetic loss of commit acknowledgement'); };
      } else {
        ledger.claim = attempt => { blocker.exec('BEGIN IMMEDIATE'); return claim(attempt); };
      }
      assert.deepEqual(await propose(input, dispatchFakeWithBudget(ledger, cmd, f.send)),
        rejected(failure === 'claim busy' ? 'AI_STATUS_REQUIRED' : 'AI_BUDGET_UNAVAILABLE'));
      if (blocker.isTransaction) blocker.exec('ROLLBACK');
      ledger.reserve = reserve;
      ledger.claim = claim;
      assert.deepEqual(ledger.snapshot(cmd, cmd.operationId, true).status, { state: 'UNKNOWN' });
      assert.deepEqual(await propose(input, dispatchFakeWithBudget(ledger, cmd, f.send)), rejected('AI_STATUS_REQUIRED'));
      assert.deepEqual(await propose(input, dispatchFakeWithBudget(ledger, f.command(), f.send)), rejected('AI_SCOPE_BLOCKED'));
      f.report(failure, [0,1,0,4,'RESERVED',0]);
      f.reopen();
      assert.deepEqual(f.ledger.snapshot(cmd, cmd.operationId, true).status, { state: 'RELEASED', units: 0 });
      f.report(failure + ' after stopped-process recovery', [0,1,0,10,'RELEASED',0]);
    } finally { blocker.close(); }
  });
}

test('failure writing the reservation event rolls back and stays ambiguous until explicit confirmation', async t => {
  const f = budgetFixture(t);
  const control = new DatabaseSync(join(f.directory, 'ai-budget.sqlite'));
  const propose = createHeadingGateway(fakeHeadingProvider(value), policy);
  const cmd = f.command();
  try {
    control.exec(`CREATE TRIGGER test_fail_reservation BEFORE INSERT ON events WHEN NEW.kind='RESERVED'
      BEGIN SELECT RAISE(ABORT,'synthetic event failure'); END`);
    assert.deepEqual(await propose(input, dispatchFakeWithBudget(f.ledger, cmd, f.send)), rejected('AI_BUDGET_UNAVAILABLE'));
    assert.deepEqual(f.ledger.snapshot(cmd, cmd.operationId).status, { state: 'NONE' });
    f.report('transaction rollback before confirmation', [0,0,0,10,'EMPTY',0]);
    assert.deepEqual(f.ledger.snapshot(cmd, cmd.operationId, true).status, { state: 'NOT_ADMITTED' });
    assert.deepEqual(await propose(input, dispatchFakeWithBudget(f.ledger, cmd, f.send)), rejected('AI_ADMISSION_REFUSED'));
    f.report('transaction rollback confirmed', [0,0,0,10,'EMPTY',0]);
  } finally { control.close(); }
});
