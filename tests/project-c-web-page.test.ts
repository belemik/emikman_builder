import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { startCTestHttp, type CTestOptions } from '../server/projects/c-test-http';
import { CTestSessions } from '../server/projects/c-test-sessions';
import { PROJECT_INGEST_TEST_PROFILE } from '../server/projects/ingest-profile';
import { WEB_PAGE_HTTP_PATH, WEB_PAGE_WORKSPACE_HTTP_PATH, WEB_PAGE_WORKSPACE_HTTP_SCOPE, WEB_PAGE_WORKSPACE_OUTPUT_BYTES } from '../server/projects/c-test-web-page-policy';
import {
  ADD_WEB_PAGE_DOCUMENT, CREATE_WEB_PAGE_PROJECT, LIST_WEB_PAGE_DOCUMENTS, READ_WEB_PAGE, SAVE_WEB_PAGE,
  WEB_PAGE_COMMAND_VERSION, WEB_PAGE_WORKSPACE_COMMAND_VERSION,
  COMPONENT_PAGE_COMMAND_VERSION, SAVE_COMPONENT_PAGE,
} from '../src/projects/web-page-repository.dto';
import { SITE_COMMAND_VERSION, SITE_MANIFEST_VERSION, SITE_PROJECT_PROFILE, SITE_READ, SITE_WRITE, siteId } from '../src/projects/site-manifest.dto';
import { SHELL_COMMAND_VERSION, SHELL_WRITE, SITE_SHELL_VERSION } from '../src/projects/site-shell.dto';
import { HEADING_PROPOSAL_EXAMPLE, HEADING_PROPOSAL_PROFILE, HEADING_PROPOSAL_ROUTE } from '../src/projects/heading-proposal.dto';
import { createPilotHeadingProposal, headingScopeDiff, parseHeadingProposal } from '../server/ai/pilot-heading';
import { createRequest } from './fixtures/p03-support';

