import { hasEntityIdShape } from './compatibility';

export const SITE_SHELL_VERSION = 'zarya.web-site.shell.test/v0.1' as const;
export const SHELL_WRITE = 'save-site-shell-v1';
export const SHELL_COMMAND_VERSION = 'zarya.p04.site-shell.command.test/v1';

export type SiteShell = {
  version: typeof SITE_SHELL_VERSION;
  header: { siteName: string; links: readonly string[] };
  footer: { text: string; tone: 'neutral' | 'accent'; links: readonly string[] };
};

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function plain(value: unknown, size: number): value is string {
  return typeof value === 'string' && value.length <= size && !/[\u0000-\u001f\u007f<>]/u.test(value);
}

function links(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 32) return null;
  const ids = new Set<string>();
  for (const id of value) {
    if (typeof id !== 'string' || !hasEntityIdShape(id, 'document') || ids.has(id)) return null;
    ids.add(id);
  }
  return [...ids];
}

export function parseSiteShell(value: unknown): SiteShell | null {
  if (!exact(value, ['version', 'header', 'footer']) || value.version !== SITE_SHELL_VERSION
    || !exact(value.header, ['siteName', 'links']) || !exact(value.footer, ['text', 'tone', 'links'])
    || !plain(value.header.siteName, 80) || !value.header.siteName.trim() || !plain(value.footer.text, 240)
    || (value.footer.tone !== 'neutral' && value.footer.tone !== 'accent')) return null;
  const headerLinks = links(value.header.links), footerLinks = links(value.footer.links);
  return headerLinks && footerLinks ? { version: SITE_SHELL_VERSION,
    header: { siteName: value.header.siteName, links: headerLinks },
    footer: { text: value.footer.text, tone: value.footer.tone, links: footerLinks },
  } : null;
}

export function siteShellTargets(shell: SiteShell, pages: readonly { documentId: string }[]): boolean {
  const ids = new Set(pages.map(page => page.documentId));
  return [...shell.header.links, ...shell.footer.links].every(id => ids.has(id));
}
