import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isWebPageRevision } from '../projects/b-test-web-page-command';
import { hasEntityIdShape } from '../../src/projects/compatibility';
import {
  HEADING_BUDGET_PROFILE, HEADING_BUDGET_STATUS_PROFILE, HEADING_PROPOSAL_FIELD, HEADING_PROPOSAL_PROFILE, HEADING_PROMPT_LIMIT, isHeadingOperationId,
  type HeadingProposal, type HeadingProposalPin,
} from '../../src/projects/heading-proposal.dto';
import { WEB_PAGE_COMMAND_VERSION } from '../../src/projects/web-page-repository.dto';
import { preflightJsonKeysUnicode } from '../../src/readonly/json-preflight-keys';
import { preflightJsonGrammar } from '../../src/readonly/json-preflight-grammar';
import { validateEditablePage, type EditableWebPage } from '../../src/web-page/component-page';
import { WEB_PAGE_MAX_BYTES } from '../../src/web-page/validate';
import { createHeadingGateway, dispatchFakeWithBudget, HERO_HEADING, IMPROVE_HEADING, isRecord, type BudgetFailure } from './gateway';
import type { UsageLedger } from './usage-ledger';
import { fakeHeadingProvider, type createFakeBudgetProvider } from './fake-provider';

const supportedPrompt = /^предложи(?:те)? (?:новый|другой) заголовок(?: hero)?[.!?]?$/iu;
const digestShape = /^[0-9a-f]{64}$/u;

export type ParsedHeadingProposal =
  | { kind: 'invalid' | 'unsupported-prompt' }
  | { kind: 'read'; pin: HeadingProposalPin; bytes: Buffer; operationId?: string };

function readObject(bytes: Uint8Array): Record<string, unknown> | null {
  let value: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (preflightJsonKeysUnicode(text).kind === 'rejected') return null;
    value = JSON.parse(text);
  } catch { return null; }
  return isRecord(value) ? value : null;
}

export function parseHeadingBudgetStatus(bytes: Uint8Array) {
  const value = readObject(bytes);
  if (!value || value.profile !== HEADING_BUDGET_STATUS_PROFILE || typeof value.projectId !== 'string'
    || !hasEntityIdShape(value.projectId, 'project')) return null;
  if (Object.keys(value).length === 2) return { projectId: value.projectId };
  if (!isHeadingOperationId(value.operationId)) return null;
  if (Object.keys(value).length === 3) return { projectId: value.projectId, operationId: value.operationId };
  if (Object.keys(value).length === 4 && value.confirmUnregistered === true) {
    return { projectId: value.projectId, operationId: value.operationId, confirmUnregistered: true };
  }
  return null;
}

export function parseHeadingProposal(bytes: Uint8Array, budget = false): ParsedHeadingProposal {
  const value = readObject(bytes);
  if (!value || Object.keys(value).length !== (budget ? 7 : 6)
    || value.profile !== (budget ? HEADING_BUDGET_PROFILE : HEADING_PROPOSAL_PROFILE)
    || (budget && !isHeadingOperationId(value.operationId))
    || typeof value.prompt !== 'string' || value.prompt.length > HEADING_PROMPT_LIMIT) return { kind: 'invalid' };
  const pin = parseHeadingPin(value);
  if (!pin) return { kind: 'invalid' };
  if (!supportedPrompt.test(value.prompt.trim())) return { kind: 'unsupported-prompt' };
  return { kind: 'read', bytes: readHeadingPage(pin), pin, operationId: budget ? value.operationId as string : undefined };
}

export function parseHeadingPin(value: unknown): HeadingProposalPin | null {
  if (!isRecord(value) || typeof value.documentId !== 'string' || !hasEntityIdShape(value.documentId, 'document')
    || typeof value.documentRevisionId !== 'string' || !hasEntityIdShape(value.documentRevisionId, 'document-revision')
    || typeof value.sha256 !== 'string' || !digestShape.test(value.sha256)) return null;
  const revision = value.projectRevision;
  if (!isRecord(revision) || typeof revision.projectId !== 'string' || !isWebPageRevision(revision, revision.projectId)) return null;
  return {
    projectRevision: revision, documentId: value.documentId,
    documentRevisionId: value.documentRevisionId, sha256: value.sha256,
  };
}

export function readHeadingPage(pin: HeadingProposalPin) {
  const revision = pin.projectRevision;
  return Buffer.from(JSON.stringify({ dtoVersion: WEB_PAGE_COMMAND_VERSION, projectId: revision.projectId, revision, documentId: pin.documentId }));
}

export function headingScopeDiff(base: EditableWebPage, candidate: EditableWebPage): HeadingProposal['scopeDiff'] | null {
  const { hero: { heading: before, ...originalHero }, ...originalPage } = base;
  const { hero: { heading: after, ...nextHero }, ...nextPage } = candidate;
  if (before === after || !isDeepStrictEqual(originalHero, nextHero) || !isDeepStrictEqual(originalPage, nextPage)) return null;
  return { path: HEADING_PROPOSAL_FIELD, before, after };
}

type Outcome = HeadingProposal | { kind: 'rejected'; code: 'STALE_BASE' | 'NO_CHANGE' | 'UNAVAILABLE' | 'INVALID_CANDIDATE' | BudgetFailure };

