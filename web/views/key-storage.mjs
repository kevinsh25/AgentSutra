import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, useStore } from '/store.mjs';
import { dictationStatus, UNSUPPORTED } from '/dictation-logic.mjs';

// Settings: where saved API keys are kept. The keys themselves never reach this page.
export function KeyStorage() {
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { api('GET', 'keys/storage').then(setInfo, caught => setError(caught.message)); }, []);
  if (!info) return html`<section class="block form"><h2>Saved keys</h2><p class="muted small">${error || 'Loading…'}</p></section>`;
  const choose = async where => {
    if (busy || where === info.where) return;
    setBusy(true);
    setError('');
    try {
      const done = await api('PUT', 'keys/storage', { where });
      setInfo(done);
      if (done.leftover?.length) setError('The keys were moved, but ' + done.leftover.length + ' could not be removed from the old place. Remove them there by hand.');
    } catch (caught) { setError(caught.message); }
    setBusy(false);
  };
  const keychain = info.keychain;
  return html`<section class="block form">
    <h2>Saved keys</h2>
    <div class="radio-group" role="radiogroup" aria-labelledby="key-storage-label" aria-busy=${busy}>
      <span class="muted small" id="key-storage-label">Keep saved keys in</span>
      <label class="check"><input type="radio" name="key-storage" checked=${info.where === 'file'} disabled=${busy} onChange=${() => choose('file')} />
        <span>A file in the data folder (readable only by you)</span></label>
      <label class="check"><input type="radio" name="key-storage" checked=${info.where === 'keychain'} disabled=${busy || (!keychain.available && info.where !== 'keychain')} aria-describedby="key-storage-note" onChange=${() => choose('keychain')} />
        <span>${keychain.label[0].toUpperCase() + keychain.label.slice(1)}</span></label>
    </div>
    <p class="muted small" id="key-storage-note">${keychain.available
      ? 'Switching copies every key to the new place, checks that each one reads back, and only then removes it from the old place.'
      : 'Not available here. ' + keychain.reason + ' Keys stay in the file in the data folder.'}</p>
    ${info.error && html`<p class="small bad" role="alert">Some keys could not be read from the keychain at start: ${info.error}</p>`}
    ${error && html`<p class="small bad" role="alert">${error}</p>`}
  </section>`;
}

// Settings: the microphone button in the message box.
export function DictationSetting({ settings, save }) {
  const status = dictationStatus(!!settings.dictation);
  return html`<section class="block form">
    <h2>Dictation</h2>
    <label class="check"><input type="checkbox" checked=${!!settings.dictation} disabled=${!status.supported} aria-describedby="dictation-note"
      onChange=${event => save({ dictation: event.target.checked })} />
      <span>Show a microphone button in the message box</span></label>
    <p class="muted small" id="dictation-note">${status.supported
      ? 'The button fills the message box with what you say; you still press Send. It uses your browser\'s speech recognition, and in most browsers the speech is sent to the browser maker\'s service to be recognised. AgentSutra itself sends nothing and does not record or keep it. The desktop app does not have this.'
      : UNSUPPORTED}</p>
  </section>`;
}
