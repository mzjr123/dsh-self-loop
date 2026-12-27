/**
 * Post-install acceptance probe for dsh-self-loop.
 *
 * Read-only: reads the configured prompt file and the profile's stored
 * Session logs (session.v4.jsonl.zstd), then reports where the injected
 * local:self-loop section currently appears and whether its text equals the
 * current prompt file.
 *
 * Run through verify-installed.ps1 (DSH Electron runtime is needed for the
 * built-in zstd decoder; a plain system Node is not required).
 *
 * Evidence checked, in Session event order:
 *   - system/message whose data.message.source.sections contains
 *     { name: 'local:self-loop', state: 'active' | 'retired' }
 *       -> normal presets (standard, ptc, cordis, ...)
 *   - user/message whose source is kind 'runtime-context' and source.sections
 *     contains { name: 'local:self-loop', text }
 *       -> the complete-prompt fallback (chat, minimal)
 *
 * Usage:
 *   verify-installed.ps1
 *   verify-installed.ps1 -VerifyArgs '--since','2026-12-24T00:30:00+08:00'
 *   verify-installed.ps1 -VerifyArgs '--session','<id>','--json'
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(HERE, '..');
const DEFAULT_LOOPS = path.join(
  process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : path.join(homedir(), '.dsh'),
  'self-loop.md',
);
const SECTION_NAME = 'local:self-loop';

function parseArgs(argv) {
  const options = {
    sessions: undefined,
    loops: undefined,
    since: undefined,
    session: undefined,
    limit: 20,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--sessions') options.sessions = next();
    else if (arg === '--loops') options.loops = next();
    else if (arg === '--since') options.since = next();
    else if (arg === '--session') options.session = next();
    else if (arg === '--limit') options.limit = Number(next());
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!Number.isInteger(options.limit) || options.limit < 1) throw new Error('--limit must be a positive integer');
  return options;
}

function defaultSessionsRoot() {
  const env = process.env;
  if (env.DSH_SESSIONS_DIR) return env.DSH_SESSIONS_DIR;
  if (env.DSH_HOME) return path.join(env.DSH_HOME, 'sessions');
  if (env.DSH_PROFILE_DIR) return path.resolve(env.DSH_PROFILE_DIR, '..', '..', 'sessions');
  const fallback = path.join(homedir(), '.dsh', 'sessions');
  if (existsSync(fallback)) return fallback;
  return undefined;
}

/** Same normalization as index.js readLoops(). */
function normalizeLoops(text) {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function readCurrentLoops(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    return { ok: false, error: `${error.code ?? ''} ${error.message}`.trim() };
  }
  const text = normalizeLoops(raw);
  return { ok: true, text, chars: text.length, sha256: sha256(text) };
}

/**
 * Latest evidence for local:self-loop in one decompressed Session log.
 * @param {string} rawJsonl
 * @returns {{ latest: object | undefined, all: object[] }}
 */
function extractEvidence(rawJsonl) {
  const all = [];
  let seq = 0;
  for (const line of rawJsonl.split('\n')) {
    if (line.trim() === '') continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // tolerate a torn tail while a Session is still writing
    }
    if (event === null || typeof event !== 'object' || typeof event.type !== 'string') continue;
    if (typeof event.seq === 'number') seq = event.seq;

    if (event.type === 'system/message') {
      const message = event.data?.message;
      const sections = message?.source?.sections;
      if (!Array.isArray(sections)) continue;
      const section = sections.find((entry) => entry?.name === SECTION_NAME);
      if (section === undefined) continue;
      const content = Array.isArray(message.content) ? message.content : [];
      const notice = Array.isArray(section.noticeIndex)
        ? section.noticeIndex.map((index) => content[index]?.text ?? '').join('\n')
        : undefined;
      if (section.state === 'active') {
        all.push({
          kind: 'system/message',
          seq,
          time: event.time,
          turn: event.data?.turn,
          step: event.data?.step,
          state: 'active',
          text: content[section.contentIndex]?.text ?? '',
          notice,
        });
      } else {
        all.push({
          kind: 'system/message',
          seq,
          time: event.time,
          turn: event.data?.turn,
          step: event.data?.step,
          state: 'retired',
          text: undefined,
          notice: notice ?? content[0]?.text,
        });
      }
      continue;
    }

    if (event.type === 'user/message') {
      const message = event.data;
      const source = message?.source;
      if (source?.kind !== 'runtime-context' || !Array.isArray(source.sections)) continue;
      const section = source.sections.find((entry) => entry?.name === SECTION_NAME);
      if (section === undefined) continue;
      all.push({
        kind: 'user/message (runtime-context)',
        seq,
        time: event.time,
        state: 'active',
        text: typeof section.text === 'string' ? section.text : '',
        notice: undefined,
      });
    }
  }
  let latest;
  for (const item of all) {
    if (latest === undefined || (item.seq ?? 0) >= (latest.seq ?? 0)) latest = item;
  }
  return { latest, all };
}

