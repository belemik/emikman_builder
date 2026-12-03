import { randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startCTestHttp, type CWebAsset } from '../../server/projects/c-test-http';
import { createPilotHeadingProposal, parseHeadingProposal, syntheticHeading } from '../../server/ai/pilot-heading';
import { createFakeBudgetProvider } from '../../server/ai/fake-provider';
import { UsageLedger } from '../../server/ai/usage-ledger';
import { isHeadingOperationId } from '../../src/projects/heading-proposal.dto';
import { createHeadingApproval } from '../../server/ai/pilot-heading-approval';
import { createBrowserAccess } from './browser-access';
import { createDevPasswordGate, devPasswordPath } from './dev-password';
import { CTestSessions } from '../../server/projects/c-test-sessions';
import { adoptBTestVolume, createBTestVolume } from '../../server/projects/b-test-volume';

const tmp = realpathSync(tmpdir());
const { values, tokens } = parseArgs({
  options: { 'unified-workspace': { type: 'boolean' }, 'project-library': { type: 'boolean' }, 'fake-ai': { type: 'boolean' }, 'ai-budget-fake': { type: 'boolean' }, 'safe-apply': { type: 'boolean' }, 'dev-password': { type: 'boolean' }, resume: { type: 'string' }, port: { type: 'string' }, 'test-drop-edit': { type: 'boolean' }, 'test-drop-site': { type: 'boolean' }, 'test-drop-shell': { type: 'boolean' } },
  tokens: true,
});
const namesSeen = new Set<string>();
for (const token of tokens) {
  if (token.kind !== 'option' || namesSeen.has(token.name)) throw Error('PILOT_ARGUMENTS');
  namesSeen.add(token.name);
}
const path = values.resume;
const fakeAI = values['fake-ai'] === true;
const budgetFake = values['ai-budget-fake'] === true;
if (budgetFake && !fakeAI) throw Error('PILOT_BUDGET_REQUIRES_FAKE_AI');
const safeApply = values['safe-apply'] === true;
if (safeApply && !fakeAI) throw Error('PILOT_SAFE_APPLY_REQUIRES_FAKE_AI');
const projectLibrary = values['project-library'] === true;
const unifiedWorkspace = values['unified-workspace'] === true;
const drop = values['test-drop-edit'] === true;
const port = values.port === undefined ? undefined : Number(values.port);
if ((path !== undefined && !path)
  || (values.port !== undefined && (!/^[0-9]{4,5}$/.test(values.port) || !port || port < 1024 || port > 65535))) {
  throw Error('Usage: start.ts [--dev-password] [--fake-ai] [--ai-budget-fake] [--safe-apply] [--project-library] [--unified-workspace] [--resume PATH] [--port PORT] [--test-drop-edit] [--test-drop-site] [--test-drop-shell]');
}

function loadVolumes(file: string): { main: string; ledger: string; aiBudget?: string } {
  const directory = dirname(file);
  if (dirname(directory) !== tmp || !basename(directory).startsWith('zarya-web-browser-')
    || basename(file) !== 'volumes.json' || realpathSync(file) !== file) throw Error('PILOT_STATE_PATH');
  const parent = lstatSync(directory), manifest = lstatSync(file);
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o777) !== 0o700
    || !manifest.isFile() || manifest.uid !== process.getuid?.() || manifest.nlink !== 1
    || (manifest.mode & 0o777) !== 0o600 || manifest.size > 2048) throw Error('PILOT_STATE_MODE');
  const volumes: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!volumes || typeof volumes !== 'object' || Object.keys(volumes).length !== (budgetFake ? 3 : 2)
    || !('main' in volumes) || typeof volumes.main !== 'string' || !('ledger' in volumes)
    || typeof volumes.ledger !== 'string' || adoptBTestVolume(volumes.main).role !== 'main'
    || adoptBTestVolume(volumes.ledger).role !== 'ledger') throw Error('PILOT_STATE');
  const id = 'aiBudget' in volumes ? volumes.aiBudget : undefined;
  if (budgetFake ? !isHeadingOperationId(id) : 'aiBudget' in volumes) throw Error('PILOT_BUDGET_STATE');
  return { main: volumes.main, ledger: volumes.ledger, aiBudget: isHeadingOperationId(id) ? id : undefined };
}