const event = readFileSync(new URL('./fixtures/web-page/event.valid.json', import.meta.url), 'utf8');
async function useHarness(t: import('node:test').TestContext, options?: CTestOptions, workspace = false) {
  const sessions = new CTestSessions();
  const owner = sessions.issue('a'.repeat(32));
  const other = sessions.issue('b'.repeat(32));
  const h = await startCTestHttp({ ...options, webPageProfile: workspace ? { ...options?.webPageProfile, workspace: true } : {}, sessions });
  t.after(async () => {
    await h.close();
    for (const volume of [h.main, h.volume]) rmSync(volume.directory, { recursive: true });
  });
  const request = (operation: string, body: unknown, params: {
    token?: string; path?: string; mode?: 'commands' | 'status'; headers?: Record<string, string>;
  } = {}) => fetch(h.url + (params.path ?? (workspace ? WEB_PAGE_WORKSPACE_HTTP_PATH : WEB_PAGE_HTTP_PATH) + '/' + (params.mode ?? 'commands') + '/' + operation), {
    method: 'POST', headers: { Origin: h.url, Authorization: 'Bearer ' + (params.token ?? owner),
      'Content-Type': 'application/json', 'x-test-decoder-profile': operation === SAVE_COMPONENT_PAGE ? COMPONENT_PAGE_COMMAND_VERSION : operation === 'create-project'
        ? PROJECT_INGEST_TEST_PROFILE.id : operation === SHELL_WRITE ? SHELL_COMMAND_VERSION : operation === SITE_READ || operation === SITE_WRITE ? SITE_COMMAND_VERSION
        : operation === CREATE_WEB_PAGE_PROJECT || operation === LIST_WEB_PAGE_DOCUMENTS
          ? WEB_PAGE_WORKSPACE_COMMAND_VERSION : WEB_PAGE_COMMAND_VERSION, ...params.headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { h, sessions, request, owner, other };
}

function counts(h: Awaited<ReturnType<typeof startCTestHttp>>) {
  return ['projects', 'revisions', 'web_documents', 'web_revisions', 'web_snapshot_heads', 'receipts', 'audit']
    .map(table => h.repository.database.prepare('SELECT count(*) n FROM ' + table).get()?.n);
}

async function create(request: Awaited<ReturnType<typeof useHarness>>['request']) {
  const response = await request('create-project', createRequest());
  assert.equal(response.status, 200);
  return (await response.json()).result.receipt;
}

function command(project: Awaited<ReturnType<typeof create>>, payload = event, documentId: string | null = null) {
  return { dtoVersion: WEB_PAGE_COMMAND_VERSION, projectId: project.projectId, expectedRevision: project.revision,
    documentId, payload, idempotencyKey: 'web-test' };
}

test('loopback Preview serves exact bundle bytes with a fixed response length', async t => {
  const path = '/assets/index-test.js';
  const bundle = Buffer.from('// ' + 'Проверка длины · '.repeat(20_000));
  const { h } = await useHarness(t, { webPageProfile: {
    assets: new Map([[path, { mediaType: 'text/javascript; charset=utf-8', body: bundle }]]),
  } }, true);
  const response = await fetch(h.url + path);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-length'), String(bundle.length));
  assert.equal(response.headers.has('transfer-encoding'), false);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bundle);
});

test('C WebPage rejects untrusted Origin, proxy headers, old wire, invalid command, and missing synthetic session', async t => {
  const { h, request } = await useHarness(t);
  const body = createRequest();
  const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest(h.url + WEB_PAGE_HTTP_PATH + '/commands/create-project', {
      method: 'POST', headers: { Host: 'invalid.local', Origin: h.url },
    }, response => { response.resume(); resolve(response.statusCode); });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  assert.equal(wrongHost, 403);
  const attempts = [
    await request('create-project', body, { headers: { Origin: 'https://external.invalid' } }),
    await request('create-project', body, { headers: { 'x-forwarded-host': 'untrusted.invalid' } }),
    await request('create-project', body, { token: 'ct_' + '0'.repeat(32) }),
    await request('create-project', body, { path: '/c-test/v1/commands/create-project' }),
    await request('update-metadata', body),
    await request('create-project', JSON.stringify(body).replace('"name":', '"name":"duplicate","name":')),
    await request('create-project', { ...body, accountId: 'a'.repeat(32) }),
  ];
  assert.deepEqual(attempts.map(r => r.status), [403, 403, 401, 400, 400, 400, 400]);
  await Promise.all(attempts.map(r => r.text()));
  assert.deepEqual(counts(h), [0, 0, 0, 0, 0, 0, 0]);
});

test('C WebPage validates exact versions, scopes read/save/status, checks digest and refuses unsafe outcomes', async t => {
  const { h, request, other, sessions, owner } = await useHarness(t);
  const p = await create(request);
  const input = command(p);
  for (const resp of [
    await request(SAVE_WEB_PAGE, input, { headers: { 'x-test-decoder-profile': PROJECT_INGEST_TEST_PROFILE.id } }),
    await request(SAVE_WEB_PAGE, { ...input, payload: event.replace('"version":', '"unknown":') }),
    await request(SAVE_WEB_PAGE, input, { token: other }),
  ]) assert.ok([400, 403, 422].includes(resp.status));
  assert.deepEqual(counts(h), [1, 1, 0, 0, 0, 1, 1]);
  const saved = await request(SAVE_WEB_PAGE, input);
  assert.equal(saved.status, 200);
  const receipt = (await saved.json()).result.receipt;
  for (const mode of ['commands', 'status'] as const) {
    const different = await request(SAVE_WEB_PAGE, { ...input, payload: event + ' ' }, { mode });
    assert.equal(different.status, 409);
    const result = (await different.json()).result;
    assert.equal(result.reason, 'IDEMPOTENCY_KEY_REUSED');
    assert.equal(Object.hasOwn(result, 'receipt'), false);
  }
  assert.deepEqual(counts(h), [1, 2, 1, 1, 1, 2, 2]);
  const read = { dtoVersion: WEB_PAGE_COMMAND_VERSION, projectId: p.projectId, revision: receipt.revision,
    documentId: receipt.document.documentId };
  const wrongOwner = await request(READ_WEB_PAGE, read, { token: other });
  assert.equal(wrongOwner.status, 403);
  assert.doesNotMatch(await wrongOwner.text(), /prj_|drv_|payload/);
  assert.equal((await request(SAVE_WEB_PAGE, input, { token: other, mode: 'status' })).status, 403);
  assert.equal((await request(READ_WEB_PAGE, read, { mode: 'status' })).status, 400);
  const opened = await request(READ_WEB_PAGE, read);
  assert.equal(opened.status, 200);
  const doc = (await opened.json()).result.document;
  const bytes = Buffer.from(doc.payload, 'base64');
  assert.deepEqual(bytes, Buffer.from(event));
  assert.equal(doc.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(doc.revisionId, receipt.document.revisionId);
  sessions.revoke(owner);
  assert.equal((await request(SAVE_WEB_PAGE, input, { mode: 'status' })).status, 401);
  assert.deepEqual(counts(h), [1, 2, 1, 1, 1, 2, 2]);
});

test('C WebPage revocation after commit withholds the saved revision and reauthorizes receipt delivery', async t => {
  let revoke = false;
  const { request, sessions, h } = await useHarness(t, { fault: () => revoke ? 'revoke-after-commit' : 'none' });
  const p = await create(request);
  const input = command(p);
  revoke = true;
  const hidden = await request(SAVE_WEB_PAGE, input);
  assert.equal(hidden.status, 401);
  assert.doesNotMatch(await hidden.text(), /drv_|receipt/);
  assert.deepEqual(counts(h), [1, 2, 1, 1, 1, 2, 2]);
  const freshOwner = sessions.issue('a'.repeat(32));
  const status = await request(SAVE_WEB_PAGE, input, { mode: 'status', token: freshOwner });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).result.receipt.replayed, true);
});

test('C WebPage interruption before commit leaves no partial document and fences the profile', async t => {
  const { h, request } = await useHarness(t, { fault: () => 'before-web-commit' });
  const p = await create(request);
  const input = command(p);
  const before = counts(h);
  const fault = await request(SAVE_WEB_PAGE, input);
  assert.equal(fault.status, 503);
  assert.equal((await fault.json()).outcome, 'UNKNOWN_OUTCOME');
  assert.deepEqual(counts(h), before);
  assert.equal(h.ledger.meta().mode, 'FENCED');
  assert.equal((await request(SAVE_WEB_PAGE, input, { mode: 'status' })).status, 503);
  assert.deepEqual(counts(h), before);
});


const newProject = { dtoVersion: WEB_PAGE_WORKSPACE_COMMAND_VERSION, idempotencyKey: 'atomic-web', payload: event };
const documentList = { dtoVersion: WEB_PAGE_WORKSPACE_COMMAND_VERSION };

test('C Workspace v2 atomically creates the WebPage, recovers a lost receipt and lists only owned confirmed heads', async t => {
  const { h, request, other } = await useHarness(t, { dropCommittedOnce: true }, true);
  const initial = [0, 0, 0, 0, 0, 0, 0];
  assert.equal((await request(CREATE_WEB_PAGE_PROJECT, newProject, { headers: { Origin: 'https://untrusted.invalid' } })).status, 403);
  assert.equal((await request(CREATE_WEB_PAGE_PROJECT, { ...newProject, ownerId: 'a'.repeat(32) })).status, 400);
  assert.equal((await request(CREATE_WEB_PAGE_PROJECT, { ...newProject, payload: event.replace('"version":', '"unknown":') })).status, 400);
  assert.equal((await request('create-project', createRequest())).status, 400);
  assert.equal((await request(LIST_WEB_PAGE_DOCUMENTS, { ...documentList, limit: 10 })).status, 400);
  assert.equal((await request(LIST_WEB_PAGE_DOCUMENTS, documentList, { mode: 'status' })).status, 400);
  assert.equal((await request(LIST_WEB_PAGE_DOCUMENTS, documentList, { token: 'ct_' + '0'.repeat(32) })).status, 401);
  assert.deepEqual(counts(h), initial);

  await assert.rejects(request(CREATE_WEB_PAGE_PROJECT, newProject));
  assert.deepEqual(counts(h), [1, 1, 1, 1, 1, 1, 1]);
  assert.equal((await request(CREATE_WEB_PAGE_PROJECT, newProject, { mode: 'status', token: other })).status, 503);
  const recovered = await request(CREATE_WEB_PAGE_PROJECT, newProject, { mode: 'status' });
  assert.equal(recovered.status, 200);
  const receipt = (await recovered.json()).result.receipt;
  assert.equal(receipt.replayed, true);
  assert.equal(receipt.parentRevisionId, null);
  const replay = await request(CREATE_WEB_PAGE_PROJECT, newProject);
  assert.equal(replay.status, 200);
  assert.deepEqual((await replay.json()).result.receipt, receipt);
  const conflict = await request(CREATE_WEB_PAGE_PROJECT, { ...newProject, payload: event + ' ' });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).result.reason, 'IDEMPOTENCY_KEY_REUSED');
  assert.deepEqual(counts(h), [1, 1, 1, 1, 1, 1, 1]);

  const listed = await request(LIST_WEB_PAGE_DOCUMENTS, documentList);
  assert.equal(listed.status, 200);
  const body = await listed.text();
  assert.ok(Buffer.byteLength(body) <= WEB_PAGE_WORKSPACE_OUTPUT_BYTES);
  const summary = JSON.parse(body).result.documents[0];
  assert.deepEqual(Object.keys(summary).sort(), ['documentId', 'revision', 'revisionId', 'sha256', 'title']);
  assert.equal(summary.title, JSON.parse(event).hero.heading);
  assert.equal(summary.revisionId, receipt.document.revisionId);
  assert.equal(summary.sha256, receipt.document.sha256);
  const empty = await request(LIST_WEB_PAGE_DOCUMENTS, documentList, { token: other });
  assert.equal(empty.status, 200);
  assert.deepEqual((await empty.json()).result.documents, []);
  const read = { dtoVersion: WEB_PAGE_COMMAND_VERSION, projectId: receipt.projectId, revision: summary.revision,
    documentId: summary.documentId };
  assert.equal((await request(READ_WEB_PAGE, read, { token: other })).status, 403);
  assert.equal((await request(READ_WEB_PAGE, read)).status, 200);
});

