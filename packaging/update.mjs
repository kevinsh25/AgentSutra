#!/usr/bin/env node
// Fills the Homebrew formula and the winget manifests in packaging/ with a version and the SHA-256 of the
// release files, and prints what to submit where. It reads files (or downloads them over https) and writes
// into --out. It never publishes anything and never touches the templates.
//
//   node packaging/update.mjs --version 2.0.0 --tarball agentsutra-2.0.0.tgz --installer AgentSutra-2.0.0-win-x64.exe [--sums SHA256SUMS] [--out DIR] [--date YYYY-MM-DD]
//
// --tarball and --installer are a path or an https address. Without --tarball the formula points at the npm
// registry address of the version and you must give the tarball so its hash can be computed. The winget
// installer address is always the GitHub release of that version.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseVersion } from '../desktop/updates.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const REPO = 'kevinsh25/AgentSutra';
export const MAX_DOWNLOAD = 1024 * 1024 * 1024;

export const tarballUrl = version => 'https://registry.npmjs.org/agentsutra/-/agentsutra-' + version + '.tgz';
export const installerName = version => 'AgentSutra-' + version + '-win-x64.exe';
export const installerUrl = version => 'https://github.com/' + REPO + '/releases/download/v' + version + '/' + installerName(version);

export function checkVersion(text) {
  const parsed = typeof text === 'string' && !text.startsWith('v') ? parseVersion(text) : null;
  if (!parsed) throw new Error('The version must look like 2.0.0 or 2.0.0-beta.1, without a leading v.');
  return text;
}

// Hash a file on disk or an https download, without holding it in memory.
export async function sha256Of(source, { fetchImpl = globalThis.fetch } = {}) {
  const hash = createHash('sha256');
  if (/^https?:\/\//i.test(source)) {
    if (!/^https:\/\//i.test(source)) throw new Error('Downloads must use https: ' + source);
    const response = await fetchImpl(source, { redirect: 'follow', headers: { 'User-Agent': 'AgentSutra-packaging' } });
    if (!response.ok) throw new Error('Could not download ' + source + ' (status ' + response.status + ').');
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_DOWNLOAD) throw new Error('The download is larger than 1 GB.');
      hash.update(chunk);
    }
    return hash.digest('hex');
  }
  if (!existsSync(source)) throw new Error('No such file: ' + source);
  for await (const chunk of createReadStream(source)) hash.update(chunk);
  return hash.digest('hex');
}

export function parseSums(text) {
  const sums = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64}) [ *]?(.+)$/.exec(line.trim());
    if (match) sums.set(match[2], match[1].toLowerCase());
  }
  return sums;
}

export function fill(template, values) {
  const out = template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (all, name) => {
    if (!(name in values)) throw new Error('No value for ' + all);
    return String(values[name]);
  });
  if (/\{\{[A-Z0-9_]+\}\}/.test(out)) throw new Error('A placeholder is still unfilled.');
  return out;
}

// Returns { files: { relative path: text }, notes: [lines to print] } and writes nothing.
export async function build({ version, tarball, installer, sums, date, fetchImpl, templates = here }) {
  checkVersion(version);
  if (!tarball && !installer) throw new Error('Give --tarball, --installer or both.');
  if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('--date must look like 2026-01-31.');
  const read = path => readFileSync(join(templates, path), 'utf8');
  const files = {}, notes = [];
  let table;
  if (sums) table = parseSums(readFileSync(sums, 'utf8'));
  if (tarball) {
    const hash = await sha256Of(tarball, { fetchImpl });
    const url = /^https:\/\//i.test(tarball) ? tarball : tarballUrl(version);
    files['homebrew/agentsutra.rb'] = fill(read('homebrew/agentsutra.rb'), { TARBALL_URL: url, TARBALL_SHA256: hash });
    notes.push('Homebrew: copy homebrew/agentsutra.rb to Formula/agentsutra.rb in your tap repository, commit and push. The npm package ' + version + ' must be published first, or the formula cannot download it.',
      '  tarball sha256 ' + hash + (url === tarballUrl(version) ? '  (hashed from a local file; it must be byte-identical to what npm serves, so run `npm view agentsutra@' + version + ' dist.tarball` and compare, or pass that address as --tarball)' : ''));
  }
  if (installer) {
    const hash = await sha256Of(installer, { fetchImpl });
    const name = installerName(version);
    if (!/^https:\/\//i.test(installer) && basename(installer) !== name) notes.push('Warning: the installer file is called ' + basename(installer) + ', the release file is called ' + name + '. The hash is of the file you gave.');
    if (table) {
      if (!table.has(name)) throw new Error(name + ' is not listed in the SHA256SUMS file.');
      if (table.get(name) !== hash) throw new Error('The installer does not match the hash in SHA256SUMS. Do not submit it.');
      notes.push('  installer hash agrees with SHA256SUMS');
    }
    const values = { VERSION: version, INSTALLER_URL: installerUrl(version), INSTALLER_SHA256: hash.toUpperCase(), RELEASE_DATE: date ?? new Date().toISOString().slice(0, 10) };
    const dir = 'winget/manifests/k/kevinsh25/AgentSutra/' + version + '/';
    for (const [file, name2] of [['kevinsh25.AgentSutra.yaml', 'kevinsh25.AgentSutra.yaml'], ['kevinsh25.AgentSutra.installer.yaml', 'kevinsh25.AgentSutra.installer.yaml'], ['kevinsh25.AgentSutra.locale.en-US.yaml', 'kevinsh25.AgentSutra.locale.en-US.yaml']])
      files[dir + name2] = fill(read('winget/' + file), values);
    notes.push('winget: check with `winget validate --manifest <folder>` on Windows, then submit the folder ' + dir + ' as manifests/k/kevinsh25/AgentSutra/' + version + '/ in a pull request to https://github.com/microsoft/winget-pkgs (or run `wingetcreate submit`). The release at ' + values.INSTALLER_URL + ' must be public first.',
      '  installer sha256 ' + hash.toUpperCase());
  }
  return { files, notes };
}

async function main(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!['--version', '--tarball', '--installer', '--sums', '--out', '--date'].includes(key) || !argv[i + 1]) throw new Error('Usage: node packaging/update.mjs --version X [--tarball FILE|URL] [--installer FILE|URL] [--sums SHA256SUMS] [--out DIR] [--date YYYY-MM-DD]');
    args[key.slice(2)] = argv[++i];
  }
  const { files, notes } = await build(args);
  const out = resolve(args.out ?? join(here, 'dist', args.version));
  for (const [path, text] of Object.entries(files)) {
    const target = join(out, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  console.log('Wrote ' + Object.keys(files).length + ' files to ' + out + '\n\n' + notes.join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
