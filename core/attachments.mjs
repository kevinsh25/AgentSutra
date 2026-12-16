import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, newId } from './util.mjs';

// Files attached to a prompt for the built-in agent. They live in the session's
// own folder, named by a random id and never by what the sender called them.
// An image is sent to the model as base64, and the services accept at most 5 MB of that, so a picture can be
// three quarters of it: 3.75 MB.
export const LIMITS = { files: 5, image: 5 * 1024 * 1024 * 3 / 4, text: 256 * 1024, total: 15 * 1024 * 1024, perSession: 200, uploads: 3 };
const ID = /^a_[0-9a-f]{12}$/;
const UNSUPPORTED = 'That file type is not supported. Attach a PNG, JPEG, GIF or WebP image, or a plain text file.';

const mb = bytes => bytes / 1024 / 1024 + ' MB';
const startsWith = (bytes, signature, at = 0) => signature.every((byte, index) => bytes[at + index] === byte);

// What a file is, judged by its first bytes. The name and the type the browser stated are never used.
export function sniff(bytes) {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: 'image', type: 'image/png' };
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return { kind: 'image', type: 'image/jpeg' };
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return { kind: 'image', type: 'image/gif' };
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return { kind: 'image', type: 'image/webp' };
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46])) return null;   // a PDF
  // Text: valid UTF-8 with no control characters other than whitespace. SVG is text here and is never shown as a picture.
  for (const byte of bytes.subarray(0, 8192)) if (byte < 9 || (byte > 13 && byte < 32) || byte === 127) return null;
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  return { kind: 'text', type: 'text/plain; charset=utf-8' };
}

// A name for display only: no folders, no control characters, no characters that could close a tag.
export function cleanName(value) {
  const last = String(value ?? '').split(/[\\/]/).pop();
  // eslint-disable-next-line no-control-regex
  const name = last.replace(/[\u0000-\u001f\u007f<>"`]/g, '').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 100);
  return name || 'attachment';
}

const folder = dir => join(dir, 'attachments');

export function saveAttachment(dir, { name, data }) {
  if (typeof data !== 'string' || !data) throw new HttpError(400, 'Send the file as base64 text in "data".');
  if (data.length > Math.ceil(LIMITS.image * 4 / 3) + 8) throw new HttpError(413, 'That file is too large. Images can be up to ' + mb(LIMITS.image) + ' (the services accept 5 MB once encoded) and text files up to ' + LIMITS.text / 1024 + ' KB.');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new HttpError(400, 'The file data is not valid base64.');
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length) throw new HttpError(400, 'That file is empty.');
  const found = sniff(bytes);
  if (!found) throw new HttpError(415, UNSUPPORTED);
  const limit = found.kind === 'image' ? LIMITS.image : LIMITS.text;
  if (bytes.length > limit) throw new HttpError(413, 'That ' + found.kind + ' file is larger than ' + (limit >= 1024 * 1024 ? mb(limit) : limit / 1024 + ' KB') + '. Attach a smaller one.');
  const target = folder(dir);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  if (readdirSync(target).length >= LIMITS.perSession * 2) throw new HttpError(409, 'This session already has ' + LIMITS.perSession + ' attachments. Start a new session to attach more.');
  const meta = { id: newId('a_'), name: cleanName(name), type: found.type, kind: found.kind, size: bytes.length };
  const path = join(target, meta.id);
  writeFileSync(path, bytes, { mode: 0o600 });
  writeFileSync(path + '.json', JSON.stringify(meta), { mode: 0o600 });
  try { chmodSync(path, 0o600); chmodSync(path + '.json', 0o600); } catch { /* not supported on this platform */ }
  return meta;
}

// Uploads are read into memory, so only a few are read at once.
let reading = 0;
export async function readingUpload(read) {
  if (reading >= LIMITS.uploads) throw new HttpError(429, 'Too many uploads at once. Try again in a moment.');
  reading++;
  try { return await read(); } finally { reading--; }
}

export function loadAttachment(dir, id) {
  if (typeof id !== 'string' || !ID.test(id) || !existsSync(join(folder(dir), id))) return null;
  try {
    const meta = JSON.parse(readFileSync(join(folder(dir), id + '.json'), 'utf8'));
    return { meta, bytes: readFileSync(join(folder(dir), id)) };
  } catch { return null; }
}

// Removes an attachment that no message has used. `sent` says whether one has.
export function removeAttachment(dir, id, sent) {
  if (typeof id !== 'string' || !ID.test(id) || !existsSync(join(folder(dir), id))) throw new HttpError(404, 'That attachment no longer exists.');
  if (sent) throw new HttpError(409, 'That file was sent in a message, so it stays with the conversation.');
  rmSync(join(folder(dir), id), { force: true });
  rmSync(join(folder(dir), id + '.json'), { force: true });
}

// The metadata of the attachments a message names, or a refusal that says what to change.
export function resolveAttachments(dir, ids) {
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new HttpError(400, 'Send attachments as a list of ids.');
  if (new Set(ids).size !== ids.length) throw new HttpError(400, 'The same file is attached twice.');
  if (ids.length > LIMITS.files) throw new HttpError(400, 'You can attach up to ' + LIMITS.files + ' files to a message.');
  const metas = ids.map(id => {
    const found = loadAttachment(dir, id);
    if (!found) throw new HttpError(404, 'One of the attached files is no longer available. Attach it again.');
    return found.meta;
  });
  if (metas.reduce((sum, meta) => sum + meta.size, 0) > LIMITS.total) throw new HttpError(413, 'The attached files add up to more than ' + LIMITS.total / 1024 / 1024 + ' MB. Attach fewer or smaller files.');
  return metas;
}

// What a model backend needs: images as base64, text files as text.
export function attachmentParts(dir, metas) {
  return metas.map(meta => {
    const found = loadAttachment(dir, meta.id);
    if (!found) throw new Error('The attached file ' + meta.name + ' is no longer on disk. Attach it again.');
    return found.meta.kind === 'image'
      ? { kind: 'image', name: found.meta.name, mediaType: found.meta.type, data: found.bytes.toString('base64') }
      : { kind: 'text', name: found.meta.name, text: found.bytes.toString('utf8').replace(/^﻿/, '') };
  });
}

// A text file inlined with clear boundaries, so the model can tell the file from the request.
export const END = '-----END ATTACHED FILE-----';
export const fileText = part => 'Attached file "' + part.name + '":\n-----BEGIN ATTACHED FILE-----\n' + part.text.split(END).join('-----END ATTACHED FILE (escaped)-----') + '\n' + END;