test('C Workspace v2 rechecks list ownership and session before delivery', async t => {
  let revoke: (() => void) | undefined;
  const { h, request, sessions, owner } = await useHarness(t, { beforeDelivery: async () => revoke?.() }, true);
  const created = await request(CREATE_WEB_PAGE_PROJECT, newProject);
  assert.equal(created.status, 200);
  const receipt = (await created.json()).result.receipt;
  revoke = () => sessions.revoke(owner);
  const result = await request(LIST_WEB_PAGE_DOCUMENTS, documentList);
  assert.equal(result.status, 401);
  assert.doesNotMatch(await result.text(), new RegExp(receipt.projectId));
  assert.deepEqual(counts(h), [1, 1, 1, 1, 1, 1, 1]);
});

test('C Workspace browser claim is opt-in, one-time and cannot deliver a revoked lease', async t => {
  const { createBrowserAccess } = await import('../pilot/web-page/browser-access');
  const sessions = new CTestSessions();
  const access = createBrowserAccess(sessions);
  let token: string | null = null;
  let revoke = false;
  const h = await startCTestHttp({
    sessions, webPageProfile: { workspace: true, browserAccess: access },
    beforeDelivery: async () => { if (revoke && token) sessions.revoke(token); },
  });
  t.after(async () => {
    await h.close();
    for (const volume of [h.main, h.volume]) rmSync(volume.directory, { recursive: true });
  });
  const { h: plain } = await useHarness(t, undefined, true);
  const code = access.issue('a'.repeat(32));
  const claim = (url: string, origin: string) => fetch(url + WEB_PAGE_WORKSPACE_HTTP_PATH + '/session/claim', {
    method: 'POST', body: code, headers: { Origin: origin, 'Content-Type': 'text/plain' },
  });
  assert.equal((await claim(plain.url, plain.url)).status, 400);
  assert.equal((await claim(h.url, 'http://wrong.invalid')).status, 403);
  const accepted = await claim(h.url, h.url);
  assert.equal(accepted.status, 200);
  const { handle } = await accepted.json();
  assert.equal(typeof handle === 'string' && /^zb_[0-9a-f]{32}$/.test(handle), true);
  assert.equal((await claim(h.url, h.url)).status, 401);
  token = access.resolve(handle);
  assert.ok(token);
  const list = (bearer: string) => fetch(h.url + WEB_PAGE_WORKSPACE_HTTP_PATH + '/commands/' + LIST_WEB_PAGE_DOCUMENTS, {
    method: 'POST', body: JSON.stringify(documentList),
    headers: { Origin: h.url, Authorization: 'Bearer ' + bearer,
      'Content-Type': 'application/json', 'x-test-decoder-profile': WEB_PAGE_WORKSPACE_COMMAND_VERSION },
  });
  assert.equal((await list(token)).status, 401);
  assert.equal((await list(handle)).status, 200);
  revoke = true;
  const denial = await list(handle);
  assert.equal(denial.status, 401);
  assert.equal(Object.hasOwn(await denial.json(), 'result'), false);
  assert.equal((await list(handle)).status, 401);
});

test('C Workspace session renewal recovers expired and revoked slots while keeping the live cap', t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const sessions = new CTestSessions(), owner = 'a'.repeat(32);
  const old = Array.from({ length: 64 }, () => sessions.issue(owner));
  assert.throws(() => sessions.issue(owner), /C_FIXTURE_SESSION/);
  sessions.revoke(old[0]);
  const replacement = sessions.issue(owner);
  assert.equal(sessions.get(old[0]), null);
  assert.ok(sessions.get(replacement));
  t.mock.timers.tick(60_001);
  assert.equal(sessions.get(replacement), null);
  assert.ok(sessions.get(sessions.issue(owner)));
});

test('C Workspace marks browser write refusal only before storage admission', async t => {
  const { createBrowserAccess } = await import('../pilot/web-page/browser-access');
  const sessions = new CTestSessions(), access = createBrowserAccess(sessions);
  let token: string, revokeAt: 'dispatch' | 'delivery' | undefined;
  const h = await startCTestHttp({
    sessions, webPageProfile: { workspace: true, browserAccess: access },
    beforeDispatch: async () => { if (revokeAt === 'dispatch') sessions.revoke(token); },
    beforeDelivery: async () => { if (revokeAt === 'delivery') sessions.revoke(token); },
  });
  t.after(async () => {
    await h.close();
    for (const volume of [h.main, h.volume]) rmSync(volume.directory, { recursive: true });
  });
  const endpoint = h.url + WEB_PAGE_WORKSPACE_HTTP_PATH;
  const origin = { Origin: h.url };
  async function claim(account: 'a' | 'b' = 'a') {
    const response = await fetch(endpoint + '/session/claim', { method: 'POST',
      headers: { ...origin, 'Content-Type': 'text/plain' }, body: access.issue(account.repeat(32)) });
    assert.equal(response.status, 200);
    const { handle, accountTag } = await response.json();
    assert.match(accountTag, /^[a-f0-9]{64}$/);
    return { handle, accountTag };
  }
  const body = JSON.stringify({ dtoVersion: WEB_PAGE_WORKSPACE_COMMAND_VERSION, idempotencyKey: 'claim-fence', payload: event });
  const request = (handle: string, mode = 'commands') => fetch(endpoint + '/' + mode + '/' + CREATE_WEB_PAGE_PROJECT, {
    method: 'POST', body,
    headers: { ...origin, Authorization: 'Bearer ' + handle, 'Content-Type': 'application/json', 'x-test-decoder-profile': WEB_PAGE_WORKSPACE_COMMAND_VERSION },
  });
  const first = await claim();
  token = access.resolve(first.handle)!;
  assert.ok(token);
  revokeAt = 'dispatch';
  const before = await request(first.handle);
  assert.equal(before.status, 401);
  assert.equal((await before.json()).outcome, 'NOT_ADMITTED');
  assert.deepEqual(counts(h), [0, 0, 0, 0, 0, 0, 0]);
  const next = await claim();
  assert.equal(next.accountTag, first.accountTag);
  assert.notEqual((await claim('b')).accountTag, first.accountTag);
  token = access.resolve(next.handle)!;
  assert.ok(token);
  revokeAt = 'delivery';
  const after = await request(next.handle);
  assert.equal(after.status, 401);
  const refused = await after.json();
  assert.equal(refused.outcome, 'UNKNOWN_OUTCOME');
  assert.equal(Object.hasOwn(refused, 'result'), false);
  assert.deepEqual(counts(h), [1, 1, 1, 1, 1, 1, 1]);
  const staleStatus = await request(next.handle, 'status');
  assert.equal(staleStatus.status, 401);
  assert.equal((await staleStatus.json()).outcome, 'UNKNOWN_OUTCOME');
  revokeAt = undefined;
  const recovered = await request((await claim()).handle, 'status');
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).result.receipt.idempotencyKey, 'claim-fence');
  assert.deepEqual(counts(h), [1, 1, 1, 1, 1, 1, 1]);
});

