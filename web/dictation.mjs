import { html, useEffect, useRef, useState } from '/vendor/preact-htm.mjs';
import { toast, useStore } from '/store.mjs';
import { Icon } from '/ui.mjs';
import { collect, dictationStatus, errorText, joinSpoken, recognitionClass } from '/dictation-logic.mjs';

// A microphone button for the message box. It uses the browser's own speech recognition, which in most browsers sends
// the speech to the browser maker's service. AgentSutra does not receive, record or store the audio or the words;
// the words only fill the box, and the person still presses Send. Shown only when it is turned on under Settings and
// the browser has speech recognition.
export function Dictation({ text, setText, disabled }) {
  const enabled = useStore(s => !!s.settings.dictation);
  const { show } = dictationStatus(enabled);
  const [listening, setListening] = useState(false);
  const run = useRef(null);
  const latest = useRef(text);
  latest.current = text;

  const stop = () => { try { run.current?.stop(); } catch { /* already stopped */ } };
  useEffect(() => () => { try { run.current?.abort(); } catch { /* already stopped */ } }, []);
  useEffect(() => { if (!show || disabled) stop(); }, [show, disabled]);
  if (!show) return null;

  const start = () => {
    const Recognition = recognitionClass(globalThis);
    const before = latest.current;
    const recognition = new Recognition();
    recognition.lang = navigator.language || 'en-US';
    recognition.continuous = true;
    recognition.interimResults = true;
    let kept = '';
    recognition.onresult = event => {
      const { final, interim } = collect(event.results);
      kept = final;
      setText(joinSpoken(before, final + interim));
    };
    recognition.onerror = event => { const message = errorText(event.error); if (message) toast(message, 'error'); };
    recognition.onend = () => { setListening(false); if (run.current === recognition) run.current = null; if (kept) setText(joinSpoken(before, kept)); };
    run.current = recognition;
    try { recognition.start(); setListening(true); } catch { run.current = null; toast('Dictation could not start. Try again.', 'error'); }
  };
  return html`<button class=${'icon-btn' + (listening ? ' is-listening' : '')} type="button" disabled=${disabled}
    aria-label=${listening ? 'Stop dictation' : 'Start dictation'} aria-pressed=${listening}
    title=${listening ? 'Stop dictation' : 'Dictate the message'} onClick=${listening ? stop : start}><${Icon} name="mic" /></button>`;
}
