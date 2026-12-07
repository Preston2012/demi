/**
 * Canonical request targets.
 *
 * Path-based decisions (public paths, admin, scope) are made on one spelling
 * of a path. A target is canonical when it has exactly that spelling:
 *
 *   - origin-form: it starts with a single '/', so an absolute-form target
 *     ('http://host/path') or an authority or asterisk form is not canonical;
 *   - no percent-encoding in the path, except the two escapes a tenant id
 *     (letters, digits, . _ : @ -) may legitimately need, %40 and %3A;
 *   - no backslash, no empty segment ('//') and no dot segment ('.' or '..').
 *
 * The query string is not part of the path and is not inspected here.
 */
export function isCanonicalTarget(rawTarget: string): boolean {
  if (typeof rawTarget !== 'string' || !rawTarget.startsWith('/') || rawTarget.startsWith('//')) {
    return false;
  }
  const queryAt = rawTarget.search(/[?#]/);
  const path = queryAt === -1 ? rawTarget : rawTarget.slice(0, queryAt);

  if (path.includes('\\')) return false;
  if (/%(?!40|3a)/i.test(path)) return false;

  const segments = path.slice(1).split('/');
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (segment === '.' || segment === '..') return false;
    // An empty segment is allowed only as the final one (a trailing slash).
    if (segment === '' && i < segments.length - 1) return false;
  }
  return true;
}