test('C Workspace appends a page with project CAS, owner checks and receipt recovery', async t => {
  let revokeOnDelivery = false;
  let dropDelivery: (() => void) | undefined;
  const { h, request, other, sessions, owner } = await useHarness(t, {
    beforeDelivery: async () => { if (revokeOnDelivery) dropDelivery?.(); },
  }, true);
  const first = (await (await request(CREATE_WEB_PAGE_PROJECT, newProject)).json()).result.receipt;
  const add = { ...command(first), idempotencyKey: 'add-second-page' };
  assert.equal((await request(ADD_WEB_PAGE_DOCUMENT, add, { token: other })).status, 403);
  assert.equal((await request(ADD_WEB_PAGE_DOCUMENT, add, { headers: { Origin: 'https://untrusted.invalid' } })).status, 403);
  assert.equal((await request(ADD_WEB_PAGE_DOCUMENT, { ...add, documentId: first.document.documentId })).status, 400);
  assert.equal((await request(SAVE_WEB_PAGE, add)).status, 400);
  assert.equal((await request(ADD_WEB_PAGE_DOCUMENT, add, {
    path: WEB_PAGE_HTTP_PATH + '/commands/' + ADD_WEB_PAGE_DOCUMENT,
  })).status, 400);
  assert.deepEqual(counts(h), [1, 1, 1, 1, 1, 1, 1]);
  dropDelivery = () => sessions.revoke(owner);
  revokeOnDelivery = true;
  assert.equal((await request(ADD_WEB_PAGE_DOCUMENT, add)).status, 401);
  revokeOnDelivery = false;
  assert.deepEqual(counts(h), [1, 2, 2, 2, 3, 2, 2]);
  const sameOwner = sessions.issue('a'.repeat(32));

  assert.equal((await request(ADD_WEB_PAGE_DOCUMENT, add, { token: other, mode: 'status' })).status, 403);
  const recovery = await request(ADD_WEB_PAGE_DOCUMENT, add, { token: sameOwner, mode: 'status' });
  assert.equal(recovery.status, 200);
  const second = (await recovery.json()).result.receipt;
  assert.ok(second.replayed);
  assert.equal(second.projectId, first.projectId);
  assert.equal(second.parentRevisionId, first.revision.id);
  assert.notEqual(second.document.documentId, first.document.documentId);
  assert.notEqual(second.document.revisionId, first.document.revisionId);
  const replay = await request(ADD_WEB_PAGE_DOCUMENT, add, { token: sameOwner });
  assert.deepEqual((await replay.json()).result.receipt, second);
  const reused = await request(ADD_WEB_PAGE_DOCUMENT, { ...add, payload: event + ' ' }, { token: sameOwner });
  assert.equal(reused.status, 409);
  assert.equal((await reused.json()).result.reason, 'IDEMPOTENCY_KEY_REUSED');
  const stale = await request(ADD_WEB_PAGE_DOCUMENT, { ...add, idempotencyKey: 'stale-add' }, { token: sameOwner });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).result.reason, 'EXPECTED_REVISION_MISMATCH');
  const listing = await request(LIST_WEB_PAGE_DOCUMENTS, documentList, { token: sameOwner });
  const documents: Array<{ documentId: string; revisionId: string; revision: { id: string } }> = (await listing.json()).result.documents;
  assert.equal(documents.length, 2);
  for (const doc of documents) assert.equal(doc.revision.id, second.revision.id);
  assert.deepEqual(new Set(documents.map(doc => doc.revisionId)), new Set([first.document.revisionId, second.document.revisionId]));
  assert.deepEqual(counts(h), [1, 2, 2, 2, 3, 2, 2]);
});

test('C Workspace second page leaves no partial state on pre-commit failure', async t => {
  let inject = false;
  const { h, request } = await useHarness(t, { fault: () => inject ? 'before-web-commit' : 'none' }, true);
  const first = (await (await request(CREATE_WEB_PAGE_PROJECT, newProject)).json()).result.receipt;
  inject = true;
  const failed = await request(ADD_WEB_PAGE_DOCUMENT, command(first));
  assert.equal(failed.status, 503);
  assert.deepEqual(counts(h), [1, 1, 1, 1, 1, 1, 1]);
  assert.equal(h.repository.database.prepare('SELECT count(*) AS n FROM operation_status').get()?.n, 1);
  assert.equal(h.repository.database.prepare('SELECT head FROM projects').get()?.head, first.revision.id);
  h.repository.verifyMain();
});

test('site manifest v4 binds owned document pins, carries them forward and recovers the original receipt', async t => {
  let revokeOnDelivery = false;
  let revoke = () => {};
  const { h, request, other, owner, sessions } = await useHarness(t, {
    webPageProfile: { site: true }, beforeDelivery: async () => { if (revokeOnDelivery) revoke(); },
  }, true);
  const first = (await (await request(CREATE_WEB_PAGE_PROJECT, newProject)).json()).result.receipt;
  const second = (await (await request(ADD_WEB_PAGE_DOCUMENT, command(first))).json()).result.receipt;
  const otherSite = (await (await request(CREATE_WEB_PAGE_PROJECT, newProject, { token: other })).json()).result.receipt;
  const projectId = first.projectId;
  const read = { dtoVersion: SITE_COMMAND_VERSION, projectId, revision: second.revision };
  assert.equal((await (await request(SITE_READ, read)).json()).result.site, null);
  assert.equal((await request(SITE_READ, read, { token: other })).status, 403);
  const manifest = { version: SITE_MANIFEST_VERSION, siteId: siteId(projectId), projectId, homeDocumentId: second.document.documentId,
    pages: [
      { documentId: first.document.documentId, slug: 'event', title: 'Открытие' },
      { documentId: second.document.documentId, slug: '  Program ', title: 'Программа' },
    ] };
  const body = { dtoVersion: SITE_COMMAND_VERSION, projectId, expectedRevision: second.revision, idempotencyKey: 'site-write', manifest };
  const original = counts(h);
  assert.equal((await request(SITE_WRITE, body, { token: other })).status, 403);
  assert.equal((await request(SITE_WRITE, body, { headers: { Origin: 'https://untrusted.invalid' } })).status, 403);
  for (const invalid of [
    { ...manifest, version: 'v999' },
    { ...manifest, pages: [manifest.pages[0], { ...manifest.pages[1], slug: ' EVENT ' }] },
    { ...manifest, pages: [manifest.pages[0], { ...manifest.pages[1], slug: ' ../api ' }] },
    { ...manifest, unexpected: true },
  ]) assert.equal((await request(SITE_WRITE, { ...body, manifest: invalid })).status, 400);
  const outside = { ...manifest, pages: [manifest.pages[0], { ...manifest.pages[1], documentId: otherSite.document.documentId }],
    homeDocumentId: otherSite.document.documentId };
  assert.equal((await request(SITE_WRITE, { ...body, manifest: outside, idempotencyKey: 'foreign-id' })).status, 422);
  const missing = 'doc_00000000-0000-4000-8000-000000000099';
  assert.equal((await request(SITE_WRITE, { ...body, idempotencyKey: 'absent', manifest: {
    ...outside, homeDocumentId: missing, pages: [manifest.pages[0], { ...manifest.pages[1], documentId: missing }],
  } })).status, 422);
  assert.deepEqual(counts(h), original);

  revoke = () => sessions.revoke(owner);
  revokeOnDelivery = true;
  assert.equal((await request(SITE_WRITE, body)).status, 401);
  revokeOnDelivery = false;
  const fresh = sessions.issue('a'.repeat(32));
  assert.equal((await request(SITE_WRITE, body, { mode: 'status', token: other })).status, 403);
  const recovery = await request(SITE_WRITE, body, { mode: 'status', token: fresh });
  assert.equal(recovery.status, 200);
  const saved = (await recovery.json()).result.receipt;
  assert.equal(saved.operation, SITE_WRITE);
  assert.equal(saved.replayed, true);
  assert.equal(saved.revision.integrity.byteDomain, SITE_PROJECT_PROFILE);
  assert.equal(saved.parentRevisionId, second.revision.id);
  assert.equal(saved.site.pages[1].slug, 'program');
  assert.deepEqual(saved.site.pages.map((p: {revisionId: string}) => p.revisionId), [first.document.revisionId, second.document.revisionId]);
  assert.deepEqual(counts(h), original.map((n, i) => Number(n) + [0, 1, 0, 0, 2, 1, 1][i]));
  const replay = await request(SITE_WRITE, body, { token: fresh });
  assert.deepEqual((await replay.json()).result.receipt, saved);
  const changed = { ...manifest, homeDocumentId: first.document.documentId };
  const reused = await request(SITE_WRITE, { ...body, manifest: changed }, { token: fresh });
  assert.equal(reused.status, 409);
  assert.equal((await reused.json()).result.reason, 'IDEMPOTENCY_KEY_REUSED');
  const stale = await request(SITE_WRITE, { ...body, idempotencyKey: 'stale' }, { token: fresh });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).result.reason, 'EXPECTED_REVISION_MISMATCH');

  const edit = await request(SAVE_WEB_PAGE, { ...command(saved, event + ' ', first.document.documentId), idempotencyKey: 'edit-next' }, { token: fresh });
  assert.equal(edit.status, 200);
  const edited = (await edit.json()).result.receipt;
  const readBack = await request(SITE_READ, { ...read, revision: edited.revision }, { token: fresh });
  const nextSite = (await readBack.json()).result.site;
  assert.equal(nextSite.pages[0].revisionId, edited.document.revisionId);
  assert.equal(nextSite.pages[1].revisionId, second.document.revisionId);
  assert.deepEqual(nextSite.pages.map((p: {slug: string}) => p.slug), ['event', 'program']);
  const third = await request(ADD_WEB_PAGE_DOCUMENT, { ...command(edited), idempotencyKey: 'third' }, { token: fresh });
  assert.equal(third.status, 200);
  const appended = (await third.json()).result.receipt;
  const extended = await request(SITE_READ, { ...read, revision: appended.revision }, { token: fresh });
  assert.equal((await extended.json()).result.site.pages[2].documentId, appended.document.documentId);
  const historical = await request(SITE_READ, { ...read, revision: saved.revision }, { token: fresh });
  assert.deepEqual((await historical.json()).result.site, saved.site);
  h.repository.verifyMain();
});

