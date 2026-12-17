// What the app's own pages may frame and reach. The Preview panel shows an action's server in a frame at http://preview.localhost:<port>
// (see web/preview-host.mjs), and checks that it answers. Allowed only when the app is opened at 127.0.0.1 or [::1]; anything else gets 'none'.
// Used for the frame-src and connect-src of the pages the app serves.
const name = hostHeader => String(hostHeader || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
export function frameSource(hostHeader) {
  return ['127.0.0.1', '::1'].includes(name(hostHeader)) ? 'http://preview.localhost:*' : "'none'";
}

// A run serves its pages and accepts its cookie under exactly one loopback name: the one it prints. `listen` is the host the run
// was started with. Returns the name a request should have been made to when it used another loopback name, else null.
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
export function wrongName(listen, hostHeader) {
  if (!LOOPBACK.has(listen)) return null;       // the person chose to expose it: any name is as good as another
  const used = name(hostHeader);
  if (!LOOPBACK.has(used) || used === listen) return null;
  return listen === '::1' ? '[::1]' : listen;
}
