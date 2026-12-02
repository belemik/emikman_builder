import { parseSiteShell, SHELL_COMMAND_VERSION, SHELL_WRITE, type SiteShell } from '../../src/projects/site-shell.dto';
import { parsePersistedSite, parseSiteMetadata, siteMetadata, SITE_COMMAND_VERSION, SITE_PROJECT_PROFILE, SITE_READ, SITE_WRITE,
  type PersistedSite, type SiteMetadata } from '../../src/projects/site-manifest.dto';
import { hasEntityIdShape } from '../../src/projects/compatibility';
import type { ProjectRevisionReferenceDTO } from '../../src/projects/repository.dto';
import {
  ADD_WEB_PAGE_DOCUMENT, CREATE_WEB_PAGE_PROJECT, LIST_WEB_PAGE_DOCUMENTS, READ_WEB_PAGE, SAVE_WEB_PAGE, WEB_PAGE_COMMAND_VERSION, hasWebStudioReceiptDeadline,
  SAVE_COMPONENT_PAGE, COMPONENT_PAGE_COMMAND_VERSION, COMPONENT_PAGE_MANIFEST_PROFILE, isWebPageSave,
  WEB_PAGE_DOCUMENT_LIMIT, WEB_PAGE_MANIFEST_PROFILE, WEB_PAGE_WORKSPACE_COMMAND_VERSION, type WebPageDocumentSummary,
} from '../../src/projects/web-page-repository.dto';
import { WEB_PAGE_WORKSPACE_HTTP_PATH, WEB_PAGE_WORKSPACE_HTTP_SCOPE, webDecoder, type CWebOperation } from '../../server/projects/c-test-web-page-policy';
import { PROJECT_INGEST_TEST_PROFILE } from '../../server/projects/ingest-profile';
import { WEB_PAGE_MAX_BYTES } from '../../src/web-page/validate';
import { COMPONENT_PAGE_VERSION, validateEditablePage, type EditableWebPage } from '../../src/web-page/component-page';
import { COMPONENT_PAGE_CONTEXT } from '../../src/web-page/component-page-pins';
import { HEADING_APPLY, HEADING_APPLY_PROFILE, type HeadingApproval, type HeadingProposal } from '../../src/projects/heading-proposal.dto';

export type Locator = { readonly revision: ProjectRevisionReferenceDTO; readonly documentId: string };
export type PinnedContext = { readonly contract: '0.1' | '0.2'; readonly validator: string; readonly renderer: string; readonly assetCatalog: string };
export type Confirmed = Locator & { readonly revisionId: string; readonly sha256: string; readonly context: PinnedContext };
export type HeadingCommand = Readonly<{ op: typeof HEADING_APPLY; bytes: string; ticket: string; approval: HeadingApproval }>;
export type Command = Readonly<{ op: CWebOperation; bytes: string }> | HeadingCommand;
export type BrowserSession = Readonly<{ handle: string; accountTag: string }>;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const hex = (value: unknown): value is string => typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value);

function reference(value: unknown): ProjectRevisionReferenceDTO | null {
  const ref = record(value), hash = record(ref?.integrity);
  if (!ref || !hash || ref.kind !== 'project' || typeof ref.id !== 'string' || !hasEntityIdShape(ref.id, 'project-revision')
    || typeof ref.projectId !== 'string' || !hasEntityIdShape(ref.projectId, 'project')
    || hash.algorithm !== 'sha256' || hash.encoding !== 'hex-lower' || !hex(hash.value)
    || (hash.byteDomain !== 'zarya.project-manifest.jcs/v1' && hash.byteDomain !== WEB_PAGE_MANIFEST_PROFILE && hash.byteDomain !== COMPONENT_PAGE_MANIFEST_PROFILE && hash.byteDomain !== SITE_PROJECT_PROFILE)) return null;
  return { kind: ref.kind, id: ref.id, projectId: ref.projectId,
    integrity: { algorithm: hash.algorithm, encoding: hash.encoding, value: hash.value, byteDomain: hash.byteDomain } };
}