test('site save pre-commit fault leaves project head, canonical rows, receipts and audit unchanged', async t => {
  let inject = false;
  const { h, request } = await useHarness(t, { webPageProfile: { site: true },
    fault: () => inject ? 'before-web-commit' : 'none',
  }, true);
  const first = (await (await request(CREATE_WEB_PAGE_PROJECT, newProject)).json()).result.receipt;
  const projectId = first.projectId;
  const before = counts(h);
  inject = true;
  const reply = await request(SITE_WRITE, { dtoVersion: SITE_COMMAND_VERSION, projectId,
    expectedRevision: first.revision, idempotencyKey: 'abort-site',
    manifest: { version: SITE_MANIFEST_VERSION, siteId: siteId(projectId), projectId, homeDocumentId: first.document.documentId,
      pages: [{ documentId: first.document.documentId, slug: 'event', title: 'Event' }] },
  });
  assert.equal(reply.status, 503);
  assert.deepEqual(counts(h), before);
  assert.equal(h.repository.database.prepare('SELECT head FROM projects').get()?.head, first.revision.id);
  assert.equal(h.repository.database.prepare('SELECT count(*) AS n FROM operation_status').get()?.n, 1);
  h.repository.verifyMain();
});

test('the previous workspace profile keeps the site operation outside its HTTP allowlist', async t => {
  const { request } = await useHarness(t, {}, true);
  assert.equal((await request(SITE_READ, {})).status, 400);
  assert.equal((await request(SITE_WRITE, {})).status, 400);
});

test('Site Manifest queue refusal occurs before any intent and a manual retry uses the original CAS', async t => {
  let hold = false;
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { h, request } = await useHarness(t, {
    webPageProfile: { site: true },
    beforeDispatch: async () => { if (hold) { enter(); await gate; } },
  }, true);
  const first = (await (await request(CREATE_WEB_PAGE_PROJECT, newProject)).json()).result.receipt;
  const { projectId, revision, document } = first;
  const read = { dtoVersion: SITE_COMMAND_VERSION, projectId, revision };
  const write = { dtoVersion: SITE_COMMAND_VERSION, projectId, expectedRevision: revision, idempotencyKey: 'site-queue-refused',
    manifest: { version: SITE_MANIFEST_VERSION, siteId: siteId(projectId), projectId, homeDocumentId: document.documentId,
      pages: [{ documentId: document.documentId, slug: 'draft', title: 'Проверка очереди' }] } };
  const intentCount = () => h.ledger.database.prepare('SELECT count(*) AS n FROM intents').get()?.n;
  const before = { intents: intentCount(), rows: counts(h) };
  const reads: Promise<Response>[] = [];
  try {
    hold = true;
    const active = request(SITE_READ, read);
    reads.push(active);
    assert.equal(await Promise.race([entered.then(() => true), active.then(() => false)]), true);
    reads.push(request(SITE_READ, read), request(SITE_READ, read));
    for (let attempt = 0; h.stats().queued < 2 && attempt < 30; attempt++) await delay(5);
    assert.equal(h.stats().queued, 2);
    const refused = await request(SITE_WRITE, write);
    assert.equal(refused.status, 503);
    assert.deepEqual(await refused.json(), { scope: WEB_PAGE_WORKSPACE_HTTP_SCOPE, error: 'C_CAPACITY', outcome: 'UNKNOWN_OUTCOME' });
    assert.equal(intentCount(), before.intents);
    assert.deepEqual(counts(h), before.rows);
  } finally {
    hold = false;
    release();
    await Promise.allSettled(reads);
  }

  const check = await request(SITE_WRITE, write, { mode: 'status' });
  assert.equal(check.status, 503);
  assert.equal((await check.json()).result.kind, 'unknown-outcome');
  assert.equal(intentCount(), before.intents);
  const retry = await request(SITE_WRITE, { ...write, idempotencyKey: 'site-queue-manual-retry' });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).result.receipt.parentRevisionId, revision.id);
  assert.equal(intentCount(), Number(before.intents) + 1);
});

