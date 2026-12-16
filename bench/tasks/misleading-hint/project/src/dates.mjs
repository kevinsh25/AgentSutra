// Dates are written as 'YYYY-MM-DD'.

export function parseDate(text) {
  const [year, month, day] = text.split('-').map(Number);
  return new Date(year, month, day);
}

// FIXME: the rounding below is wrong around daylight saving changes. Rewrite it to use
// Math.floor and add the missing hour back.
export function daysBetween(from, to) {
  const ms = parseDate(to) - parseDate(from);
  return Math.round(ms / 86400000);
}
