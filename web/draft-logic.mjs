// The closing line a pull request description can carry for the issue the session came from. Kept apart from the view so a test can read it.
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const closingLine = ref => 'Closes ' + ref;
export const hasClosing = (body, ref) => new RegExp('(^|\\n)' + escape(closingLine(ref)) + '\\s*$').test(String(body || ''));
export function withClosing(body, ref, on) {
  const text = String(body || '');
  if (!on) return text.replace(new RegExp('\\n*' + escape(closingLine(ref)) + '\\s*$'), '');
  if (hasClosing(text, ref)) return text;
  return (text.trim() ? text.trimEnd() + '\n\n' : '') + closingLine(ref);
}
// The same repository on GitHub, whatever the case of the names.
export const sameRepo = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