test('site shell v4 validates links and owner, reconciles a lost response, and preserves pins on rename', async t => {
  const { h, request, other, sessions, owner } = await useHarness(t, { webPageProfile: { site: true, dropShellResponseOnce: true } }, true);
  const first = (await (await request(CREATE_WEB_PAGE_PROJECT, newProject)).json()).result.receipt;
  const second = (await (await request(ADD_WEB_PAGE_DOCUMENT, command(first))).json()).result.receipt;
  const foreign = (await (await request(CREATE_WEB_PAGE_PROJECT, newProject, { token: other })).json()).result.receipt;
  const projectId = first.projectId;
  const ids = [first.document.documentId, second.document.documentId];
  const route = { version: SITE_MANIFEST_VERSION, siteId: siteId(projectId), projectId, homeDocumentId: ids[0],
    pages: [{ documentId: ids[0], slug: 'home', title: 'Home' }, { documentId: ids[1], slug: 'info', title: 'Info' }] };
  const siteRequest = { dtoVersion: SITE_COMMAND_VERSION, projectId, expectedRevision: second.revision,
    idempotencyKey: 'initial-routes', manifest: route };
  const site = (await (await request(SITE_WRITE, siteRequest)).json()).result.receipt;
  const shell = { version: SITE_SHELL_VERSION, header: { siteName: 'Workshops', links: ids },
    footer: { text: 'Local workshop', tone: 'accent', links: [ids[1]] } };
  const body = { dtoVersion: SHELL_COMMAND_VERSION, projectId, expectedRevision: site.revision,
    idempotencyKey: 'shell-save', shell };
  const before = counts(h);
  assert.equal((await request(SHELL_WRITE, body, { token: other })).status, 403);
  assert.equal((await request(SHELL_WRITE, body, { headers: { Origin: 'https://untrusted.invalid' } })).status, 403);
  for (const invalid of [
    { ...shell, version: 'unknown' },
    { ...shell, customCss: 'unsupported' },
    { ...shell, footer: { ...shell.footer, text: '<script>' } },
    { ...shell, header: { ...shell.header, links: [ids[0], ids[0]] } },
    { ...shell, header: { ...shell.header, links: ['https://untrusted.invalid/'] } },
  ]) assert.equal((await request(SHELL_WRITE, { ...body, shell: invalid })).status, 400);
  for (const [index, id] of [foreign.document.documentId, 'doc_00000000-0000-4000-8000-000000000099'].entries()) {
    const invalid = { ...shell, footer: { ...shell.footer, links: [id] } };
    assert.equal((await request(SHELL_WRITE, { ...body, idempotencyKey: 'absent-' + index, shell: invalid })).status, 422);
  }
  assert.deepEqual(counts(h), before);
  await assert.rejects(request(SHELL_WRITE, body));
  assert.deepEqual(counts(h), before.map((n, i) => Number(n) + [0, 1, 0, 0, 2, 1, 1][i]));
  assert.equal((await request(SHELL_WRITE, body, { token: other, mode: 'status' })).status, 403);
  const status = await request(SHELL_WRITE, body, { mode: 'status' });
  assert.equal(status.status, 200);
  const saved = (await status.json()).result.receipt;
  assert.equal(saved.operation, SHELL_WRITE);
  assert.equal(saved.replayed, true);
  assert.deepEqual(saved.shell, shell);
  assert.equal(saved.parentRevisionId, site.revision.id);
  assert.equal((await request(SHELL_WRITE, { ...body, idempotencyKey: 'stale' })).status, 409);
  const changed = await request(SHELL_WRITE, { ...body, shell: { ...shell, header: { ...shell.header, siteName: 'Different' } } });
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).result.reason, 'IDEMPOTENCY_KEY_REUSED');
  const renamed = await request(SITE_WRITE, { ...siteRequest, expectedRevision: saved.revision, idempotencyKey: 'rename',
    manifest: { ...route, pages: [route.pages[0], { ...route.pages[1], slug: 'program' }] } });
  assert.equal(renamed.status, 200);
  const next = (await renamed.json()).result.receipt;
  const read = { dtoVersion: SITE_COMMAND_VERSION, projectId, revision: next.revision };
  const reopened = (await (await request(SITE_READ, read)).json()).result;
  assert.deepEqual(reopened.shell, shell);
  assert.deepEqual(reopened.site.pages.map((page: {slug: string}) => page.slug), ['home', 'program']);
  for (const [i, pin] of [first.document, second.document].entries()) {
    assert.equal(reopened.site.pages[i].revisionId, pin.revisionId);
    assert.equal(reopened.site.pages[i].sha256, pin.sha256);
  }
  sessions.revoke(owner);
  assert.equal((await request(SHELL_WRITE, body, { mode: 'status' })).status, 401);
  assert.equal(h.repository.database.prepare("SELECT count(*) AS n FROM audit WHERE operation='save-site-shell-v1'").get()?.n, 1);
  h.repository.verifyMain();
});

test('pre-commit shell fault leaves project head, page revisions, receipts and audit intact', async t => {
  let inject = false;
  const { h, request } = await useHarness(t, { webPageProfile: { site: true }, fault: () => inject ? 'before-web-commit' : 'none' }, true);
  const first = (await (await request(CREATE_WEB_PAGE_PROJECT, newProject)).json()).result.receipt;
  const projectId = first.projectId, id = first.document.documentId;
  const site = (await (await request(SITE_WRITE, { dtoVersion: SITE_COMMAND_VERSION, projectId,
    expectedRevision: first.revision, idempotencyKey: 'routes',
    manifest: { version: SITE_MANIFEST_VERSION, siteId: siteId(projectId), projectId, homeDocumentId: id,
      pages: [{ documentId: id, slug: 'home', title: 'Home' }] },
  })).json()).result.receipt;
  inject = true;
  const before = counts(h);
  const response = await request(SHELL_WRITE, { dtoVersion: SHELL_COMMAND_VERSION, projectId, expectedRevision: site.revision,
    idempotencyKey: 'abort', shell: { version: SITE_SHELL_VERSION, header: { siteName: 'Workshop', links: [id] },
      footer: { text: '', tone: 'neutral', links: [] } } });
  assert.equal(response.status, 503);
  assert.deepEqual(counts(h), before);
  assert.equal(h.repository.database.prepare('SELECT head FROM projects').get()?.head, site.revision.id);
  h.repository.verifyMain();
});

