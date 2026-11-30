import { hasEntityIdShape } from './compatibility';

export const SITE_MANIFEST_VERSION = 'zarya.web-site.test/v0.1' as const;
export const SITE_WRITE = 'save-site-manifest-v1';
export const SITE_READ = 'read-site-manifest-v1';
export const SITE_COMMAND_VERSION = 'zarya.p04.site-manifest.command.test/v1';
export const SITE_PROJECT_PROFILE = 'zarya.p04.project-manifest.site.test.jcs/v3';
export const SITE_PAGE_LIMIT = 32;
const reserved = new Set(['api', 'assets', 'c-test', 'icons', 'admin', 'auth', 'login', 'logout', 'preview', 'workspace', 'editor', '404', 'index', 'index-html']);

export type SitePageMetadata = { documentId: string; slug: string; title: string };
export type SiteMetadata = {
  version: typeof SITE_MANIFEST_VERSION;
  siteId: string;
  projectId: string;
  homeDocumentId: string;
  pages: readonly SitePageMetadata[];
};
export type SiteDocumentPin = { documentId: string; revisionId: string; sha256: string };
export type PersistedSite = Omit<SiteMetadata, 'pages'> & { pages: readonly (SitePageMetadata & SiteDocumentPin)[] };

export const siteId = (projectId: string) => 'site:' + projectId;
export const defaultSiteSlug = (id: string) => 'page-' + id.slice(id.indexOf('_') + 1);
export const normalizeSiteSlug = (slug: string) => slug.trim().normalize('NFC').toLowerCase();

export function siteSlug(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const slug = normalizeSiteSlug(value);
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && !reserved.has(slug) ? slug : null;
}

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function parseSiteMetadata(value: unknown, projectId: string): SiteMetadata | null {
  if (!exact(value, ['version', 'siteId', 'projectId', 'homeDocumentId', 'pages'])
    || !hasEntityIdShape(projectId, 'project') || value.projectId !== projectId || value.siteId !== siteId(projectId)
    || value.version !== SITE_MANIFEST_VERSION || typeof value.homeDocumentId !== 'string'
    || !Array.isArray(value.pages) || value.pages.length < 1 || value.pages.length > SITE_PAGE_LIMIT) return null;
  const ids = new Set<string>(), slugs = new Set<string>();
  const pages: SitePageMetadata[] = [];
  for (const page of value.pages) {
    if (!exact(page, ['documentId', 'slug', 'title']) || typeof page.documentId !== 'string'
      || !hasEntityIdShape(page.documentId, 'document') || ids.has(page.documentId)
      || typeof page.title !== 'string' || !page.title.trim() || page.title.length > 100
      || /[\u0000-\u001f\u007f]/u.test(page.title)) return null;
    const slug = siteSlug(page.slug);
    if (!slug || slugs.has(slug)) return null;
    pages.push({ documentId: page.documentId, slug, title: page.title });
    slugs.add(slug);
    ids.add(page.documentId);
  }
  return ids.has(value.homeDocumentId)
    ? { version: SITE_MANIFEST_VERSION, siteId: siteId(projectId), projectId, homeDocumentId: value.homeDocumentId, pages } : null;
}

export function siteMetadata(site: PersistedSite): SiteMetadata {
  const { pages, ...header } = site;
  return { ...header, pages: pages.map(({ documentId, slug, title }) => ({ documentId, slug, title })) };
}

export function parsePersistedSite(value: unknown, projectId: string): PersistedSite | null {
  if (!exact(value, ['version', 'siteId', 'projectId', 'homeDocumentId', 'pages']) || !Array.isArray(value.pages)
    || value.pages.length > SITE_PAGE_LIMIT) return null;
  const pages: Array<SitePageMetadata & SiteDocumentPin> = [];
  for (const page of value.pages) {
    if (!exact(page, ['documentId', 'slug', 'title', 'revisionId', 'sha256'])
      || typeof page.documentId !== 'string' || typeof page.slug !== 'string' || typeof page.title !== 'string'
      || typeof page.revisionId !== 'string' || !hasEntityIdShape(page.revisionId, 'document-revision')
      || typeof page.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(page.sha256)) return null;
    pages.push({ documentId: page.documentId, slug: page.slug, title: page.title, revisionId: page.revisionId, sha256: page.sha256 });
  }
  const metadata = parseSiteMetadata({ ...value, pages: pages.map(({ documentId, slug, title }) => ({ documentId, slug, title })) }, projectId);
  return metadata && metadata.pages.every((p, i) => p.slug === pages[i].slug) ? { ...metadata, pages } : null;
}

export function pinSite(metadata: SiteMetadata, heads: readonly SiteDocumentPin[]): PersistedSite | null {
  const byId = new Map(heads.map(head => [head.documentId, head]));
  if (byId.size !== metadata.pages.length) return null;
  const pages: Array<SitePageMetadata & SiteDocumentPin> = [];
  for (const page of metadata.pages) {
    const head = byId.get(page.documentId);
    if (!head) return null;
    pages.push({ ...page, revisionId: head.revisionId, sha256: head.sha256 });
  }
  return { ...metadata, pages };
}
