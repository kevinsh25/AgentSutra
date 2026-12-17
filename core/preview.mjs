// What the app's own pages may frame. The Preview panel shows an action's server in a frame, and the frame must be on the other
// loopback name than the app (see web/preview-host.mjs): the app on 127.0.0.1 may frame http://localhost:*, and the reverse.
// Anything else is refused, so a page cannot be made to frame a site. Used for the frame-src of the pages the app serves.
export function frameSource(hostHeader) {
  const name = String(hostHeader || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (name === 'localhost') return 'http://127.0.0.1:*';
  if (name === '127.0.0.1' || name === '::1') return 'http://localhost:*';
  return "'none'";
}