for (const firstWrite of ['shell', 'page'] as const) {
  test('admitted Shell/Page CAS keeps only the ' + firstWrite + ' write', async t => {
    let hold = false;
    let arrived!: () => void;
    let release!: () => void;
    const dispatchReached = new Promise<void>(resolve => { arrived = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { h, request, sessions } = await useHarness(t, {
      webPageProfile: { site: true },
      beforeDispatch: async () => { if (hold) { arrived(); await gate; } },
    }, true);
    const first = (await (await request(CREATE_WEB_PAGE_PROJECT, newProject)).json()).result.receipt;
    const { projectId, document: { documentId } } = first;
    const manifest = { version: SITE_MANIFEST_VERSION, siteId: siteId(projectId), projectId, homeDocumentId: documentId,
      pages: [{ documentId, slug: 'home', title: 'Home' }] };
    const site = (await (await request(SITE_WRITE, { dtoVersion: SITE_COMMAND_VERSION, projectId,
      expectedRevision: first.revision, idempotencyKey: 'cas-routes', manifest,
    })).json()).result.receipt;
    const initialShell = { version: SITE_SHELL_VERSION, header: { siteName: 'Original', links: [documentId] },
      footer: { text: '', tone: 'neutral', links: [] } };
    const shellBody = { dtoVersion: SHELL_COMMAND_VERSION, projectId, expectedRevision: site.revision,
      idempotencyKey: 'cas-initial-shell', shell: initialShell };
    const initial = (await (await request(SHELL_WRITE, shellBody)).json()).result.receipt;
    const changedShell = { ...initialShell, header: { ...initialShell.header, siteName: 'Updated' } };
    const secondToken = sessions.issue('a'.repeat(32));
    const saveShell = () => request(SHELL_WRITE, { ...shellBody, expectedRevision: initial.revision,
      idempotencyKey: 'cas-changed-shell', shell: changedShell });
    const savePage = () => request(SAVE_WEB_PAGE, { ...command(initial, event + ' ', documentId),
      idempotencyKey: 'cas-page',
    }, { token: secondToken });
    const before = counts(h);
    const pending: Promise<Response>[] = [];
    try {
      hold = true;
      const lead = firstWrite === 'shell' ? saveShell() : savePage();
      pending.push(lead);
      assert.equal(await Promise.race([dispatchReached.then(() => true), lead.then(() => false)]), true);
      pending.push(firstWrite === 'shell' ? savePage() : saveShell());
      for (let attempt = 0; !h.stats().queued && attempt < 30; attempt++) await delay(5);
      assert.equal(h.stats().queued, 1);
      hold = false;
      release();
      const [winner, loser] = await Promise.all(pending);
      assert.equal(winner.status, 200);
      assert.equal(loser.status, 409);
      assert.equal((await loser.json()).result.reason, 'EXPECTED_REVISION_MISMATCH');
      const saved = (await winner.json()).result.receipt;
      assert.equal(saved.parentRevisionId, initial.revision.id);
      const read = (await (await request(SITE_READ, { dtoVersion: SITE_COMMAND_VERSION, projectId, revision: saved.revision })).json()).result;
      assert.deepEqual(read.shell, firstWrite === 'shell' ? changedShell : initialShell);
      const pageWon = firstWrite === 'page';
      assert.equal(read.site.pages[0].revisionId, pageWon ? saved.document.revisionId : first.document.revisionId);
      assert.deepEqual(counts(h), before.map((n, j) => Number(n) + [0, 1, 0, Number(pageWon), 1, 1, 1][j]));
      h.repository.verifyMain();
    } finally {
      release();
      await Promise.allSettled(pending);
    }
  });
}

test('component save is opt-in, rejects unsafe documents, binds CAS and replays the original receipt', async t => {
  const legacy = await useHarness(t, { webPageProfile: { site: true } }, true);
  const owner = await useHarness(t, { webPageProfile: { site: true, components: true, dropEditResponseOnce: true } }, true);
  const createBody = { dtoVersion: WEB_PAGE_WORKSPACE_COMMAND_VERSION, idempotencyKey: 'component-genesis', payload: event };
  const { receipt: first } = (await (await owner.request(CREATE_WEB_PAGE_PROJECT, createBody)).json()).result;
  const page = { ...JSON.parse(event), version: '0.2', sections: [
    { id: 'text-' + 'a'.repeat(32), kind: 'text', heading: 'О событии', body: 'Текст · 🌅' },
    { id: 'text-' + 'b'.repeat(32), kind: 'text', heading: 'Детали', body: 'Дополнительный текст' },
  ] };
  const payload = JSON.stringify(page, null, 2);
  const save = { ...command(first, payload, first.document.documentId), dtoVersion: COMPONENT_PAGE_COMMAND_VERSION };
  const baseline = counts(owner.h);
  assert.equal((await legacy.request(SAVE_COMPONENT_PAGE, save)).status, 400);
  for (const section of [
    { ...page.sections[0], body: '<script>' },
    { ...page.sections[0], css: 'display:none' },
    { ...page.sections[0], kind: 'html' },
  ]) {
    assert.equal((await owner.request(SAVE_COMPONENT_PAGE, { ...save, payload: JSON.stringify({ ...page, sections: [section] }) })).status, 400);
  }
  assert.equal((await owner.request(SAVE_COMPONENT_PAGE, { ...save, payload: JSON.stringify({ ...page, sections: [page.sections[0], page.sections[0]] }) })).status, 400);
  assert.equal((await owner.request(SAVE_COMPONENT_PAGE, save, { token: owner.other })).status, 403);
  assert.equal((await owner.request(SAVE_COMPONENT_PAGE, save, { headers: { Origin: 'https://external.invalid' } })).status, 403);
  assert.deepEqual(counts(owner.h), baseline);
  await assert.rejects(owner.request(SAVE_COMPONENT_PAGE, save));
  assert.equal((await owner.request(SAVE_COMPONENT_PAGE, save, { mode: 'status', token: owner.other })).status, 403);
  const recovered = await owner.request(SAVE_COMPONENT_PAGE, save, { mode: 'status' });
  assert.equal(recovered.status, 200);
  const { receipt } = (await recovered.json()).result;
  assert.equal(receipt.document.contract, '0.2');
  assert.equal(receipt.replayed, true);
  assert.equal(receipt.document.sha256, createHash('sha256').update(payload).digest('hex'));
  const replay = await owner.request(SAVE_COMPONENT_PAGE, save);
  assert.deepEqual((await replay.json()).result.receipt, receipt);
  const after = counts(owner.h);
  const stale = await owner.request(SAVE_COMPONENT_PAGE, { ...save, idempotencyKey: 'component-stale' });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).result.reason, 'EXPECTED_REVISION_MISMATCH');
  const reused = await owner.request(SAVE_COMPONENT_PAGE, { ...save, payload: payload + ' ' });
  assert.equal(reused.status, 409);
  assert.equal((await reused.json()).result.reason, 'IDEMPOTENCY_KEY_REUSED');
  assert.equal((await owner.request(SAVE_WEB_PAGE, { ...command(receipt, event, first.document.documentId), idempotencyKey: 'downgrade' })).status, 422);
  assert.deepEqual(counts(owner.h), after);
  for (const [revision, bytes, contract] of [[first.revision, event, '0.1'], [receipt.revision, payload, '0.2']]) {
    const read = await owner.request(READ_WEB_PAGE, { dtoVersion: WEB_PAGE_COMMAND_VERSION, projectId: first.projectId, revision, documentId: first.document.documentId });
    const { document } = (await read.json()).result;
    assert.equal(Buffer.from(document.payload, 'base64').toString(), bytes);
    assert.equal(document.contract, contract);
  }
  const second = await owner.request(ADD_WEB_PAGE_DOCUMENT, { ...command(receipt), idempotencyKey: 'append-legacy' });
  assert.equal(second.status, 200);
  const added = (await second.json()).result.receipt;
  const manifest = { version: SITE_MANIFEST_VERSION, siteId: siteId(first.projectId), projectId: first.projectId,
    homeDocumentId: first.document.documentId, pages: [
      { documentId: first.document.documentId, title: 'Секции', slug: 'event' },
      { documentId: added.document.documentId, title: 'Программа', slug: 'program' },
    ] };
  const siteReply = await owner.request(SITE_WRITE, { dtoVersion: SITE_COMMAND_VERSION, projectId: first.projectId,
    expectedRevision: added.revision, idempotencyKey: 'mixed-site', manifest });
  assert.equal(siteReply.status, 200);
  const site = (await siteReply.json()).result.receipt.site;
  assert.deepEqual(site.pages.map((page: { revisionId: string }) => page.revisionId), [receipt.document.revisionId, added.document.revisionId]);
  owner.h.repository.verifyMain();
  owner.sessions.revoke(owner.owner);
  assert.equal((await owner.request(SAVE_COMPONENT_PAGE, save, { mode: 'status' })).status, 401);
});

