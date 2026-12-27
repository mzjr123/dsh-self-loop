/**
 * dsh-self-loop — keep a local Markdown "charter" in every agent step.
 *
 * Target runtime: DSH 0.4.0-rc.1 (tested on the Windows desktop profile).
 *
 * How it attaches to the current installation:
 * - A Host plugin with `inject = ['systemPrompt']`.
 * - `ctx.systemPrompt.section({ text: () => ... })`: the agent loop calls
 *   `systemPrompt.assemble()` for every proposed step, so this callback runs
 *   again for each step and reads the prompt file from disk again. The registry
 *   compares the new text with the Session's committed sections; unchanged
 *   text adds nothing, changed text becomes an ordinary `system/message`
 *   update on the next step (no DSH restart). On change, DSH prefixes the
 *   update with "The following replaces the earlier instructions from
 *   local:self-loop."; on teardown it retires the section.
 * - `interpolate: false`: the prompt file is arbitrary prose and may contain
 *   `{{...}}`; it must be injected literally, never evaluated as a template.
 *
 * Complete-prompt presets:
 * The shipped `chat` and `minimal` presets register their persona with
 * `complete: true`; dsh-system-prompt then restores that persona as the sole
 * system-prompt section and drops every other section, including ours. Those
 * presets also set `includeRuntimeContext: false`, which only suppresses
 * *optional* contexts. This plugin therefore also registers a
 * `required: true` prompt context with the same name and current text, but
 * its provider returns text only for Sessions whose recorded preset is in
 * `completePresets` (default: chat, minimal). For those Sessions the rules
 * arrive as a user-role runtime-context snapshot; every other Session gets
 * the system-prompt section only, never a duplicate.
 *
 * Failure behavior:
 * - Missing/unreadable prompt file, or a file larger than `maxBytes`: the
 *   section carries a short diagnostic notice instead of throwing, so
 *   prompt assembly never breaks. The model is told the rules are not loaded.
 * - Empty/whitespace-only prompt file: the section text becomes empty. DSH then
 *   withdraws earlier instructions with its standard "no longer apply" notice
 *   and keeps assembling normally.
 * - Reading details: UTF-8, a leading BOM is stripped, CRLF/CR is normalized
 *   to LF, and surrounding whitespace is trimmed. Interior text is unchanged.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

/** Cordis plugin name. */
export const name = 'dsh-self-loop';

/** The prompt registry this row contributes to. */
export const inject = ['systemPrompt'];

/** Name used for both the prompt section and the complete-preset prompt context. */
export const SECTION_NAME = 'local:self-loop';

/**
 * Default source file: $DSH_HOME/self-loop.md, or ~/.dsh/self-loop.md when
 * DSH_HOME is unset. Use forward slashes in JSON config with the same result.
 */
export const DEFAULT_PATH = resolve(
  process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : resolve(homedir(), '.dsh'),
  'self-loop.md',
);

/**
 * Placement among system-prompt sections. 0 is deployment:persona-prefix;
 * 500 is the first first-party policy (plan). 100 puts these deployment rules
 * directly after the persona, before first-party and tool guidance.
 */
export const DEFAULT_ORDER = 100;

/** Ordered after the last known runtime context (PLUGIN_CLIS = 220). */
export const DEFAULT_CONTEXT_ORDER = 250;

/** Refuse to inject more than 64 KiB of prose into every step. */
export const DEFAULT_MAX_BYTES = 65536;

/**
 * Shipped DSH presets whose persona is `complete: true` and therefore
 * suppresses every other system-prompt section. Add any custom complete
 * preset id here (or in the row's `completePresets`) to cover it as well.
 */
export const DEFAULT_COMPLETE_PRESETS = ['chat', 'minimal'];

const NOTICE_TAG = '[dsh-self-loop]';

function unreadableNotice(file, error) {
  const message = error instanceof Error ? error.message : String(error);
  return `${NOTICE_TAG} Prompt file is currently unreadable: \`${file}\` (${message}).\n`
    + 'The prompt file is not injected this step; check that it exists and is readable. '
    + 'Do not assume older instructions still apply.';
}

function tooLargeNotice(file, bytes, maxBytes) {
  return `${NOTICE_TAG} Prompt file is too large (${bytes} bytes > limit ${maxBytes} bytes); `
    + `not injected this step: \`${file}\`.\n`
    + 'Shorten the file or raise the plugin config maxBytes. The prompt file is not injected.';
}

/**
 * Read the current prompt file text, exactly as the prompt will carry it.
 * Never throws: a read problem returns a self-describing notice; empty text
 * returns the empty string (which DSH treats as withdrawn instructions).
 *
 * @param {string} file absolute path to the prompt file
 * @param {{ maxBytes?: number }} [options]
 * @returns {string}
 */
export function readLoops(file, options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : DEFAULT_MAX_BYTES;
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    return unreadableNotice(file, error);
  }
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes > maxBytes) return tooLargeNotice(file, bytes, maxBytes);
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

/**
 * The Session's recorded preset. The preset registry knows about changes made
 * after creation (the creation header can be stale); fall back to the header
 * when the registry is absent, e.g. in a minimal Cordis composition.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('@deepseek-ai/dsh-session').Session} session
 * @returns {string | undefined}
 */
function currentPreset(ctx, session) {
  const registry = ctx.get('agentPresets');
  if (registry !== undefined && typeof registry.presetForSession === 'function') {
    try {
      const preset = registry.presetForSession(session);
      if (preset !== null && preset !== undefined) return preset;
    } catch {
      // Fall through to the creation header; detection must never break a step.
    }
  }
  return session.header?.agentPreset;
}

/**
 * Register the dynamic section (and the complete-preset fallback context).
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{
 *   path?: string,
 *   order?: number,
 *   contextOrder?: number,
 *   maxBytes?: number,
 *   completePresets?: string[],
 * }} [config]
 */
export function apply(ctx, config = {}) {
  const file = resolve(typeof config.path === 'string' && config.path.trim() !== '' ? config.path : DEFAULT_PATH);
  const order = Number.isFinite(config.order) ? config.order : DEFAULT_ORDER;
  const contextOrder = Number.isFinite(config.contextOrder) ? config.contextOrder : DEFAULT_CONTEXT_ORDER;
  const maxBytes = Number.isFinite(config.maxBytes) ? config.maxBytes : DEFAULT_MAX_BYTES;
  const completePresets = new Set(
    Array.isArray(config.completePresets) ? config.completePresets : DEFAULT_COMPLETE_PRESETS,
  );

  const read = () => readLoops(file, { maxBytes });

  // Effect-owned by this plugin's context: unloading/removing the plugin
  // disposes the registration, and DSH retires the section in later assemblies.
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order,
    interpolate: false,
    text: read,
  });

  if (completePresets.size > 0) {
    ctx.systemPrompt.context({
      name: SECTION_NAME,
      order: contextOrder,
      interpolate: false,
      required: true,
      text: (context) => {
        const session = context.session;
        if (session === undefined) return '';
        if (!completePresets.has(currentPreset(ctx, session))) return '';
        return read();
      },
    });
  }
}