export async function loginWithPassword(password: string): Promise<BrowserSession> {
  const response = await fetch(WEB_PAGE_WORKSPACE_HTTP_PATH + '/session/dev-password', {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: password,
    credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(6000),
  }).catch(() => { throw Error('C_AUTH_NETWORK'); });
  const result = record(await response.json());
  if (!response.ok) {
    if (response.status === 429 && result?.error === 'C_PASSWORD_LIMIT') throw Error('C_PASSWORD_LIMIT');
    if (response.status === 503 && result?.error === 'C_PASSWORD_SETUP') throw Error('C_PASSWORD_SETUP');
    if (response.status === 405 && result?.error === 'C_METHOD') throw Error('C_PASSWORD_DISABLED');
    if (response.status === 401 && result?.scope === WEB_PAGE_WORKSPACE_HTTP_SCOPE && result.error === 'C_SESSION') {
      throw Error('C_PASSWORD_DENIED');
    }
    throw Error('C_AUTH_UNAVAILABLE');
  }
  if (result?.scope !== WEB_PAGE_WORKSPACE_HTTP_SCOPE || typeof result.handle !== 'string'
    || !/^zb_[0-9a-f]{32}$/.test(result.handle) || !hex(result.accountTag)) throw Error('C_CLAIM_RESPONSE');
  return { handle: result.handle, accountTag: result.accountTag };
}

export async function logoutSession(token: string): Promise<void> {
  const response = await fetch(WEB_PAGE_WORKSPACE_HTTP_PATH + '/session/logout', {
    method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
    signal: AbortSignal.timeout(6000), headers: { Authorization: 'Bearer ' + token },
  });
  const result = record(await response.json());
  if (!response.ok || result?.scope !== WEB_PAGE_WORKSPACE_HTTP_SCOPE || result.revoked !== true) throw Error('C_LOGOUT');
}

export function sameContext(a: PinnedContext, b: PinnedContext): boolean {
  return a.contract === b.contract && a.validator === b.validator && a.renderer === b.renderer && a.assetCatalog === b.assetCatalog;
}

export function dispatch(token: string, command: Command, status = false, signal?: AbortSignal): Promise<Record<string, unknown>> {
  return requestCommand(token, command, status ? 'status' : 'commands', signal);
}

async function requestCommand(token: string, command: Command, mode: 'commands' | 'status' | 'recovery', signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetch(WEB_PAGE_WORKSPACE_HTTP_PATH + '/' + mode + '/' + command.op, {
    method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token,
      'x-test-decoder-profile': command.op === HEADING_APPLY ? HEADING_APPLY_PROFILE : webDecoder(command.op) ?? PROJECT_INGEST_TEST_PROFILE.id },
    body: command.bytes,
  });
  const envelope = record(await response.json());
  if (envelope?.scope !== WEB_PAGE_WORKSPACE_HTTP_SCOPE) throw Error('C_SCOPE');
  const result = record(envelope.result);
  if (result?.kind === 'receipt-expired') {
    if (mode === 'status' && response.status === 410 && (hasWebStudioReceiptDeadline(command.op) || command.op === HEADING_APPLY)) return result;
    throw Error('C_RESULT_UNCONFIRMED');
  }
  if (result && (response.ok || mode !== 'recovery' && (response.status === 409 || response.status === 422))) return result;
  if (mode === 'commands' && command.op === READ_WEB_PAGE && response.status === 503 && !result
    && (envelope.error === 'C_CAPACITY' || envelope.error === 'C_QUEUE')) return { kind: 'read-busy' };
  // C_CAPACITY is emitted by acquire() before this request reaches Storage.
  // A full queue on the status endpoint says nothing about the original write.
  if (mode === 'commands' && (command.op === SITE_WRITE || command.op === SHELL_WRITE || isWebPageSave(command.op)) && response.status === 503 && !result
    && envelope.error === 'C_CAPACITY' && envelope.outcome === 'UNKNOWN_OUTCOME') return { kind: 'not-admitted' };
  if (response.status === 400 && envelope.error === 'C_COMMAND' && (command.op !== HEADING_APPLY || mode === 'commands')) {
    return { kind: 'invalid' };
  }
  if (response.status === 401 && envelope.error === 'C_SESSION') {
    return { kind: 'session-expired', notAdmitted: mode === 'commands' && envelope.outcome === 'NOT_ADMITTED' };
  }
  if (mode === 'commands' && response.status === 503 && envelope.outcome === 'NOT_ADMITTED'
    && (envelope.error === 'C_CAPACITY' || envelope.error === 'C_QUEUE')) return { kind: 'not-admitted' };
  if ((response.status === 401 || response.status === 403) && (command.op === READ_WEB_PAGE || command.op === LIST_WEB_PAGE_DOCUMENTS || command.op === SITE_READ)) return { kind: 'denied' };
  throw Error('C_RESULT_UNCONFIRMED');
}