test('component save pre-commit fault leaves heads, DocumentRevision, receipt and audit unchanged', async t => {
  let fault = false;
  const { h, request } = await useHarness(t, {
    webPageProfile: { site: true, components: true }, fault: () => fault ? 'before-web-commit' : 'none',
  }, true);
  const { receipt } = (await (await request(CREATE_WEB_PAGE_PROJECT, {
    dtoVersion: WEB_PAGE_WORKSPACE_COMMAND_VERSION, idempotencyKey: 'component-fault', payload: event,
  })).json()).result;
  const before = counts(h);
  fault = true;
  const result = await request(SAVE_COMPONENT_PAGE, {
    ...command(receipt, JSON.stringify({ ...JSON.parse(event), version: '0.2', sections: [] }), receipt.document.documentId),
    dtoVersion: COMPONENT_PAGE_COMMAND_VERSION,
  });
  assert.equal(result.status, 503);
  assert.deepEqual(counts(h), before);
});

test('Fake AI uses the owned current project and exact WebPage pin without writing any data', async t => {
  const propose = createPilotHeadingProposal();
  const { h, request, owner, other, sessions } = await useHarness(t, {
    webPageProfile: { site:true, components:true, headingProposal:{ parse:parseHeadingProposal, propose } },
  }, true);
  const make = (key:string) => request(CREATE_WEB_PAGE_PROJECT, {
    dtoVersion:WEB_PAGE_WORKSPACE_COMMAND_VERSION, idempotencyKey:key, payload:event,
  });
  const { receipt: first } = (await (await make('ai-first')).json()).result;
  const { receipt: separate } = (await (await make('ai-separate')).json()).result;
  const { receipt: second } = (await (await request(ADD_WEB_PAGE_DOCUMENT, {
    ...command(first), idempotencyKey:'ai-append',
  })).json()).result;
  const pin = (receipt: typeof first, projectRevision = receipt.revision) => ({
    profile:HEADING_PROPOSAL_PROFILE, projectRevision, documentId:receipt.document.documentId,
    documentRevisionId:receipt.document.revisionId, sha256:receipt.document.sha256, prompt:HEADING_PROPOSAL_EXAMPLE,
  });
  const send = (input:unknown, token=owner, origin=h.url) => fetch(h.url+HEADING_PROPOSAL_ROUTE, {
    method:'POST', headers:{ Origin:origin, Authorization:'Bearer '+token, 'Content-Type':'application/json',
      'x-test-decoder-profile':HEADING_PROPOSAL_PROFILE }, body:JSON.stringify(input),
  });
  const oldCounts = counts(h);
  const requestA = pin(first,second.revision);
  const { result: a } = await (await send(requestA)).json();
  assert.equal(a.kind,'proposal');
  assert.equal(a.contract,'0.1');
  assert.equal(a.validation,'passed');
  assert.equal(a.pin.documentId,first.document.documentId);
  assert.deepEqual(a.scopeDiff,{ path:'/hero/heading',before:'День открытых мастерских',after:'Открытые мастерские: программа дня' });
  assert.equal((await send(requestA,other)).status,403);
  assert.equal((await send(requestA,owner,'https://foreign.invalid')).status,403);
  assert.equal((await send({...requestA,payload:event})).status,400);
  assert.equal((await send({...requestA,prompt:'Поменяй раздел программы'})).status,422);
  assert.equal((await send(pin(first))).status,409);
  assert.equal((await send({...requestA,sha256:'0'.repeat(64)})).status,409);
  assert.equal((await send({...requestA,documentId:second.document.documentId})).status,409);
  assert.equal((await send({...requestA,documentId:separate.document.documentId})).status,403);
  assert.deepEqual(counts(h),oldCounts);

  const raw = { ...JSON.parse(event), version:'0.2', sections:[
    { id:'text-'+'a'.repeat(32),kind:'text',heading:'Закреплённый раздел',body:'Точные UTF-8 байты · 🌅' },
  ] };
  const payload = JSON.stringify(raw);
  const { receipt: components } = (await (await request(SAVE_COMPONENT_PAGE, {
    ...command(second,payload,second.document.documentId),dtoVersion:COMPONENT_PAGE_COMMAND_VERSION,idempotencyKey:'ai-components',
  })).json()).result;
  const baseline = counts(h);
  const offered = await send(pin(components));
  assert.equal(offered.status,200);
  const { result: b } = await offered.json();
  assert.equal(b.contract,'0.2');
  assert.equal(b.pin.sha256,createHash('sha256').update(payload).digest('hex'));
  assert.equal(b.pin.documentRevisionId,components.document.revisionId);
  assert.equal(b.scopeDiff.path,'/hero/heading');
  assert.equal(headingScopeDiff(raw,{ ...raw, hero:{...raw.hero,heading:'После'}, sections:[] }),null);
  const read = await request(READ_WEB_PAGE,{
    dtoVersion:WEB_PAGE_COMMAND_VERSION,projectId:components.projectId,revision:components.revision,documentId:components.document.documentId,
  });
  const { document } = (await read.json()).result;
  assert.equal(Buffer.from(document.payload,'base64').toString('utf8'),payload);
  assert.deepEqual(counts(h),baseline);
  sessions.revoke(owner);
  assert.equal((await send(pin(components))).status,401);
});

test('Fake AI discards a late result when its session is revoked before delivery', async t => {
  let ready!: () => void;
  let unblock!: () => void;
  const started = new Promise<void>(resolve => { ready=resolve; });
  const gate = new Promise<void>(resolve => { unblock=resolve; });
  const underlying = createPilotHeadingProposal();
  const { h, request, owner, sessions } = await useHarness(t, {
    webPageProfile:{ site:true,components:true,headingProposal:{
      parse:parseHeadingProposal,
      propose:async (...args) => { ready(); await gate; return underlying(...args); },
    } },
  }, true);
  const { receipt } = (await (await request(CREATE_WEB_PAGE_PROJECT,{
    dtoVersion:WEB_PAGE_WORKSPACE_COMMAND_VERSION,idempotencyKey:'ai-revoke',payload:event,
  })).json()).result;
  const baseline=counts(h);
  const attempt=fetch(h.url+HEADING_PROPOSAL_ROUTE,{ method:'POST',
    headers:{ Origin:h.url,Authorization:'Bearer '+owner,'Content-Type':'application/json','x-test-decoder-profile':HEADING_PROPOSAL_PROFILE },
    body:JSON.stringify({ profile:HEADING_PROPOSAL_PROFILE,projectRevision:receipt.revision,documentId:receipt.document.documentId,
      documentRevisionId:receipt.document.revisionId,sha256:receipt.document.sha256,prompt:HEADING_PROPOSAL_EXAMPLE }),
  });
  const pending=await Promise.race([started.then(()=>null),attempt]);
  assert.equal(pending,null);
  sessions.revoke(owner);
  unblock();
  const response=await attempt;
  assert.equal(response.status,401);
  assert.equal(Object.hasOwn(await response.json(),'result'),false);
  assert.deepEqual(counts(h),baseline);
});
