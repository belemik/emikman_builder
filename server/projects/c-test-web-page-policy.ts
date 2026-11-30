import {
  ADD_WEB_PAGE_DOCUMENT, CREATE_WEB_PAGE_PROJECT, LIST_WEB_PAGE_DOCUMENTS, READ_WEB_PAGE, SAVE_WEB_PAGE, SAVE_COMPONENT_PAGE, hasWebStudioReceiptDeadline, webPageCommandVersion,
} from '../../src/projects/web-page-repository.dto';
import { SITE_READ, SITE_WRITE } from '../../src/projects/site-manifest.dto';
import { SHELL_WRITE } from '../../src/projects/site-shell.dto';
import type { CJob } from './c-test-policy';

export const WEB_PAGE_HTTP_SCOPE = 'C_WEB_PAGE_TEST_ONLY';
export const WEB_PAGE_HTTP_PATH = '/c-test/web-page/v1';
export const WEB_PAGE_WORKSPACE_HTTP_SCOPE = 'C_WEB_PAGE_WORKSPACE_TEST_ONLY';
export const WEB_PAGE_WORKSPACE_HTTP_PATH = '/c-test/web-page/v2';
export const WEB_PAGE_WORKSPACE_OUTPUT_BYTES = 32768;
const workspaceOperations = [CREATE_WEB_PAGE_PROJECT, ADD_WEB_PAGE_DOCUMENT, LIST_WEB_PAGE_DOCUMENTS, SAVE_WEB_PAGE, READ_WEB_PAGE] as const;
export const WEB_PAGE_HTTP_OPERATIONS = ['create-project', SAVE_WEB_PAGE, READ_WEB_PAGE] as const;
export type CWebOperation = typeof WEB_PAGE_HTTP_OPERATIONS[number] | typeof workspaceOperations[number] | typeof SITE_READ | typeof SITE_WRITE | typeof SHELL_WRITE | typeof SAVE_COMPONENT_PAGE;
export const isCWebOperation = (op: unknown, workspace = false, site = false, components = false): op is CWebOperation =>
  (workspace ? workspaceOperations : WEB_PAGE_HTTP_OPERATIONS).some(candidate => op === candidate) || workspace && site && (op === SITE_READ || op === SITE_WRITE || op === SHELL_WRITE || components && op === SAVE_COMPONENT_PAGE);
export const isCWebWrite = (op: CWebOperation) => op !== READ_WEB_PAGE && op !== LIST_WEB_PAGE_DOCUMENTS && op !== SITE_READ;
// A separate workspace wire operation for the existing CAS append. The repository
// command, authority and receipt retain their existing SAVE_WEB_PAGE semantics.
export const webRepositoryOperation = (op: CWebOperation) => op === ADD_WEB_PAGE_DOCUMENT ? SAVE_WEB_PAGE : op;
export function webDecoder(op: CWebOperation) {
  const operation = webRepositoryOperation(op);
  return operation === 'create-project' ? null : webPageCommandVersion(operation);
}

export function isCWebJob(operation: unknown, mode: unknown, workspace: boolean, site: boolean, components: boolean): boolean {
  return isCWebOperation(operation, workspace, site, components) && (mode === 'command' || mode === 'reconcile' && isCWebWrite(operation)
    || mode === 'recover' && workspace && hasWebStudioReceiptDeadline(operation));
}

export const isCFault = (fault: unknown): fault is CJob['fault'] =>
  fault === 'none' || fault === 'spin' || fault === 'revoke-after-commit' || fault === 'before-web-commit';