export function readPinnedHeading(pin: HeadingProposalPin, read: Record<string, unknown>) {
  const doc = read.document;
  if (read.kind !== 'web-page' || !isDeepStrictEqual(read.projectRevision, pin.projectRevision)
    || !isRecord(doc) || doc.documentId !== pin.documentId || doc.revisionId !== pin.documentRevisionId
    || doc.sha256 !== pin.sha256) return 'STALE_BASE';
  if (typeof doc.payload !== 'string' || doc.payload.length > Math.ceil(WEB_PAGE_MAX_BYTES / 3) * 4) return 'INVALID_CANDIDATE';
  const bytes = Buffer.from(doc.payload, 'base64');
  if (bytes.toString('base64') !== doc.payload || createHash('sha256').update(bytes).digest('hex') !== pin.sha256) return 'INVALID_CANDIDATE';
  let payload: string;
  try { payload = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return 'INVALID_CANDIDATE'; }
  const base = validateEditablePage(payload);
  if (!base.valid || base.value.version !== doc.contract) return 'INVALID_CANDIDATE';
  return { payload, page: JSON.parse(payload) as EditableWebPage };
}

export function validateHeadingChange(base: { page: EditableWebPage; payload: string }, after: string) {
  const scanned = preflightJsonGrammar(base.payload);
  if (scanned.kind !== 'grammar-structural-complete') return null;
  const { tokens } = scanned;
  const key = (token: typeof tokens[number], depth: number, name: string) =>
    token.kind === 'key' && token.depth === depth && JSON.parse(base.payload.slice(token.start, token.end)) === name;
  const hero = tokens.findIndex(token => key(token, 1, 'hero')) + 2;
  if (hero < 2 || tokens[hero]?.kind !== '{') return null;
  const end = tokens.findIndex((token, index) => index > hero && token.depth === 1 && token.kind === '}');
  const heading = tokens.slice(hero + 1, end).findIndex(token => key(token, 2, 'heading'));
  const span = tokens[hero + heading + 3];
  if (heading < 0 || span?.kind !== 'string') return null;
  // The only changed bytes are the JSON string at the typed target.
  const payload = base.payload.slice(0, span.start) + JSON.stringify(after) + base.payload.slice(span.end);
  const validated = validateEditablePage(payload);
  const diff = validated.valid && headingScopeDiff(base.page, JSON.parse(payload) as EditableWebPage);
  return diff ? { payload, diff } : null;
}

export function syntheticHeading(heading: string) {
  if (heading === 'День открытых мастерских') return 'Открытые мастерские: программа дня';
  if (heading.length <= 87) return heading + ' · программа';
  return 'Программа события';
}

type Budget = { ledger: UsageLedger; send: ReturnType<typeof createFakeBudgetProvider>['send'] };
export function createPilotHeadingProposal(budget?: Budget | 'unavailable') {
  const provider = fakeHeadingProvider(syntheticHeading);
  const propose = createHeadingGateway(provider, {
    model: 'fake-heading-v1', timeoutMs: 600, maxRequestBytes: WEB_PAGE_MAX_BYTES,
    maxRequests: 64, maxOutputTokens: 128, outputTokenBudget: 8192,
  }, validateEditablePage);
  return async (pin: HeadingProposalPin, read: Record<string, unknown>, account?: string, operationId?: string): Promise<Outcome> => {
    if (budget === 'unavailable' || (budget && (!account || !operationId)) || (operationId && !budget)) {
      return { kind: 'rejected', code: 'AI_BUDGET_UNAVAILABLE' };
    }
    const base = readPinnedHeading(pin, read);
    if (typeof base === 'string') return { kind: 'rejected', code: base };
    const revision = pin.projectRevision;
    const dispatch = budget && account && operationId ? dispatchFakeWithBudget(budget.ledger, {
      account, projectId: revision.projectId, operationId,
      digest: createHash('sha256').update(JSON.stringify([HEADING_BUDGET_PROFILE, HERO_HEADING, IMPROVE_HEADING,
        revision.projectId, revision.id, revision.integrity.value, pin.documentId, pin.documentRevisionId, pin.sha256])).digest('hex'),
    }, budget.send) : undefined;
    const result = await propose({ task: IMPROVE_HEADING, path: HERO_HEADING,
      base: { revisionId: pin.documentRevisionId, sha256: pin.sha256, payload: base.payload },
    }, dispatch);
    if (result.kind !== 'proposal') {
      switch (result.code) {
        case 'AI_BUDGET_EXHAUSTED': case 'AI_STATUS_REQUIRED': case 'AI_SCOPE_BLOCKED': case 'AI_OPERATION_CONFLICT': case 'AI_BUDGET_UNAVAILABLE': case 'AI_NOT_ADMITTED': case 'AI_ADMISSION_REFUSED':
        case 'NO_CHANGE': return { kind: 'rejected', code: result.code };
        case 'BUSY': return { kind: 'rejected', code: budget ? 'AI_STATUS_REQUIRED' : 'UNAVAILABLE' };
        default: return { kind: 'rejected', code: 'UNAVAILABLE' };
      }
    }
    if (result.change.path !== HERO_HEADING || result.change.before !== base.page.hero.heading
      || result.contract !== base.page.version || result.revisionId !== pin.documentRevisionId || result.sha256 !== pin.sha256) {
      return { kind: 'rejected', code: 'INVALID_CANDIDATE' };
    }
    const candidate = validateHeadingChange(base, result.change.after);
    if (!candidate) return { kind: 'rejected', code: 'INVALID_CANDIDATE' };
    return { kind: 'proposal', pin, contract: result.contract, validation: 'passed', scopeDiff: candidate.diff };
  };
}
