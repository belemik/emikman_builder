import assert from 'node:assert/strict';
import test from 'node:test';
import type { WebPageDocumentSummary } from '../src/projects/web-page-repository.dto';
import { defaultSitePage, routePage, SITE_MANIFEST_VERSION, siteId, validateSiteManifest, type SiteManifest } from '../pilot/web-page/site-manifest';

const id = (kind: string, n: number) => kind + '_00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const projectId = id('prj', 1);
const sha256 = 'a'.repeat(64);
const documents: WebPageDocumentSummary[] = [1, 2].map(n => ({
  title: 'Страница ' + n, documentId: id('doc', n), revisionId: id('drv', n), sha256,
  revision: { kind: 'project', id: id('prv', 2), projectId, integrity: {
    algorithm: 'sha256', encoding: 'hex-lower', value: sha256, byteDomain: 'zarya.p04.project-manifest.web-page.test.jcs/v2',
  } },
}));
const pages = documents.map(defaultSitePage);
const manifest: SiteManifest = {
  version: SITE_MANIFEST_VERSION, projectId, siteId: siteId(projectId), pages, homeDocumentId: pages[1].documentId,
};

test('site manifest binds ordered pages to confirmed documents and resolves only supported paths', () => {
  assert.equal(validateSiteManifest(manifest, projectId, documents), null);
  assert.equal(routePage(manifest, '/'), pages[1]);
  assert.equal(routePage(manifest, '/' + pages[0].slug), pages[0]);
  for (const route of ['/missing', '/api', '/%2e', '/' + pages[0].slug + '/']) assert.equal(routePage(manifest, route), undefined);
});

test('site manifest rejects unknown fields, duplicate or reserved paths and non-confirmed bindings', () => {
  for (const patch of [
    { slug: pages[0].slug }, { slug: 'api' }, { slug: '..' }, { slug: '%2e' }, { slug: 'a/b' },
    { revisionId: pages[0].revisionId }, { projectRevisionId: id('prv', 3) },
    { documentId: id('doc', 9) }, { sha256: 'b'.repeat(64) }, { title: ' ' }, { target: 'http://external.invalid' },
  ]) {
    assert.ok(validateSiteManifest({ ...manifest, pages: [pages[0], { ...pages[1], ...patch }] }, projectId, documents));
  }
  assert.ok(validateSiteManifest({ ...manifest, pages: pages.slice(1) }, projectId, documents));
  assert.ok(validateSiteManifest({ ...manifest, homeDocumentId: id('doc', 8) }, projectId, documents));
  assert.ok(validateSiteManifest({ ...manifest, authority: 'write' }, projectId, documents));
  assert.ok(validateSiteManifest(manifest, id('prj', 2), documents));
});
