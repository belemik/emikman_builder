import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { get } from 'node:http';
import { join } from 'node:path';
import { createBrowserAccess } from '../pilot/web-page/browser-access';
import { createDevPasswordGate, provisionDevPassword } from '../pilot/web-page/dev-password';
import { startCTestHttp } from '../server/projects/c-test-http';
import { C_DEV_OWNER_SESSION_MS, CTestSessions } from '../server/projects/c-test-sessions';
import { WEB_PAGE_WORKSPACE_HTTP_PATH, webDecoder, type CWebOperation } from '../server/projects/c-test-web-page-policy';
import { CREATE_WEB_PAGE_PROJECT, READ_WEB_PAGE, WEB_PAGE_COMMAND_VERSION,
  WEB_PAGE_WORKSPACE_COMMAND_VERSION } from '../src/projects/web-page-repository.dto';

const event = readFileSync(new URL('./fixtures/web-page/event.valid.json', import.meta.url), 'utf8');

test('DEV password gates the owner with Argon2id, attempt budget, existing session rules and revocation', async t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'zarya-dev-password-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'owner.json');
  const password = Buffer.from('synthetic-owner-test-passphrase');
  const incorrect = 'synthetic-wrong-test-passphrase';
  let now = Date.now();
  const launch = async (volumes: { main: string; ledger: string } | undefined = undefined) => {
    const sessions = new CTestSessions();
    const access = createBrowserAccess(sessions);
    const host = await startCTestHttp({ ...volumes, sessions, webPageProfile: { workspace: true, browserAccess: {
      ...access, devPassword: { verify: createDevPasswordGate(file, () => now), grantOwner: access.grantOwner },
    } } });
    return { host, sessions, access };
  };
  let { host: fixture, sessions, access } = await launch();
  const volumes = { main: fixture.main.directory, ledger: fixture.volume.directory };
  t.after(async () => {
    await fixture.close();
    for (const directory of Object.values(volumes)) rmSync(directory, { recursive: true });
  });
  const request = (path: string, body?: string, headers: Record<string,string> = {}) => fetch(fixture.url + WEB_PAGE_WORKSPACE_HTTP_PATH + path, {
    method: 'POST', headers: { Origin: fixture.url, ...(body === undefined ? {} : { 'Content-Type': 'text/plain' }), ...headers }, body,
  });
  const attempt = (value: string, headers?: Record<string,string>) => request('/session/dev-password', value, headers);
  const capability = await fetch(fixture.url + WEB_PAGE_WORKSPACE_HTTP_PATH + '/session/dev-password');
  assert.equal(capability.status, 200);
  assert.equal((await capability.json()).available, true);
  const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
    get(fixture.url + WEB_PAGE_WORKSPACE_HTTP_PATH + '/session/dev-password', { headers: { Host: 'localhost' } },
      response => { response.resume(); resolve(response.statusCode); }).once('error', reject);
  });
  assert.equal(wrongHost, 403);
  assert.equal((await attempt(password.toString())).status, 503);
  await provisionDevPassword(file, password);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const stored = readFileSync(file,'utf8');
  assert.ok(!stored.includes(password.toString()));
  assert.match(JSON.parse(stored).hash, /^[a-f0-9]{64}$/);
  await assert.rejects(provisionDevPassword(file, password), { code: 'EEXIST' });
  assert.equal((await attempt(password.toString(), { Origin: 'https://untrusted.invalid' })).status, 403);
  for (let i = 0; i < 5; i++) {
    const response = await attempt(incorrect);
    assert.equal(response.status, 401);
    const body = await response.text();
    for (const secret of [incorrect, password.toString(), JSON.parse(stored).hash]) assert.ok(!body.includes(secret));
  }
  assert.equal((await attempt(password.toString())).status, 429);
  now += 60_000;
  const accepted = await attempt(password.toString());
  assert.equal(accepted.status, 200);
  const text = await accepted.text();
  assert.ok(!text.includes(password.toString()));
  assert.doesNotMatch(text, /ct_[a-f0-9]{32}/);
  const handle = JSON.parse(text).handle;
  const token = access.resolve(handle);
  const lease = token && sessions.get(token);
  assert.ok(lease);
  assert.equal(lease.account, 'a'.repeat(32));
  assert.ok(lease.expires > Date.now() + 60_000 && lease.expires <= Date.now() + C_DEV_OWNER_SESSION_MS);
  const second = await attempt(password.toString());
  assert.equal(second.status, 200);
  const otherHandle = (await second.json()).handle;
  assert.notEqual(otherHandle, handle);
  const foreignCode = access.issue('b'.repeat(32));
  const claim = await request('/session/claim', foreignCode);
  assert.equal(claim.status, 200);
  const foreign = (await claim.json()).handle;
  const foreignToken = access.resolve(foreign);
  assert.ok(foreignToken);
  const codeLease = sessions.get(foreignToken);
  assert.ok(codeLease && codeLease.expires <= Date.now() + 60_000);
  assert.equal((await request('/session/claim', foreignCode)).status, 401);

  const command = (operation: CWebOperation, body: unknown, session: string) => request('/commands/' + operation, JSON.stringify(body), {
    'Content-Type': 'application/json', 'x-test-decoder-profile': webDecoder(operation)!, Authorization: 'Bearer ' + session,
  });
  const created = await command(CREATE_WEB_PAGE_PROJECT, {
    dtoVersion: WEB_PAGE_WORKSPACE_COMMAND_VERSION, idempotencyKey: 'dev-owner-create', payload: event,
  }, handle);
  assert.equal(created.status, 200);
  const receipt = (await created.json()).result.receipt;
  const read = { dtoVersion: WEB_PAGE_COMMAND_VERSION, documentId: receipt.document.documentId, projectId: receipt.projectId, revision: receipt.revision };
  assert.equal((await command(READ_WEB_PAGE, read, foreign)).status, 403);
  assert.equal((await command(READ_WEB_PAGE, read, handle)).status, 200);
  assert.equal((await request('/session/logout', undefined, { Authorization: 'Bearer ' + handle, Origin: 'https://untrusted.invalid' })).status, 403);
  assert.ok(access.resolve(handle));
  assert.equal((await request('/session/logout', undefined, { Authorization: 'Bearer ' + handle })).status, 200);
  assert.equal(access.resolve(handle), null);
  assert.equal(Atomics.load(new Int32Array(lease.state), 0), 0);
  assert.equal((await command(READ_WEB_PAGE, read, handle)).status, 401);
  assert.equal((await command(READ_WEB_PAGE, read, otherHandle)).status, 200);
  const otherToken = access.resolve(otherHandle);
  assert.ok(otherToken);
  const otherLease = sessions.get(otherToken);
  assert.ok(otherLease);
  const clock = t.mock.method(Date, 'now', () => otherLease.expires);
  try { assert.equal((await command(READ_WEB_PAGE, read, otherHandle)).status, 401); }
  finally { clock.mock.restore(); }

  await fixture.close();
  ({ host: fixture, sessions, access } = await launch(volumes));
  assert.equal((await command(READ_WEB_PAGE, read, otherHandle)).status, 401);
  const reopened = await attempt(password.toString());
  assert.equal(reopened.status, 200);
  const opened = await command(READ_WEB_PAGE, read, (await reopened.json()).handle);
  assert.equal(opened.status, 200);
  assert.ok((await opened.text()).includes(receipt.document.documentId));
  password.fill(0);
});