export function createProject(payload: string): Command {
  return { op: CREATE_WEB_PAGE_PROJECT, bytes: JSON.stringify({
    dtoVersion: WEB_PAGE_WORKSPACE_COMMAND_VERSION, idempotencyKey: crypto.randomUUID(), payload,
  }) };
}

export function saveSite(revision: ProjectRevisionReferenceDTO, manifest: SiteMetadata): Command {
  return { op: SITE_WRITE, bytes: JSON.stringify({ dtoVersion: SITE_COMMAND_VERSION, projectId: revision.projectId,
    expectedRevision: revision, idempotencyKey: crypto.randomUUID(), manifest }) };
}

export function saveShell(revision: ProjectRevisionReferenceDTO, shell: SiteShell): Command {
  return { op: SHELL_WRITE, bytes: JSON.stringify({ dtoVersion: SHELL_COMMAND_VERSION, projectId: revision.projectId,
    expectedRevision: revision, idempotencyKey: crypto.randomUUID(), shell }) };
}

export function confirmShellSave(result: Record<string, unknown>, command: Command) {
  const request = record(JSON.parse(command.bytes)), receipt = record(result.receipt);
  const revision = reference(receipt?.revision);
  const shell = parseSiteShell(receipt?.shell);
  if (result.kind !== 'committed' || command.op !== SHELL_WRITE || receipt?.operation !== SHELL_WRITE || !request || !revision
    || revision.integrity.byteDomain !== SITE_PROJECT_PROFILE || receipt.projectId !== revision.projectId
    || request.projectId !== revision.projectId || request.idempotencyKey !== receipt.idempotencyKey
    || receipt.parentRevisionId !== record(request.expectedRevision)?.id
    || !shell || JSON.stringify(shell) !== JSON.stringify(parseSiteShell(request.shell))) throw Error('SHELL_RECEIPT');
  return { shell, revision };
}

export async function readSite(token: string, revision: ProjectRevisionReferenceDTO): Promise<{ site: PersistedSite | null; shell: SiteShell | null }> {
  const result = await dispatch(token, { op: SITE_READ, bytes: JSON.stringify({
    dtoVersion: SITE_COMMAND_VERSION, projectId: revision.projectId, revision,
  }) });
  if (result.kind !== 'site-manifest' || JSON.stringify(reference(result.projectRevision)) !== JSON.stringify(revision)) throw Error('SITE_READ');
  if (result.site === null && result.shell === undefined && revision.integrity.byteDomain !== SITE_PROJECT_PROFILE) return { site: null, shell: null };
  const site = parsePersistedSite(result.site, revision.projectId);
  if (!site || revision.integrity.byteDomain !== SITE_PROJECT_PROFILE) throw Error('SITE_BINDING');
  const shell = result.shell === undefined ? null : parseSiteShell(result.shell);
  if (result.shell !== undefined && !shell) throw Error('SHELL_READ');
  return { site, shell };
}

