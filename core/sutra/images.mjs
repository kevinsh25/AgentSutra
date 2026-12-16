// Pictures attached to a prompt can be refused by the model service (no vision, an animated GIF, a size limit).
// These keep that from ending the conversation: the picture is swapped for a note, in the saved history after a
// refusal, and in the outgoing request when there are more than the services accept.
import { isPrompt } from './compact.mjs';

export const MAX_IMAGES = 20;   // in one request; the newest are kept
export const NOTE = '[an image was attached here; the model service refused the request, so it was removed]';
const OMITTED = '[an image was attached here; it is left out of this request because a request holds at most ' + MAX_IMAGES + ' images]';

const isImage = block => block?.type === 'image' || block?.type === 'image_url';
const note = text => ({ type: 'text', text });

// A refusal of the request itself (not a full context, not a busy or broken service).
export const isRefusal = error => /returned (400|413|415|422)\b/.test(String(error?.message || ''));

// Replaces the pictures of the newest message with a note when that message is the last one, that is, when the model
// has answered nothing since it was sent. Returns how many were replaced.
export function dropImages(api, messages) {
  const last = messages.at(-1);
  if (!last || !isPrompt(api, last) || !Array.isArray(last.content) || !last.content.some(isImage)) return 0;
  let count = 0;
  last.content = last.content.map(block => isImage(block) ? (count++, note(NOTE)) : block);
  return count;
}

// The messages as they are sent: all but the newest MAX_IMAGES pictures are replaced by a note. The saved history is
// not changed; the same array comes back when nothing needs replacing.
export function limitImages(messages, max = MAX_IMAGES) {
  let excess = messages.reduce((sum, message) => sum + (Array.isArray(message.content) ? message.content.filter(isImage).length : 0), 0) - max;
  if (excess <= 0) return messages;
  return messages.map(message => Array.isArray(message.content) && excess > 0 && message.content.some(isImage)
    ? { ...message, content: message.content.map(block => isImage(block) && excess > 0 ? (excess--, note(OMITTED)) : block) }
    : message);
}
