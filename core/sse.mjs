// Parse a fetch() body as Server-Sent Events and yield each event's data.
export async function* sseEvents(response) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.search(/\r?\n\r?\n/)) >= 0) {
      const raw = buffer.slice(0, end);
      buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, '');
      const data = raw.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
      if (data) yield data;
    }
  }
  const tail = buffer.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
  if (tail) yield tail;
}

// POST JSON and retry the failures that are worth retrying. Redirects are
// never followed, because the request carries a key and the new address is not
// the one it was saved for. `scrub` removes secrets from an error body before
// it is cut down, so a key cannot be left half-hidden at the cut.
export async function postStream(url, { headers, body, signal, retries = 2, scrub = text => text }) {
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal, redirect: 'manual' });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (attempt >= retries) throw new Error('Could not reach ' + new URL(url).host + ': ' + (error.cause?.message || error.message));
      await sleep(800 * 2 ** attempt, signal);
      continue;
    }
    if (response.ok) return response;
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      throw new Error(new URL(url).host + ' redirected the request, so it was not followed. Use the address the service documents as its base URL.');
    }
    const text = await response.text().catch(() => '');
    let message = text;
    try { const parsed = JSON.parse(text); message = parsed.error?.message || parsed.message || message; } catch { /* plain text */ }
    message = scrub(String(message)).slice(0, 600);
    const retryable = response.status === 429 || response.status === 408 || response.status >= 500;
    if (!retryable || attempt >= retries) {
      const hint = response.status === 401 ? ' Check the API key.' : response.status === 429 ? ' The provider is rate limiting this key.' : '';
      throw new Error('The model API returned ' + response.status + ': ' + message + hint);
    }
    const after = Number(response.headers.get('retry-after'));
    await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : 1000 * 2 ** attempt, signal);
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal.reason || new Error('Stopped.')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
