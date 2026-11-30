import { createHash } from 'node:crypto';
import { canonicalizeJcsData } from '../../src/projects/canonicalize-project';
import { parseSiteShell, siteShellTargets, type SiteShell } from '../../src/projects/site-shell.dto';
import { defaultSiteSlug, parsePersistedSite, parseSiteMetadata, pinSite, siteMetadata,
  SITE_PROJECT_PROFILE, type PersistedSite, type SiteDocumentPin } from '../../src/projects/site-manifest.dto';

export function siteFromRevision(canonical: string, projectId: string, heads: readonly SiteDocumentPin[]): { site: PersistedSite; shell?: SiteShell; shellWrite?: true } | undefined {
  const stored: unknown = JSON.parse(canonical);
  if (!stored || typeof stored !== 'object' || !('profile' in stored) || stored.profile !== SITE_PROJECT_PROFILE) return;
  const snapshot = 'site' in stored && parsePersistedSite(stored.site, projectId);
  const derived = snapshot && pinSite(siteMetadata(snapshot), heads);
  if (!derived) throw Error('B_SITE_BINDING');
  if (!('shell' in stored)) return { site: derived };
  const shell = parseSiteShell(stored.shell);
  if (!shell || !siteShellTargets(shell, heads)) throw Error('B_SHELL_BINDING');
  return { site: derived, shell, ...('shellWrite' in stored && stored.shellWrite === true ? { shellWrite: true } : {}) };
}

export function bindSiteRevision(projectCanonical: string, site: PersistedSite, shell?: SiteShell, shellWrite?: true) {
  const encoded = canonicalizeJcsData({ profile: SITE_PROJECT_PROFILE, project: JSON.parse(projectCanonical), site, ...(shell ? { shell } : {}), ...(shellWrite ? { shellWrite } : {}) });
  if (encoded.kind !== 'canonicalized') return encoded;
  const value = createHash('sha256').update(SITE_PROJECT_PROFILE, 'ascii').update(Buffer.from([0]))
    .update(encoded.canonicalText, 'utf8').digest('hex');
  return { kind: 'manifest-integrity' as const, canonicalText: encoded.canonicalText,
    integrity: { algorithm: 'sha256' as const, encoding: 'hex-lower' as const, byteDomain: SITE_PROJECT_PROFILE, value } };
}

export function carrySite(site: PersistedSite, heads: readonly SiteDocumentPin[], newTitle?: string): PersistedSite | null {
  const meta = siteMetadata(site);
  const ids = new Set(meta.pages.map(page => page.documentId));
  const slugs = new Set(meta.pages.map(page => page.slug));
  const pages = [...meta.pages];
  for (const head of heads) {
    if (ids.has(head.documentId)) continue;
    const base = defaultSiteSlug(head.documentId);
    let slug = base;
    for (let suffix = 2; slugs.has(slug); suffix++) slug = base + '-' + suffix;
    slugs.add(slug);
    pages.push({ documentId: head.documentId, slug, title: newTitle ?? 'Страница ' + (pages.length + 1) });
  }
  const updated = parseSiteMetadata({ ...meta, pages }, site.projectId);
  return updated && pinSite(updated, heads);
}
