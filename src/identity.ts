// Canvas teacher -> Google Workspace account.
//
// Rule: login_id + "@" + domain. A login_id that is already an address is accepted
// only if it is in the institution domain. Anything else is rejected rather than
// "cleaned up": a mangled address could grant answer keys to the wrong person.

const LOCAL_PART = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

export type MapResult = { ok: true; email: string } | { ok: false; reason: string };

export function teacherEmail(loginId: string | undefined, domain: string): MapResult {
  if (!loginId) return { ok: false, reason: 'no login_id (does the API account have "Users - view login IDs"?)' };
  const id = loginId.trim().toLowerCase();
  const d = domain.toLowerCase();
  let local = id;
  if (id.includes('@')) {
    const [l, dom, ...rest] = id.split('@');
    if (rest.length || dom !== d) return { ok: false, reason: `login_id is an address outside ${d}` };
    local = l!;
  }
  if (!LOCAL_PART.test(local) || local.includes('..')) return { ok: false, reason: 'login_id has characters outside [a-z0-9._-]' };
  return { ok: true, email: `${local}@${d}` };
}
