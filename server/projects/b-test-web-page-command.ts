import { hasEntityIdShape } from '../../src/projects/compatibility';
import type { ProjectRevisionReferenceDTO, RequestJson } from '../../src/projects/repository.dto';
import {
  CREATE_WEB_PAGE_PROJECT, LIST_WEB_PAGE_DOCUMENTS, READ_WEB_PAGE, SAVE_WEB_PAGE,
  WEB_PAGE_WORKSPACE_COMMAND_VERSION, WEB_PAGE_MANIFEST_PROFILE, COMPONENT_PAGE_MANIFEST_PROFILE,
  SAVE_COMPONENT_PAGE, isWebPageSave, webPageCommandVersion,
} from '../../src/projects/web-page-repository.dto';
import { parseSiteMetadata, SITE_COMMAND_VERSION, SITE_PROJECT_PROFILE, SITE_READ, SITE_WRITE } from '../../src/projects/site-manifest.dto';
import { parseSiteShell, SHELL_COMMAND_VERSION, SHELL_WRITE } from '../../src/projects/site-shell.dto';
import { validateComponentPage } from '../../src/web-page/component-page';
import { validateWebPage } from '../../src/web-page/validate';

function record(value: unknown, fields: readonly string[]): value is Record<string, RequestJson> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

/** Inspects only the decoder's owned data tree. The decoded payload is never reserialized. */
export function isWebPageCommand(operation: string, data: RequestJson): boolean {
  if (operation === CREATE_WEB_PAGE_PROJECT) {
    return record(data, ['dtoVersion', 'payload', 'idempotencyKey']) &&
      data.dtoVersion === WEB_PAGE_WORKSPACE_COMMAND_VERSION && validateWebPage(data.payload).valid;
  }
  if (operation === LIST_WEB_PAGE_DOCUMENTS) {
    return record(data, ['dtoVersion']) && data.dtoVersion === WEB_PAGE_WORKSPACE_COMMAND_VERSION;
  }
  if (operation === SHELL_WRITE) {
    return record(data, ['dtoVersion', 'projectId', 'expectedRevision', 'idempotencyKey', 'shell'])
      && data.dtoVersion === SHELL_COMMAND_VERSION && typeof data.projectId === 'string'
      && hasEntityIdShape(data.projectId, 'project') && isWebPageRevision(data.expectedRevision, data.projectId)
      && parseSiteShell(data.shell) !== null;
  }
  if (operation === SITE_WRITE || operation === SITE_READ) {
    const writing = operation === SITE_WRITE;
    const refField = writing ? 'expectedRevision' : 'revision';
    return record(data, ['dtoVersion', 'projectId', refField, ...(writing ? ['idempotencyKey', 'manifest'] : [])])
      && data.dtoVersion === SITE_COMMAND_VERSION
      && typeof data.projectId === 'string' && hasEntityIdShape(data.projectId, 'project')
      && isWebPageRevision(data[refField], data.projectId)
      && (!writing || parseSiteMetadata(data.manifest, data.projectId) !== null);
  }
  const writing = isWebPageSave(operation);
  if (!writing && operation !== READ_WEB_PAGE) return false;
  const fields = writing ? ['expectedRevision', 'idempotencyKey', 'payload'] : ['revision'];
  if (!record(data, ['dtoVersion', 'projectId', 'documentId', ...fields])
    || data.dtoVersion !== webPageCommandVersion(operation)
    || typeof data.projectId !== 'string' || !hasEntityIdShape(data.projectId, 'project')) return false;
  if (!(operation === SAVE_WEB_PAGE && data.documentId === null)
    && (typeof data.documentId !== 'string' || !hasEntityIdShape(data.documentId, 'document'))) return false;

  return isWebPageRevision(writing ? data.expectedRevision : data.revision, data.projectId)
    && (!writing || (operation === SAVE_COMPONENT_PAGE ? validateComponentPage(data.payload) : validateWebPage(data.payload)).valid);
}

export function isWebPageRevision(ref: unknown, projectId: string): ref is ProjectRevisionReferenceDTO {
  if (!record(ref, ['kind', 'id', 'projectId', 'integrity']) || ref.kind !== 'project'
    || ref.projectId !== projectId || typeof ref.id !== 'string' || !hasEntityIdShape(ref.id, 'project-revision')) return false;
  const digest = ref.integrity;
  if (!record(digest, ['algorithm', 'encoding', 'byteDomain', 'value'])
    || digest.algorithm !== 'sha256' || digest.encoding !== 'hex-lower'
    || (digest.byteDomain !== WEB_PAGE_MANIFEST_PROFILE && digest.byteDomain !== COMPONENT_PAGE_MANIFEST_PROFILE && digest.byteDomain !== SITE_PROJECT_PROFILE && digest.byteDomain !== 'zarya.project-manifest.jcs/v1')
    || typeof digest.value !== 'string' || digest.value.length !== 64 || !/^[0-9a-f]{64}$/.test(digest.value)) return false;
  return true;
}
