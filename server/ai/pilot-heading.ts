import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isWebPageRevision } from '../projects/b-test-web-page-command';
import { hasEntityIdShape } from '../../src/projects/compatibility';
import {
  HEADING_PROPOSAL_FIELD, HEADING_PROPOSAL_PROFILE, HEADING_PROMPT_LIMIT,
  type HeadingProposal, type HeadingProposalPin,
} from '../../src/projects/heading-proposal.dto';
import { WEB_PAGE_COMMAND_VERSION } from '../../src/projects/web-page-repository.dto';
import { preflightJsonKeysUnicode } from '../../src/readonly/json-preflight-keys';
import { preflightJsonGrammar } from '../../src/readonly/json-preflight-grammar';
import { validateEditablePage, type EditableWebPage } from '../../src/web-page/component-page';
import { WEB_PAGE_MAX_BYTES } from '../../src/web-page/validate';
import { createHeadingGateway, HERO_HEADING, IMPROVE_HEADING, isRecord } from './gateway';
import { fakeHeadingProvider } from './fake-provider';

const supportedPrompt = /^предложи(?:те)? (?:новый|другой) заголовок(?: hero)?[.!?]?$/iu;
const digestShape = /^[0-9a-f]{64}$/u;

export type ParsedHeadingProposal =
  | { kind: 'invalid' | 'unsupported-prompt' }
  | { kind: 'read'; pin: HeadingProposalPin; bytes: Buffer };

export function parseHeadingProposal(bytes: Uint8Array): ParsedHeadingProposal {
  let value: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (preflightJsonKeysUnicode(text).kind === 'rejected') return { kind: 'invalid' };
    value = JSON.parse(text);
  } catch { return { kind: 'invalid' }; }
  if (!isRecord(value) || Object.keys(value).length !== 6 || value.profile !== HEADING_PROPOSAL_PROFILE
    || typeof value.prompt !== 'string' || value.prompt.length > HEADING_PROMPT_LIMIT) return { kind: 'invalid' };
  const pin = parseHeadingPin(value);
  if (!pin) return { kind: 'invalid' };
  if (!supportedPrompt.test(value.prompt.trim())) return { kind: 'unsupported-prompt' };
  return { kind: 'read', bytes: readHeadingPage(pin), pin };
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

type Outcome = HeadingProposal | { kind: 'rejected'; code: 'STALE_BASE' | 'NO_CHANGE' | 'UNAVAILABLE' | 'INVALID_CANDIDATE' };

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

export function createPilotHeadingProposal() {
  const provider = fakeHeadingProvider(heading => {
    if (heading === 'День открытых мастерских') return 'Открытые мастерские: программа дня';
    if (heading.length <= 87) return heading + ' · программа';
    return 'Программа события';
  });
  const propose = createHeadingGateway(provider, {
    model: 'fake-heading-v1', timeoutMs: 600, maxRequestBytes: WEB_PAGE_MAX_BYTES,
    maxRequests: 64, maxOutputTokens: 128, outputTokenBudget: 8192,
  }, validateEditablePage);
  return async (pin: HeadingProposalPin, read: Record<string, unknown>): Promise<Outcome> => {
    const base = readPinnedHeading(pin, read);
    if (typeof base === 'string') return { kind: 'rejected', code: base };
    const result = await propose({ task: IMPROVE_HEADING, path: HERO_HEADING,
      base: { revisionId: pin.documentRevisionId, sha256: pin.sha256, payload: base.payload },
    });
    if (result.kind !== 'proposal') return { kind: 'rejected', code: result.code === 'NO_CHANGE' ? 'NO_CHANGE' : 'UNAVAILABLE' };
    if (result.change.path !== HERO_HEADING || result.change.before !== base.page.hero.heading
      || result.contract !== base.page.version || result.revisionId !== pin.documentRevisionId || result.sha256 !== pin.sha256) {
      return { kind: 'rejected', code: 'INVALID_CANDIDATE' };
    }
    const candidate = validateHeadingChange(base, result.change.after);
    if (!candidate) return { kind: 'rejected', code: 'INVALID_CANDIDATE' };
    return { kind: 'proposal', pin, contract: result.contract, validation: 'passed', scopeDiff: candidate.diff };
  };
}