function listSessionFiles(root, sessionFilter) {
  const files = [];
  for (const workspace of readdirSync(root, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue;
    const workspaceDir = path.join(root, workspace.name);
    let sessions;
    try { sessions = readdirSync(workspaceDir, { withFileTypes: true }); } catch { continue; }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      if (sessionFilter !== undefined && session.name !== sessionFilter) continue;
      const file = path.join(workspaceDir, session.name, 'session.v4.jsonl.zstd');
      if (!existsSync(file)) continue;
      let mtimeMs = 0;
      try { mtimeMs = statSync(file).mtimeMs; } catch { /* ignore */ }
      files.push({ id: session.name, workspace: workspace.name, file, mtimeMs });
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

function usage() {
  return [
    'verify-installed: read-only post-install probe for dsh-self-loop',
    '',
    'Options:',
    '  --sessions <dir>   Sessions root (default: DSH_HOME/sessions, else <profile>/../../sessions)',
    '  --loops <file>     prompt file path (default: $DSH_HOME/self-loop.md or ~/.dsh/self-loop.md)',
    '  --since <ISO>      Only count injected evidence at/after this time (e.g. 2026-12-24T00:30:00+08:00)',
    '  --session <id>     Only look at this Session id',
    '  --limit <n>        Scan only the n newest Sessions (default 20)',
    '  --json             Machine-readable result',
    '  --help             This text',
    '',
    'Exit 0 when at least one Session currently carries the prompt file exactly; 1 otherwise.',
  ].join('\n');
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`verify-installed: ${error.message}`);
    console.error(usage());
    process.exit(2);
  }
  if (options.help) { console.log(usage()); return; }

  const loopsFile = path.resolve(options.loops ?? DEFAULT_LOOPS);
  const current = readCurrentLoops(loopsFile);
  const sessionsRoot = options.sessions ?? defaultSessionsRoot();
  let sinceMs;
  if (options.since !== undefined) {
    sinceMs = Date.parse(options.since);
    if (Number.isNaN(sinceMs)) {
      console.error(`verify-installed: --since is not a valid date/time: ${options.since}`);
      process.exit(2);
    }
  }

  if (sessionsRoot === undefined || !existsSync(sessionsRoot)) {
    console.error('verify-installed: sessions root not found. Pass --sessions <dir>.');
    console.error('  tried: ' + String(sessionsRoot));
    process.exit(2);
  }

  const files = listSessionFiles(sessionsRoot, options.session).slice(0, options.limit);
  const results = [];
  for (const file of files) {
    let raw;
    try {
      raw = zlib.zstdDecompressSync(readFileSync(file.file)).toString('utf8');
    } catch (error) {
      results.push({ ...file, scan: 'error', error: String(error?.message ?? error) });
      continue;
    }
    let evidence;
    try {
      evidence = extractEvidence(raw);
    } catch (error) {
      results.push({ ...file, scan: 'error', error: String(error?.message ?? error) });
      continue;
    }
    if (sinceMs !== undefined) {
      evidence.all = evidence.all.filter((entry) => typeof entry.time === 'number' && entry.time >= sinceMs);
      evidence.latest = undefined;
      for (const item of evidence.all) {
        if (evidence.latest === undefined || (item.seq ?? 0) >= (evidence.latest.seq ?? 0)) evidence.latest = item;
      }
    }
    if (evidence.latest === undefined) {
      results.push({ ...file, scan: 'none', status: 'NONE' });
      continue;
    }
    const latest = evidence.latest;
    if (latest.state === 'retired') {
      results.push({ ...file, scan: 'evidence', status: 'RETIRED', latest });
      continue;
    }
    if (typeof latest.text === 'string' && latest.text.startsWith('[dsh-self-loop]')) {
      results.push({ ...file, scan: 'evidence', status: 'NOTICE', latest });
      continue;
    }
    if (!current.ok) {
      results.push({ ...file, scan: 'evidence', status: 'UNKNOWN', latest, reason: 'loops.md unreadable: ' + current.error });
      continue;
    }
    if (latest.text === current.text) {
      results.push({ ...file, scan: 'evidence', status: 'MATCH', latest });
    } else {
      results.push({ ...file, scan: 'evidence', status: 'STALE', latest });
    }
  }

  const summary = {
    loopsFile,
    loops: current.ok ? { chars: current.chars, sha256: current.sha256 } : { error: current.error },
    sessionsRoot,
    since: options.since ?? null,
    scanned: results.length,
    match: results.filter((r) => r.status === 'MATCH').length,
    stale: results.filter((r) => r.status === 'STALE').length,
    notice: results.filter((r) => r.status === 'NOTICE').length,
    retired: results.filter((r) => r.status === 'RETIRED').length,
    none: results.filter((r) => r.status === 'NONE').length,
    errors: results.filter((r) => r.scan === 'error').length,
    sessions: results.map((r) => ({
      id: r.id,
      workspace: r.workspace,
      mtime: new Date(r.mtimeMs).toISOString(),
      status: r.status,
      ...(r.latest === undefined ? {} : {
        via: r.latest.kind,
        seq: r.latest.seq,
        time: typeof r.latest.time === 'number' ? new Date(r.latest.time).toISOString() : null,
        turn: r.latest.turn,
        step: r.latest.step,
        notice: r.latest.notice,
        textChars: typeof r.latest.text === 'string' ? r.latest.text.length : undefined,
        textSha256: typeof r.latest.text === 'string' ? sha256(r.latest.text) : undefined,
      }),
      ...(r.error === undefined ? {} : { error: r.error }),
      ...(r.reason === undefined ? {} : { reason: r.reason }),
    })),
  };

  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
    process.exit(summary.match > 0 ? 0 : 1);
  }

  console.log(`sessions root: ${sessionsRoot}`);
  console.log(`loops.md:      ${loopsFile}${current.ok ? ` (${current.chars} chars, sha256 ${current.sha256.slice(0, 16)}…)` : ` — UNREADABLE: ${current.error}`}`);
  if (options.since !== undefined) console.log(`since:         ${options.since}`);
  console.log(`sessions:      ${results.length} scanned (newest ${options.limit})`);
  console.log('');
  for (const result of results) {
    const when = new Date(result.mtimeMs).toISOString().replace('.000Z', 'Z');
    const latest = result.latest;
    const detail = latest === undefined
      ? (result.error === undefined ? '' : ` — ${result.error}`)
      : ` — ${latest.kind} seq=${latest.seq}${latest.turn === undefined ? '' : ` turn=${latest.turn} step=${latest.step}`}`
        + (latest.notice === undefined ? '' : ` notice=${JSON.stringify(latest.notice)}`);
    console.log(`${result.status.padEnd(8)} ${result.id}  (${when})${detail}`);
  }
  console.log('');
  console.log(`RESULT: match=${summary.match} stale=${summary.stale} notice=${summary.notice} retired=${summary.retired} none=${summary.none} errors=${summary.errors}`);
  if (summary.match > 0) {
    console.log('PASS: at least one Session carries the current loops.md as local:self-loop.');
    process.exit(0);
  }
  console.log('NOT YET VERIFIED: no scanned Session carries the current loops.md as local:self-loop.');
  console.log('  - install + enable dsh-self-loop, then let an agent step run (a new Session is the cleanest check);');
  console.log('  - or, if loops.md was edited after the last step, run another step and retry (a STALE line shows the old text);');
  console.log('  - check the profile with plugin_manager list_plugins (entry id: dsh-self-loop).');
  process.exit(1);
}

export { extractEvidence, normalizeLoops };

const invokedDirectly = process.argv[1] !== undefined
  && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (invokedDirectly) main();
