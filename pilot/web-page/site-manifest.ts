import { hasEntityIdShape } from '../../src/projects/compatibility';
import { WEB_PAGE_DOCUMENT_LIMIT, type WebPageDocumentSummary } from '../../src/projects/web-page-repository.dto';

import { defaultSiteSlug, normalizeSiteSlug, SITE_MANIFEST_VERSION, siteId, siteSlug, type SiteMetadata } from '../../src/projects/site-manifest.dto';

export { SITE_MANIFEST_VERSION, siteId };

export type SitePage = {
  documentId: string;
  revisionId: string;
  projectRevisionId: string;
  sha256: string;
  slug: string;
  title: string;
};
export type SiteManifest = {
  version: typeof SITE_MANIFEST_VERSION;
  siteId: string;
  projectId: string;
  homeDocumentId: string;
  pages: readonly SitePage[];
};

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}


export function defaultSitePage(doc: WebPageDocumentSummary): SitePage {
  return {
    documentId: doc.documentId, revisionId: doc.revisionId, projectRevisionId: doc.revision.id, sha256: doc.sha256,
    slug: defaultSiteSlug(doc.documentId), title: doc.title,
  };
}

export function validateSiteManifest(value: unknown, projectId: string, documents: readonly WebPageDocumentSummary[]): string | null {
  if (!hasEntityIdShape(projectId, 'project')
    || !exact(value, ['version', 'siteId', 'projectId', 'homeDocumentId', 'pages'])
    || value.version !== SITE_MANIFEST_VERSION || value.siteId !== siteId(projectId) || value.projectId !== projectId
    || !Array.isArray(value.pages) || value.pages.length !== documents.length
    || value.pages.length === 0 || value.pages.length > WEB_PAGE_DOCUMENT_LIMIT) return 'Неполная структура сайта.';
  const byId = new Map(documents.map(doc => [doc.documentId, doc]));
  const used = new Set<string>(), slugs = new Set<string>();
  for (const page of value.pages) {
    if (!exact(page, ['documentId', 'revisionId', 'projectRevisionId', 'sha256', 'slug', 'title'])
      || typeof page.documentId !== 'string' || !hasEntityIdShape(page.documentId, 'document') || used.has(page.documentId)) return 'Повтор страницы или неверная запись.';
    const doc = byId.get(page.documentId);
    if (!doc || doc.revision.projectId !== projectId || page.projectRevisionId !== doc.revision.id
      || !hasEntityIdShape(doc.revision.id, 'project-revision') || !hasEntityIdShape(doc.revisionId, 'document-revision')
      || !/^[a-f0-9]{64}$/.test(doc.sha256) || page.revisionId !== doc.revisionId || page.sha256 !== doc.sha256) return 'Страница отсутствует в подтверждённых документах проекта.';
    if (typeof page.title !== 'string' || !page.title.trim() || page.title.length > 100
      || /[\u0000-\u001f\u007f]/u.test(page.title)) return 'Название должно содержать от 1 до 100 символов.';
    const slug = siteSlug(page.slug);
    if (!slug) return 'Slug недопустим или зарезервирован.';
    if (slugs.has(slug)) return 'Slug должен быть уникальным.';
    used.add(page.documentId);
    slugs.add(slug);
  }
  return typeof value.homeDocumentId === 'string' && used.has(value.homeDocumentId)
    ? null : 'Выберите главную страницу из списка.';
}

export function routePage(manifest: SiteManifest, path: string): SitePage | undefined {
  return path === '/' ? manifest.pages.find(page => page.documentId === manifest.homeDocumentId)
    : manifest.pages.find(page => '/' + page.slug === path);
}

export function siteDraftMetadata(manifest: SiteManifest): SiteMetadata {
  const { pages, ...site } = manifest;
  return { ...site, pages: pages.map(({ documentId, slug, title }) => ({ documentId, slug: normalizeSiteSlug(slug), title })) };
}
