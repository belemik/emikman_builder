import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  HEADING_APPLY_PROFILE, HEADING_PROPOSAL_FIELD, type HeadingApproval, type HeadingProposal,
} from '../../src/projects/heading-proposal.dto';
import { SAVE_COMPONENT_PAGE, SAVE_WEB_PAGE, webPageCommandVersion } from '../../src/projects/web-page-repository.dto';
import { preflightJsonKeysUnicode } from '../../src/readonly/json-preflight-keys';
import { isRecord } from './gateway';
import { parseHeadingPin, readPinnedHeading, validateHeadingChange } from './pilot-heading';

const ttlMs = 5 * 60_000;
const hex = (value: unknown, size: number): value is string =>
  typeof value === 'string' && value.length === size && /^[0-9a-f]+$/u.test(value);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function readJson(bytes: Uint8Array): unknown {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (preflightJsonKeysUnicode(text).kind !== 'rejected') return JSON.parse(text);
  } catch { /* Reject invalid JSON and UTF-8. */ }
  return null;
}

function readTicket(value: unknown): HeadingApproval | null {
  if (!isRecord(value) || Object.keys(value).length !== 8 || value.kind !== 'proposal'
    || value.validation !== 'passed' || (value.contract !== '0.1' && value.contract !== '0.2')
    || !Number.isSafeInteger(value.expiresAt) || !hex(value.nonce, 32) || !hex(value.candidateSha256, 64)) return null;
  const pin = parseHeadingPin(value.pin);
  const diff = value.scopeDiff;
  if (!pin || !isRecord(diff) || Object.keys(diff).length !== 3 || diff.path !== HEADING_PROPOSAL_FIELD
    || typeof diff.before !== 'string' || diff.before.length > 100 || typeof diff.after !== 'string' || diff.after.length > 100) return null;
  return { kind: 'proposal', validation: 'passed', pin, contract: value.contract, expiresAt: value.expiresAt as number,
    candidateSha256: value.candidateSha256, nonce: value.nonce, scopeDiff: { path: diff.path, before: diff.before, after: diff.after } };
}

export function createHeadingApproval() {
  const key = randomBytes(32);
  const sign = (proof: string, account: string) => createHmac('sha256', key)
    .update(HEADING_APPLY_PROFILE).update('\0').update(account).update('\0').update(proof).digest();

  function issue(account: string, proposal: HeadingProposal, read: Record<string, unknown>) {
    const base = readPinnedHeading(proposal.pin, read);
    if (typeof base === 'string') return null;
    const candidate = validateHeadingChange(base, proposal.scopeDiff.after);
    if (!candidate || candidate.diff.before !== proposal.scopeDiff.before) return null;
    const ticket: HeadingApproval = { ...proposal, expiresAt: Date.now() + ttlMs,
      candidateSha256: sha256(candidate.payload), nonce: randomBytes(16).toString('hex') };
    const proof = Buffer.from(JSON.stringify(ticket)).toString('base64url');
    return proof + '.' + sign(proof, account).toString('hex');
  }

  function inspect(bytes: Uint8Array, account: string, statusOnly: boolean) {
    const request = readJson(bytes);
    if (!isRecord(request) || Object.keys(request).length !== 2 || request.approved !== true || typeof request.ticket !== 'string') return null;
    const parts = /^([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/u.exec(request.ticket);
    if (!parts) return null;
    const [, proof, signature] = parts;
    const decoded = Buffer.from(proof, 'base64url');
    if (decoded.toString('base64url') !== proof) return null;
    // After a restart, status may still match exact bytes in the authenticated
    // repository ledger. Only a current, signed approval can dispatch a write.
    if (!statusOnly && !timingSafeEqual(sign(proof, account), Buffer.from(signature, 'hex'))) return null;
    const ticket = readTicket(readJson(decoded));
    if (!ticket) return null;
    return { ticket, expired: Date.now() >= ticket.expiresAt, idempotencyKey: 'ai-heading-' + sha256(request.ticket) };
  }

  function command(approval: NonNullable<ReturnType<typeof inspect>>, read: Record<string, unknown>) {
    const { ticket, idempotencyKey } = approval;
    const base = readPinnedHeading(ticket.pin, read);
    if (typeof base === 'string' || base.page.version !== ticket.contract) return null;
    const candidate = validateHeadingChange(base, ticket.scopeDiff.after);
    if (!candidate || candidate.diff.before !== ticket.scopeDiff.before || sha256(candidate.payload) !== ticket.candidateSha256) return null;
    const operation = ticket.contract === '0.2' ? SAVE_COMPONENT_PAGE : SAVE_WEB_PAGE;
    const expectedRevision = ticket.pin.projectRevision;
    return { operation, bytes: Buffer.from(JSON.stringify({ dtoVersion: webPageCommandVersion(operation),
      projectId: expectedRevision.projectId, expectedRevision, documentId: ticket.pin.documentId,
      payload: candidate.payload, idempotencyKey })) } as const;
  }

  return { issue, inspect, command };
}