export function confirmSiteSave(result: Record<string, unknown>, command: Command) {
  const request = record(JSON.parse(command.bytes));
  const receipt = record(result.receipt);
  const revision = reference(receipt?.revision);
  if (result.kind !== 'committed' || command.op !== SITE_WRITE || receipt?.operation !== SITE_WRITE || !request || !revision
    || revision.integrity.byteDomain !== SITE_PROJECT_PROFILE || receipt.projectId !== revision.projectId
    || request.projectId !== revision.projectId || request.idempotencyKey !== receipt.idempotencyKey
    || receipt.parentRevisionId !== record(request.expectedRevision)?.id) throw Error('SITE_RECEIPT');
  const site = parsePersistedSite(receipt.site, revision.projectId);
  const submitted = parseSiteMetadata(request.manifest, revision.projectId);
  if (!site || !submitted || JSON.stringify(siteMetadata(site)) !== JSON.stringify(submitted)) throw Error('SITE_RECEIPT_PINS');
  return { site, revision };
}

export async function listDocuments(token: string) {
  const result = await dispatch(token, {
    op: LIST_WEB_PAGE_DOCUMENTS, bytes: JSON.stringify({ dtoVersion: WEB_PAGE_WORKSPACE_COMMAND_VERSION }),
  });
  if (result.kind === 'session-expired') throw Error('C_WEB_SESSION');
  if (result.kind !== 'web-page-list' || !Array.isArray(result.documents)
    || result.documents.length > WEB_PAGE_DOCUMENT_LIMIT || typeof result.truncated !== 'boolean') throw Error('C_WEB_LIST');
  const documents: WebPageDocumentSummary[] = result.documents.map(value => {
    const entry = record(value);
    const revision = reference(entry?.revision);
    if (!entry || !revision || revision.integrity.byteDomain !== WEB_PAGE_MANIFEST_PROFILE && revision.integrity.byteDomain !== COMPONENT_PAGE_MANIFEST_PROFILE && revision.integrity.byteDomain !== SITE_PROJECT_PROFILE
      || typeof entry.title !== 'string' || entry.title.length > 200
      || typeof entry.documentId !== 'string' || !hasEntityIdShape(entry.documentId, 'document')
      || typeof entry.revisionId !== 'string' || !hasEntityIdShape(entry.revisionId, 'document-revision')
      || !hex(entry.sha256)) throw Error('C_WEB_LIST_ITEM');
    return { title: entry.title, revision, documentId: entry.documentId, revisionId: entry.revisionId, sha256: entry.sha256 };
  });
  return { documents, truncated: result.truncated };
}

export function addPage(revision: ProjectRevisionReferenceDTO, payload: string): Command {
  return writeDocument(ADD_WEB_PAGE_DOCUMENT, revision, null, payload);
}

export function savePage(revision: ProjectRevisionReferenceDTO, documentId: string, page: EditableWebPage): Command {
  const operation = page.version === COMPONENT_PAGE_VERSION ? SAVE_COMPONENT_PAGE : SAVE_WEB_PAGE;
  return writeDocument(operation, revision, documentId, JSON.stringify(page));
}

export function approveHeading(ticket: string, proposal: HeadingProposal): HeadingCommand {
  const match = /^([A-Za-z0-9_-]+)\.[0-9a-f]{64}$/u.exec(ticket);
  if (!match || ticket.length > 4096) throw Error('INVALID_CANDIDATE');
  const data = Uint8Array.from(atob(match[1].replaceAll('-', '+').replaceAll('_', '/')), value => value.charCodeAt(0));
  const sealed = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)));
  if (!sealed || Object.keys(sealed).length !== 8 || sealed.kind !== 'proposal' || sealed.validation !== 'passed'
    || sealed.contract !== proposal.contract || JSON.stringify(sealed.pin) !== JSON.stringify(proposal.pin)
    || JSON.stringify(sealed.scopeDiff) !== JSON.stringify(proposal.scopeDiff) || !hex(sealed.candidateSha256)
    || typeof sealed.expiresAt !== 'number' || !Number.isSafeInteger(sealed.expiresAt)
    || typeof sealed.nonce !== 'string' || !/^[0-9a-f]{32}$/u.test(sealed.nonce)) throw Error('INVALID_CANDIDATE');
  const approval: HeadingApproval = { ...proposal, candidateSha256: sealed.candidateSha256, expiresAt: sealed.expiresAt, nonce: sealed.nonce };
  return { op: HEADING_APPLY, approval, ticket, bytes: JSON.stringify({ ticket, approved: true }) };
}