const dist = fileURLToPath(new URL('./dist-pilot/', import.meta.url));
const assets = new Map<string, CWebAsset>();
function add(url: string, file: string, mediaType: string, limit: number) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw Error('PILOT_ASSET');
  let body = readFileSync(file);
  if (url === '/' && (fakeAI || projectLibrary || unifiedWorkspace)) {
    const original = body.toString('utf8');
    const attributes = [budgetFake && 'data-ai-budget="enabled"', fakeAI && 'data-fake-ai="enabled"', projectLibrary && 'data-project-library="enabled"', unifiedWorkspace && 'data-unified-workspace="enabled"'].filter(Boolean).join(' ');
    const optedIn = original.replace('<html lang="ru">', '<html lang="ru" ' + attributes + '>');
    if (optedIn === original) throw Error('PILOT_OPT_IN');
    body = Buffer.from(optedIn);
  }
  assets.set(url, { mediaType, body });
}
add('/', join(dist, 'index.html'), 'text/html; charset=utf-8', 8192);
const names = readdirSync(join(dist, 'assets'));
if (names.length < 2 || names.length > 48) throw Error('PILOT_ASSET_COUNT');
for (const name of names) {
  const entry = /^index-[\w-]+\.(js|css)$/.exec(name);
  const font = /^manrope-[a-z-]+-(400|600|700)-normal-[\w-]+\.(woff2?|woff)$/.exec(name);
  if (!entry && !font) throw Error('PILOT_ASSET_NAME');
  const mediaType = entry ? (entry[1] === 'js' ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8')
    : 'font/' + font?.[2];
  add('/assets/' + name, join(dist, 'assets', name), mediaType, entry ? 512 * 1024 : 64 * 1024);
}
add('/icons/globe-01.svg', fileURLToPath(new URL('../../public/icons/globe-01.svg', import.meta.url)),
  'image/svg+xml', 16 * 1024);

if (unifiedWorkspace) add('/ds/close-1.svg', fileURLToPath(new URL('../../public/ds/close-1.svg', import.meta.url)), 'image/svg+xml', 4096);

const directory = mkdtempSync(join(tmp, 'zarya-web-browser-'));
const state = path ?? join(directory, 'volumes.json');
const volumes = path ? loadVolumes(path)
  : { main: createBTestVolume('main').directory, ledger: createBTestVolume('ledger').directory, ...(budgetFake ? { aiBudget: randomUUID() } : {}) };
if (!path) writeFileSync(state, JSON.stringify(volumes), { mode: 0o600, flag: 'wx', flush: budgetFake });

let usageLedger: UsageLedger | undefined;
let fakeBudgetProvider: ReturnType<typeof createFakeBudgetProvider> | undefined;
if (volumes.aiBudget) {
  try {
    usageLedger = new UsageLedger(dirname(state), { id: volumes.aiBudget, cap: 10, reserve: 6 }, !path);
    fakeBudgetProvider = createFakeBudgetProvider(dirname(state), volumes.aiBudget, !path, syntheticHeading);
    if (path) usageLedger.recover(fakeBudgetProvider.readUsage);
  } catch {
    fakeBudgetProvider?.close();
    usageLedger?.close();
    fakeBudgetProvider = undefined;
    usageLedger = undefined;
    console.error('AI_BUDGET_UNAVAILABLE');
  }
}

const sessions = new CTestSessions();
const access = createBrowserAccess(sessions);
const browserAccess = values['dev-password'] ? { ...access, devPassword: {
  verify: createDevPasswordGate(devPasswordPath()), grantOwner: access.grantOwner,
} } : access;
const credentials = join(directory, 'studio-access.json');
let issue = 0;
function issueCredentials() {
  const ownerCode = browserAccess.issue('a'.repeat(32));
  const foreignCode = browserAccess.issue('b'.repeat(32));
  const next = join(directory, 'studio-access-' + ++issue + '.tmp');
  writeFileSync(next, JSON.stringify({ ownerCode, foreignCode }, null, 2), { mode: 0o600, flag: 'wx' });
  renameSync(next, credentials);
}
issueCredentials();
const harness = await startCTestHttp({ ...volumes, sessions, webPageProfile: { assets, dropEditResponseOnce: drop, dropSiteResponseOnce: values['test-drop-site'] === true, dropShellResponseOnce: values['test-drop-shell'] === true, port, workspace: true, site: true, components: true, browserAccess,
  ...(fakeAI ? { headingProposal: { parse: parseHeadingProposal, propose: createPilotHeadingProposal(budgetFake
      ? usageLedger && fakeBudgetProvider ? { ledger: usageLedger, send: fakeBudgetProvider.send } : 'unavailable'
      : undefined),
    ...(budgetFake ? { budgetStatus(account, projectId, operationId, confirmUnregistered) {
      if (!usageLedger) throw Error('AI_BUDGET_UNAVAILABLE');
      return usageLedger.snapshot({ account, projectId }, operationId, confirmUnregistered);
    } } : {}),
    ...(safeApply ? { approval: createHeadingApproval() } : {}), } } : {}), } });
console.log(JSON.stringify({ url: harness.url, credentials, state, pid: process.pid }));
process.on('SIGUSR2', () => {
  try { issueCredentials(); } catch { console.error('Could not issue a new synthetic session. Restart with --resume.'); }
});
let closing = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    void harness.close().then(() => {
      fakeBudgetProvider?.close();
      usageLedger?.close();
      process.exit(0);
    }).catch(() => process.exit(1));
  });
}
