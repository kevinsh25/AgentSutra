// The parts of dictation that need no browser, kept apart so tests can run them in Node.

// The browser's speech recognition, if it has one. Chrome, Edge and Safari name it with a prefix.
export const recognitionClass = scope => scope?.SpeechRecognition || scope?.webkitSpeechRecognition || null;

// What Settings and the message box do for this browser and this setting.
//   supported: the browser has speech recognition
//   show:      the microphone button is shown (the setting is on and the browser has it)
// The desktop app (Electron) defines the object but has no speech service behind it, so it counts as having none.
export const inDesktopApp = scope => /\bElectron\//.test(scope?.navigator?.userAgent || '');
export function dictationStatus(enabled, scope = globalThis) {
  const supported = !!recognitionClass(scope) && !inDesktopApp(scope);
  return { supported, show: !!enabled && supported };
}

export const UNSUPPORTED = 'This browser has no speech recognition, so dictation is not available here. The AgentSutra desktop app does not have it either.';

// The box holds what was typed before dictation started, then what has been recognised so far. A space is put
// between them only when neither side already has whitespace there.
export function joinSpoken(before, spoken) {
  const said = String(spoken || '').trim();
  if (!said) return before;
  if (!before || /\s$/.test(before)) return before + said;
  return before + ' ' + said;
}

// Text recognised in one `result` event: final pieces are kept, and the last unfinished piece is shown as it forms.
export function collect(results) {
  let final = '', interim = '';
  for (const piece of Array.from(results || [])) {
    const text = piece?.[0]?.transcript || '';
    if (piece.isFinal) final += text; else interim += text;
  }
  return { final, interim };
}

export const ERRORS = {
  'not-allowed': 'The browser did not allow the microphone. Allow it for this site in the browser settings, then try again.',
  'service-not-allowed': 'The browser did not allow speech recognition. Allow it for this site in the browser settings, then try again.',
  'audio-capture': 'No microphone was found.',
  network: 'The browser could not reach its speech service. Check the connection, or type the message.',
  'language-not-supported': 'The browser does not support dictation in this language.'
};
export const errorText = code => code === 'no-speech' || code === 'aborted' ? '' : ERRORS[code] || 'Dictation stopped (' + code + ').';
