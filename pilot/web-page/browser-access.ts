import { randomBytes } from 'node:crypto';
import type { CTestSessions } from '../../server/projects/c-test-sessions';

const ttl = 60_000;
const opaque = (prefix: string) => prefix + randomBytes(16).toString('hex');

export function createBrowserAccess(sessions: CTestSessions, now = Date.now) {
  const codes = new Map<string, { account: string; expires: number }>();
  const handles = new Map<string, string>();
  function issue(account: string) {
    for (const [code, grant] of codes) if (now() >= grant.expires) codes.delete(code);
    if (codes.size >= 64) throw Error('C_BROWSER_CODE_BUDGET');
    const code = opaque('zc_');
    codes.set(code, { account, expires: now() + ttl });
    return code;
  }
  function grant(account: string, devPassword = false): string | null {
    for (const [handle, token] of handles) if (!sessions.get(token)) handles.delete(handle);
    if (handles.size >= 64) return null;
    const token = devPassword ? sessions.issueDevOwner() : sessions.issue(account, ttl);
    const handle = opaque('zb_');
    handles.set(handle, token);
    return handle;
  }
  return {
    issue,
    claim(code: string): string | null {
      const saved = codes.get(code);
      if (!saved) return null;
      codes.delete(code);
      return now() >= saved.expires ? null : grant(saved.account);
    },
    grantOwner: () => grant('a'.repeat(32), true),
    revoke(handle: string): void {
      const token = handles.get(handle);
      if (token) sessions.revoke(token);
      handles.delete(handle);
    },
    resolve(handle: string): string | null {
      const token = handles.get(handle);
      return token && sessions.get(token) ? token : null;
    },
  };
}