export async function confirmHeadingSave(result: Record<string, unknown>, command: HeadingCommand) {
  const { approval, ticket } = command;
  const receipt = record(result.receipt);
  const revision = reference(receipt?.revision);
  const project = approval.pin.projectRevision;
  const key = await digest(new TextEncoder().encode(ticket));
  if (result.kind !== 'committed' || !revision || receipt?.operation !== (approval.contract === '0.2' ? SAVE_COMPONENT_PAGE : SAVE_WEB_PAGE)
    || revision.projectId !== project.projectId || revision.id === project.id || receipt.projectId !== project.projectId
    || receipt.parentRevisionId !== project.id || receipt.idempotencyKey !== 'ai-heading-' + key) throw Error('AI_RECEIPT');
  const confirmed = confirmedPage(revision, receipt.document);
  if (confirmed.documentId !== approval.pin.documentId || confirmed.revisionId === approval.pin.documentRevisionId
    || confirmed.sha256 !== approval.candidateSha256 || confirmed.context.contract !== approval.contract) throw Error('AI_RECEIPT_DIGEST');
  return confirmed;
}

function writeDocument(op: typeof ADD_WEB_PAGE_DOCUMENT | typeof SAVE_WEB_PAGE | typeof SAVE_COMPONENT_PAGE,
  revision: ProjectRevisionReferenceDTO, documentId: string | null, payload: string): Command {
  return { op, bytes: JSON.stringify({
    dtoVersion: op === SAVE_COMPONENT_PAGE ? COMPONENT_PAGE_COMMAND_VERSION : WEB_PAGE_COMMAND_VERSION, projectId: revision.projectId, expectedRevision: revision,
    documentId, payload, idempotencyKey: crypto.randomUUID(),
  }) };
}

export function readPage(locator: Locator): Command {
  return { op: READ_WEB_PAGE, bytes: JSON.stringify({
    dtoVersion: WEB_PAGE_COMMAND_VERSION, projectId: locator.revision.projectId,
    revision: locator.revision, documentId: locator.documentId,
  }) };
}

export function confirmedPage(revision: ProjectRevisionReferenceDTO, value: unknown): Confirmed {
  const doc = record(value);
  if (revision.integrity.byteDomain !== WEB_PAGE_MANIFEST_PROFILE && revision.integrity.byteDomain !== COMPONENT_PAGE_MANIFEST_PROFILE && revision.integrity.byteDomain !== SITE_PROJECT_PROFILE || !doc
    || typeof doc.documentId !== 'string' || !hasEntityIdShape(doc.documentId, 'document')
    || typeof doc.revisionId !== 'string' || !hasEntityIdShape(doc.revisionId, 'document-revision')
    || !hex(doc.sha256) || (doc.contract !== '0.1' && doc.contract !== '0.2') || !hex(doc.validator) || !hex(doc.renderer) || !hex(doc.assetCatalog)) {
    throw Error('C_WEB_RECEIPT');
  }
  const context: PinnedContext = { contract: doc.contract, validator: doc.validator, renderer: doc.renderer, assetCatalog: doc.assetCatalog };
  if (context.contract === '0.2' && !sameContext(context, COMPONENT_PAGE_CONTEXT)) throw Error('C_WEB_CONTEXT_CHANGED');
  return { revision, documentId: doc.documentId, revisionId: doc.revisionId, sha256: doc.sha256, context };
}

export async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function confirmSave(result: Record<string, unknown>, command: Command) {
  const request = record(JSON.parse(command.bytes));
  const receipt = record(result.receipt);
  const revision = reference(receipt?.revision);
  const create = command.op === CREATE_WEB_PAGE_PROJECT;
  if (result.kind !== 'committed' || receipt?.operation !== (command.op === ADD_WEB_PAGE_DOCUMENT ? SAVE_WEB_PAGE : command.op)
    || !revision || !request || receipt.projectId !== revision.projectId
    || receipt.idempotencyKey !== request.idempotencyKey || typeof request.payload !== 'string'
    || (create ? receipt.parentRevisionId !== null
      : revision.projectId !== request.projectId || receipt.parentRevisionId !== record(request.expectedRevision)?.id)) {
    throw Error('C_WEB_RECEIPT');
  }
  const confirmed = confirmedPage(revision, receipt.document);
  if (confirmed.context.contract !== (command.op === SAVE_COMPONENT_PAGE ? '0.2' : '0.1')
    || (isWebPageSave(command.op) && confirmed.documentId !== request.documentId)
    || confirmed.sha256 !== await digest(new TextEncoder().encode(request.payload))) throw Error('C_WEB_DIGEST');
  return confirmed;
}

