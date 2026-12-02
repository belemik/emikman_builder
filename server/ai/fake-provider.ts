import { HERO_HEADING, type HeadingProvider } from './gateway';

/** Deterministic fixture for the synthetic event page. */
export function fakeHeadingProvider(value: string | ((heading: string) => string)): HeadingProvider {
  return { async suggest(request) {
    const replacement = typeof value === 'string' ? value : value(request.heading);
    return JSON.stringify({ path: HERO_HEADING, value: replacement });
  } };
}
