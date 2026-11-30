import { preflightJsonKeysUnicode } from '../readonly/json-preflight-keys';
import { type WebPageV01 } from './contract';
import { validateWebPage, WEB_PAGE_MAX_BYTES, type WebPageIssue } from './validate';

export const COMPONENT_PAGE_VERSION = '0.2';
export const SECTION_LIMIT = 12;
export const SECTION_HEADING_LIMIT = 100;
export const SECTION_BODY_LIMIT = 500;
export const SECTION_KIND = 'text';
export type TextSection = Readonly<{ id: string; kind: typeof SECTION_KIND; heading: string; body: string }>;
export type WebPageV02 = Omit<WebPageV01, 'version'> & Readonly<{
  version: typeof COMPONENT_PAGE_VERSION;
  sections: readonly TextSection[];
}>;
export type EditableWebPage = WebPageV01 | WebPageV02;

function invalid(code: WebPageIssue['code'], path: string, message: string) {
  return { valid: false as const, issue: { code, path, message } };
}

function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function plainText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !!value.trim()
    && !/[<>\u0000-\u001f\u007f-\u009f]/u.test(value);
}

export function validateComponentPage(input: unknown) {
  if (typeof input !== 'string') return invalid('INPUT', '', 'Expected JSON text.');
  if (input.length > WEB_PAGE_MAX_BYTES || new TextEncoder().encode(input).length > WEB_PAGE_MAX_BYTES) {
    return invalid('SIZE', '', 'Page exceeds 16,384 UTF-8 bytes.');
  }
  if (preflightJsonKeysUnicode(input).kind === 'rejected') return invalid('JSON', '', 'Invalid or ambiguous JSON.');
  let decoded: unknown;
  try { decoded = JSON.parse(input); } catch { return invalid('JSON', '', 'Invalid JSON.'); }
  if (!fields(decoded, ['version', 'hero', 'program', 'sections'])) {
    return invalid('SHAPE', '', 'Expected version, hero, program and sections only.');
  }
  if (decoded.version !== COMPONENT_PAGE_VERSION) return invalid('VERSION', '/version', 'Expected WebPage version 0.2.');
  const base = validateWebPage(JSON.stringify({ version: '0.1', hero: decoded.hero, program: decoded.program }));
  if (!base.valid) return base;
  if (!Array.isArray(decoded.sections) || decoded.sections.length > SECTION_LIMIT) {
    return invalid('SHAPE', '/sections', 'Expected 0–12 sections.');
  }
  const sections: TextSection[] = [];
  const ids = new Set([base.value.program.id]);
  for (const [index, section] of decoded.sections.entries()) {
    const path = '/sections/' + index;
    if (!fields(section, ['id', 'kind', 'heading', 'body']) || section.kind !== SECTION_KIND) {
      return invalid('SHAPE', path, 'Expected a supported text section with closed properties.');
    }
    const { id, heading, body } = section;
    if (typeof id !== 'string' || id.length !== 37 || !/^text-[0-9a-f]{32}$/u.test(id) || ids.has(id)) {
      return invalid('ID', path + '/id', 'Expected a unique text section ID.');
    }
    if (!plainText(heading, SECTION_HEADING_LIMIT)) return invalid('TEXT', path + '/heading', 'Enter a plain-text heading of 1–100 characters.');
    if (!plainText(body, SECTION_BODY_LIMIT)) return invalid('TEXT', path + '/body', 'Enter plain text of 1–500 characters.');
    ids.add(id);
    sections.push(Object.freeze({ id, kind: SECTION_KIND, heading, body }));
  }
  const value: WebPageV02 = Object.freeze({
    ...base.value, version: COMPONENT_PAGE_VERSION, sections: Object.freeze(sections),
  });
  return { valid: true as const, value };
}

export function validateEditablePage(input: unknown) {
  const legacy = validateWebPage(input);
  if (!legacy.valid && typeof input === 'string' && (legacy.issue.code === 'VERSION' || legacy.issue.code === 'UNKNOWN_FIELD')
      && JSON.parse(input)?.version === COMPONENT_PAGE_VERSION) return validateComponentPage(input);
  return legacy;
}

export function componentPage(page: EditableWebPage): WebPageV02 {
  return page.version === COMPONENT_PAGE_VERSION ? page : { ...page, version: COMPONENT_PAGE_VERSION, sections: [] };
}