export type OperationProof = { kind: 'committed'; revision: Confirmed['revision']; documentId?: string }
  | { kind: 'rejected' };

export async function recoverOperation(token: string, command: Command): Promise<OperationProof | 'session-expired'> {
  const proof = await requestCommand(token, command, 'recovery');
  if (proof.kind === 'session-expired') return proof.kind;
  if (typeof proof.operationId !== 'string' || !/^bop_[0-9a-f-]{36}$/.test(proof.operationId)) throw Error('C_WEB_OPERATION_PROOF');
  if (proof.kind === 'operation-rejected' && proof.operationStatus === 'REJECTED') {
    const request = command.op === HEADING_APPLY ? {
      idempotencyKey: 'ai-heading-' + await digest(new TextEncoder().encode(command.ticket)),
      projectId: command.approval.pin.projectRevision.projectId,
    } : record(JSON.parse(command.bytes));
    if (!request || proof.idempotencyKey !== request.idempotencyKey || proof.projectId !== (request.projectId ?? null)) {
      throw Error('C_WEB_OPERATION_PROOF');
    }
    return { kind: 'rejected' };
  }
  if (proof.kind !== 'operation-recovered' || proof.operationStatus !== 'COMMITTED') throw Error('C_WEB_OPERATION_PROOF');
  // The proof carries the same immutable outcome fields as a committed write.
  const committed = { ...proof, kind: 'committed' };
  const { revision, documentId } = command.op === SHELL_WRITE ? { ...confirmShellSave(committed, command), documentId: undefined }
    : command.op === SITE_WRITE ? { ...confirmSiteSave(committed, command), documentId: undefined }
    : command.op === HEADING_APPLY ? await confirmHeadingSave(committed, command)
    : await confirmSave(committed, command);
  return { kind: 'committed', revision, documentId };
}

export function parseLocator(text: string): Locator | null {
  if (text.length > 1024) return null;
  try {
    const value = record(JSON.parse(text));
    const revision = reference(value?.revision);
    if (!value || !revision || revision.integrity.byteDomain !== WEB_PAGE_MANIFEST_PROFILE && revision.integrity.byteDomain !== COMPONENT_PAGE_MANIFEST_PROFILE && revision.integrity.byteDomain !== SITE_PROJECT_PROFILE
      || typeof value.documentId !== 'string' || !hasEntityIdShape(value.documentId, 'document')) return null;
    return { revision, documentId: value.documentId };
  } catch { return null; }
}

export async function openPage(result: Record<string, unknown>, locator: Locator) {
  const revision = reference(result.projectRevision);
  const document = record(result.document);
  if (result.kind !== 'web-page' || !revision || JSON.stringify(revision) !== JSON.stringify(locator.revision)
    || document?.documentId !== locator.documentId || typeof document.payload !== 'string'
    || document.payload.length > Math.ceil(WEB_PAGE_MAX_BYTES / 3) * 4) throw Error('C_WEB_READ');
  const confirmed = confirmedPage(revision, document);
  const bytes = Uint8Array.from(atob(document.payload), ch => ch.charCodeAt(0));
  if (bytes.length > WEB_PAGE_MAX_BYTES || confirmed.sha256 !== await digest(bytes)) throw Error('C_WEB_DIGEST');
  const validated = validateEditablePage(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  if (!validated.valid || validated.value.version !== confirmed.context.contract) throw Error('C_WEB_VALIDATION');
  const projectName = typeof result.projectName === 'string' && result.projectName.trim() ? result.projectName : undefined;
  return { confirmed, page: validated.value, projectName };
}
