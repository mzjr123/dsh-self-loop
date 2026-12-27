/**
 * Self-contained verification for dsh-self-loop on DSH 0.4.0-rc.1.
 *
 * This is a Cordis composition test against the REAL installed packages:
 *   @deepseek-ai/cordis (~4.3.0)
 *   @deepseek-ai/dsh-system-prompt 0.4.0-rc.1 (service + admission logic)
 * The only stubs are an in-memory `sessionProjections` service that folds the
 * real projection definition handed to it, and a fake Session object. The test
 * plugin is loaded through Cordis exactly like any other plugin: apply(ctx,
 * config), inject = ['systemPrompt'].
 *
 * It must run on DSH's Electron runtime in Node mode (the only runtime here
 * that can read inside app.asar):
 *   .\run-tests.ps1
 * Set DSH_NODE_EXECUTABLE and DSH_INSTALL_DIR first. If running the script
 * directly, set ELECTRON_RUN_AS_NODE=1 and DSH_INSTALL_DIR, then invoke
 * $env:DSH_NODE_EXECUTABLE with this file path as the argument.
 *
 * No DSH profile, session, brain file, or installation is modified. The test
 * writes its fixtures under a scratch directory inside this package and
 * removes it at the end.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(HERE, '..');
const SECTION_NAME = 'local:self-loop';
const REPLACEMENT_NOTICE = `The following replaces the earlier instructions from ${SECTION_NAME}.`;
const WITHDRAW_NOTICE = `The earlier instructions from ${SECTION_NAME} no longer apply.`;

function resolveInstall() {
  const candidates = [
    process.env.DSH_INSTALL_DIR,
  ].filter(Boolean);
  for (const candidate of candidates) {
    const scope = path.dirname(candidate);
    if (existsSync(path.join(scope, 'dsh-system-prompt', 'lib', 'index.js'))
      && existsSync(path.join(scope, 'cordis', 'lib', 'index.js'))) {
      return scope;
    }
  }
  throw new Error('Cannot find the installed @deepseek-ai packages. Run this through run-tests.ps1 '
    + '(DSH Electron in Node mode), or set DSH_INSTALL_DIR to ...\\@deepseek-ai\\dsh.');
}

let scope;
try {
  scope = resolveInstall();
} catch (error) {
  console.error(`FAIL: ${error.message}`);
  console.error('A plain system Node cannot read app.asar; use the bundled DSH Electron runtime (run-tests.ps1).');
  process.exit(2);
}

const { Context, Service } = await import(pathToFileURL(path.join(scope, 'cordis', 'lib', 'index.js')).href);
const systemPrompt = await import(pathToFileURL(path.join(scope, 'dsh-system-prompt', 'lib', 'index.js')).href);
const plugin = await import(pathToFileURL(path.join(PACKAGE_ROOT, 'index.js')).href);
const verifyTool = await import(pathToFileURL(path.join(PACKAGE_ROOT, 'tools', 'verify-installed.mjs')).href);

const dshVersion = JSON.parse(readFileSync(path.join(scope, 'dsh', 'package.json'), 'utf8')).version;

// ---------------------------------------------------------------------------
// Tiny assertion harness
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;
const failures = [];

function check(condition, message) {
  if (!condition) throw new Error(message);
}
function equal(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`);
  }
}
function includes(haystack, needle, message) {
  if (typeof haystack !== 'string' || !haystack.includes(needle)) {
    throw new Error(`${message}\n  expected to contain: ${JSON.stringify(needle)}\n  actual: ${JSON.stringify(String(haystack).slice(0, 600))}`);
  }
}
function excludes(haystack, needle, message) {
  if (typeof haystack === 'string' && haystack.includes(needle)) {
    throw new Error(`${message}\n  expected NOT to contain: ${JSON.stringify(needle)}\n  actual: ${JSON.stringify(String(haystack).slice(0, 600))}`);
  }
}
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed++;
    failures.push({ name, error });
    console.log(`FAIL  ${name}`);
    console.log(`      ${String(error?.message ?? error).split('\n').join('\n      ')}`);
  }
}

// ---------------------------------------------------------------------------
// Stubs: session projections + fake Session
// ---------------------------------------------------------------------------
/** In-memory `sessionProjections` service. It folds the definition the real SystemPrompt registers. */
class InMemoryProjections extends Service {
  constructor(ctx, name) {
    super(ctx, name);
  }
  async register(definition) {
    return {
      stateOf: (session) => {
        let state = definition.init(session.header);
        for (const event of session.events) state = definition.apply(state, event);
        return state;
      },
    };
  }
}

/** Optional agentPresets stand-in: lets a test choose what `presetForSession` returns. */
class FakeAgentPresets extends Service {
  constructor(ctx) {
    super(ctx, 'agentPresets');
    this.overrides = new Map();
  }
  presetForSession(session) {
    if (this.overrides.has(session)) return this.overrides.get(session);
    return session.header.agentPreset ?? null;
  }
  set(session, preset) {
    this.overrides.set(session, preset);
  }
}

let nextSessionId = 1;
class FakeSession {
  constructor({ agentPreset = 'standard' } = {}) {
    this.id = `faketest-${nextSessionId++}`;
    this.header = Object.freeze({
      version: 4, id: this.id, createdAt: 0, isSeeded: false,
      ...(agentPreset === undefined ? {} : { agentPreset }),
    });
    /** Committed events, in seq order. Real projection definition folds these. */
    this.events = [];
    this.surface = { nodes: [], systemNodes: [], replaceGeneration: 0, contentGeneration: 0 };
    this.turn = 1;
    this.step = 0;
  }
  get seq() { return this.events.length; }
  eventAt(seq) { return this.events[seq]; }
  snapshotEvents() { return this.events; }
}

/** One proposed step as dsh-agent-loop runs it: assemble -> systemUpdates -> append system/message. */
async function runStep(env, session) {
  session.step++;
  const assembly = await env.root.systemPrompt.assemble({ session });
  const updates = assembly.systemUpdates(false);
  for (const { message, intent } of updates) {
    const seq = session.events.length;
    session.events.push({
      type: 'system/message',
      seq,
      time: 0,
      data: { turn: 1, step: session.step, message },
      surfaceOp: intent.surfaceOp,
      ...(intent.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: intent.sourceEventSeqs }),
    });
    // Minimal Session surface bookkeeping: the real loop commits these
    // system/message events to the surface, so the next assemble() sees a
    // non-empty surface and never needs the empty-head placeholder.
    if (intent.surfaceOp === 'append') {
      session.surface.nodes.push(seq);
      session.surface.systemNodes.push({ seq, isEmpty: message.content.length === 0 });
    }
  }
  return { assembly, updates };
}

/** Locate our attributed section inside a system/message. */
function sectionOf(message, name = SECTION_NAME) {
  const sections = message.source?.sections;
  if (!sections) return undefined;
  const section = sections.find((entry) => entry.name === name);
  if (!section) return undefined;
  return {
    ...section,
    text: section.state === 'active' ? message.content[section.contentIndex]?.text : undefined,
    notice: section.noticeIndex?.map((index) => message.content[index]?.text).join('\n'),
  };
}

function ourSection(assembly) {
  return assembly.sections.find((section) => section.name === SECTION_NAME);
}

async function makeEnv({ path: loopsPath, pluginConfig = {} } = {}) {
  const root = new Context();
  await root.plugin(InMemoryProjections, 'sessionProjections');
  await root.plugin(systemPrompt.SystemPrompt, {
    includeHarnessIdentity: true,
    includeRuntimeContext: false,
    personaPrefix: '',
    personaSuffix: '',
  });
  const pluginFiber = root.plugin(plugin, { path: loopsPath, ...pluginConfig });
  await pluginFiber;
  return { root, pluginFiber };
}

async function addCompletePreset(env) {
  const fiber = env.root.plugin({
    name: 'test-complete-persona',
    inject: ['systemPrompt'],
    apply(ctx) {
      // Same name as the deployment persona prefix, registered later in the
      // same (global) layer, so it is the effective definition. `complete`
      // makes dsh-system-prompt restore it as the sole prompt section.
      ctx.systemPrompt.section({
        name: 'deployment:persona-prefix',
        order: 0,
        text: 'COMPLETE PERSONA ONLY',
        complete: true,
      });
    },
  });
  await fiber;
  return fiber;
}

async function disposeEnv(env) {
  try { await env.root.fiber.dispose(); } catch { /* best effort cleanup */ }
}

const scratch = mkdtempSync(path.join(PACKAGE_ROOT, '.tmp-test-'));
let fixtureCounter = 0;
function fixture(content, { name = 'loops', encoding = 'utf8' } = {}) {
  const file = path.join(scratch, `${name}-${fixtureCounter++}.md`);
  if (content !== undefined) writeFileSync(file, content, encoding);
  return file;
}

const normalize = (text) => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();

console.log(`DSH runtime package scope: ${scope}`);
console.log(`Installed @deepseek-ai/dsh version: ${dshVersion}`);
check(plugin.name === 'dsh-self-loop', 'plugin.name');
check(Array.isArray(plugin.inject) && plugin.inject.includes('systemPrompt'), 'plugin.inject must include systemPrompt');
check(plugin.SECTION_NAME === SECTION_NAME, 'plugin.SECTION_NAME');
console.log(`Plugin: ${plugin.name}; section: ${SECTION_NAME}; order: ${plugin.DEFAULT_ORDER}`);
console.log('');

// ===========================================================================
// (a) loops.md content appears in the system prompt for an agent step
// ===========================================================================
await test('(a) step 1: current loops.md content is in the assembled system prompt', async () => {
  const raw = '# 三循环（测试）\r\n\r\n- 规则 A：读到 loops.md 的当前内容。\r\n- 字面花括号：{{literal_braces}} 与 {{not_a_variable}} 必须原样保留。\r\n';
  const expected = normalize(raw);
  const file = fixture(raw);
  const env = await makeEnv({ path: file, pluginConfig: { completePresets: [] } });
  try {
    const session = new FakeSession();
    const { assembly, updates } = await runStep(env, session);

    const section = ourSection(assembly);
    check(section !== undefined, 'our section must be part of the assembly');
    equal(section.order, plugin.DEFAULT_ORDER, 'section order');
    equal(section.text, expected, 'section text (BOM stripped, CRLF->LF, trimmed)');
    equal(section.interpolate, false, 'section must opt out of {{variable}} interpolation');

    const prompt = systemPrompt.renderPrompt(assembly);
    includes(prompt, expected, 'rendered system prompt must contain loops.md verbatim');
    includes(prompt, '{{literal_braces}}', 'literal braces must survive without interpolation');
    includes(prompt, '{{not_a_variable}}', 'literal braces must survive without interpolation');
    includes(prompt, 'You are an AI agent powered by DeepSeek Harness.', 'other sections remain intact');

    equal(updates.length, 1, 'first step writes one system/message');
    const event = session.events.at(-1);
    equal(event.type, 'system/message', 'committed event type');
    const entry = sectionOf(event.data.message);
    check(entry !== undefined, 'system/message must attribute the local:self-loop section');
    equal(entry.state, 'active', 'section state');
    equal(entry.text, expected, 'content block referenced by contentIndex equals loops.md');
    equal(entry.notice, undefined, 'new section has no replacement notice');
  } finally {
    await disposeEnv(env);
  }
});

// ===========================================================================
// (b) editing loops.md changes the next step without restarting DSH
// ===========================================================================
await test('(b) editing loops.md changes the next step in the same Cordis runtime and Session', async () => {
  const v1 = '# 三循环 v1\n- 规则 A：第一版。\n';
  const v2 = '# 三循环 v2\n- 规则 B：第二版，编辑后应取代 v1。\n';
  const v3 = '# 三循环 v3\n- 规则 C：第三版。\n';
  const file = fixture(v1);
  const env = await makeEnv({ path: file, pluginConfig: { completePresets: [] } });
  try {
    const session = new FakeSession();
    const first = await runStep(env, session);
    includes(systemPrompt.renderPrompt(first.assembly), normalize(v1), 'step 1 prompt has v1');
    const promptApi = env.root.get('systemPrompt');
    const fiberRef = env.pluginFiber;
    check(fiberRef !== undefined, 'plugin fiber captured');
    const stateBefore = fiberRef.state;
    const uidBefore = fiberRef.uid;

    // Same plugin fiber, same root, same Session. Only loops.md changes.
    writeFileSync(file, v2, 'utf8');
    const second = await runStep(env, session);
    void promptApi; // service facades may be wrappers; the fiber identity below is the real check.
    equal(env.pluginFiber, fiberRef, 'plugin was not remounted');
    equal(env.pluginFiber.state, stateBefore, 'plugin fiber state unchanged');
    equal(env.pluginFiber.uid, uidBefore, 'plugin fiber is still the same mounted fiber');
    equal(ourSection(second.assembly).text, normalize(v2), 'step 2 section text is v2');
    const prompt2 = systemPrompt.renderPrompt(second.assembly);
    includes(prompt2, normalize(v2), 'step 2 prompt has v2');
    excludes(prompt2, '规则 A：第一版', 'step 2 prompt no longer contains v1 text');

    equal(second.updates.length, 1, 'one update is written for the changed section');
    const entry = sectionOf(session.events.at(-1).data.message);
    check(entry !== undefined, 'update must be attributed to local:self-loop');
    equal(entry.state, 'active', 'changed section stays active');
    equal(entry.text, normalize(v2), 'system/message content block equals v2');
    equal(entry.notice, REPLACEMENT_NOTICE, 'DSH adds its standard replacement notice');
    equal(second.updates[0].intent.surfaceOp, 'append', 'ordinary delta is appended to the log');

    // The real sectionAdmissionsDefinition folded the committed v2 event in the
    // next assemble(); unchanged text below produces no duplicate update.

    // Unchanged file: the next step re-reads but writes no duplicate.
    const third = await runStep(env, session);
    equal(third.updates.length, 0, 'unchanged loops.md produces no additional system update');
    includes(systemPrompt.renderPrompt(third.assembly), normalize(v2), 'step 3 prompt still has v2');

    // A second edit is also picked up, again with a replacement notice.
    writeFileSync(file, v3, 'utf8');
    const fourth = await runStep(env, session);
    equal(ourSection(fourth.assembly).text, normalize(v3), 'step 4 section text is v3');
    const prompt4 = systemPrompt.renderPrompt(fourth.assembly);
    includes(prompt4, normalize(v3), 'step 4 prompt has v3');
    excludes(prompt4, '规则 B：第二版', 'step 4 prompt no longer contains v2 text');
    const fourthEntry = sectionOf(session.events.at(-1).data.message);
    equal(fourthEntry.notice, REPLACEMENT_NOTICE, 'second edit also has the replacement notice');
    equal(fourthEntry.text, normalize(v3), 'second edit content block equals v3');

    const count = session.events.filter((event) => event.type === 'system/message' && sectionOf(event.data.message) !== undefined).length;
    equal(count, 3, 'one initial admission + two replacements in this Session');
  } finally {
    await disposeEnv(env);
  }
});

// ===========================================================================
// (c1) missing loops.md: no throw, explanatory notice, then recovery
// ===========================================================================
await test('(c1) missing loops.md fails safe with a notice; creating it is picked up next step', async () => {
  const missing = path.join(scratch, 'does-not-exist.md');
  rmSync(missing, { force: true });
  const env = await makeEnv({ path: missing, pluginConfig: { completePresets: [] } });
  try {
    const session = new FakeSession();
    const { assembly, updates } = await runStep(env, session);
    const section = ourSection(assembly);
    check(section !== undefined, 'a diagnostic section must still be present');
    includes(section.text, '[dsh-self-loop]', 'notice is tagged');
    includes(section.text, 'unreadable', 'notice explains the file is unreadable');
    includes(section.text, missing, 'notice names the path');
    includes(section.text, 'ENOENT', 'notice includes the OS error code');
    includes(section.text, 'not injected', 'notice states rules are not loaded');
    includes(systemPrompt.renderPrompt(assembly), 'You are an AI agent powered by DeepSeek Harness.', 'prompt assembly still succeeds');
    equal(updates.length, 1, 'the notice is admitted like normal text');
    const entry = sectionOf(session.events.at(-1).data.message);
    equal(entry.text, section.text, 'committed block equals the notice');

    // Creating the file recovers without restarting.
    writeFileSync(missing, '# 恢复\n- 规则：文件回来了。\n', 'utf8');
    const recovered = await runStep(env, session);
    includes(ourSection(recovered.assembly).text, '规则：文件回来了。', 'step 2 injects the real content');
    const recoveryEntry = sectionOf(session.events.at(-1).data.message);
    equal(recoveryEntry.notice, REPLACEMENT_NOTICE, 'recovery replaces the diagnostic text');
    includes(recoveryEntry.text, '规则：文件回来了。', 'committed block is the real content');

    // Deleting it again degrades gracefully with a fresh notice.
    rmSync(missing, { force: true });
    const dropped = await runStep(env, session);
    const droppedSection = ourSection(dropped.assembly);
    includes(droppedSection.text, 'unreadable', 'deletion returns to the diagnostic notice');
    equal(sectionOf(session.events.at(-1).data.message).notice, REPLACEMENT_NOTICE, 'deletion replaces the earlier content');
    excludes(systemPrompt.renderPrompt(dropped.assembly), '规则：文件回来了。', 'old content is no longer the current prompt section');
  } finally {
    await disposeEnv(env);
  }
});

// ===========================================================================
// (c2) empty loops.md: clean withdrawal, nothing breaks
// ===========================================================================
await test('(c2) empty/whitespace loops.md withdraws the section cleanly and recovers', async () => {
  const file = fixture(' \r\n\t \n');
  const env = await makeEnv({ path: file, pluginConfig: { completePresets: [] } });
  try {
    const session = new FakeSession();
    const first = await runStep(env, session);
    const firstSection = ourSection(first.assembly);
    check(firstSection !== undefined, 'registered section is still captured');
    equal(firstSection.text, '', 'empty file yields empty section text');
    const prompt1 = systemPrompt.renderPrompt(first.assembly);
    excludes(prompt1, SECTION_NAME, 'empty section does not print its name');
    includes(prompt1, 'You are an AI agent powered by DeepSeek Harness.', 'other prompt content is unaffected');
    equal(sectionOf(session.events.at(-1).data.message), undefined, 'no system update for an empty new section');
    equal(first.updates.length, 1, 'identity still admitted normally');

    writeFileSync(file, '# 新内容\n- 规则：空文件后出现。\n', 'utf8');
    const second = await runStep(env, session);
    includes(systemPrompt.renderPrompt(second.assembly), '规则：空文件后出现。', 'content appears after empty file');
    const secondEntry = sectionOf(session.events.at(-1).data.message);
    check(secondEntry !== undefined, 'new content is admitted');
    equal(secondEntry.notice, undefined, 'first admission of previously empty section has no replacement notice');

    writeFileSync(file, '\n\n   \n', 'utf8');
    const third = await runStep(env, session);
    const thirdEntry = sectionOf(session.events.at(-1).data.message);
    check(thirdEntry !== undefined, 'withdrawal is admitted as a system update');
    equal(thirdEntry.state, 'active', 'section stays registered, with empty text');
    equal(thirdEntry.text, '', 'empty content block');
    equal(thirdEntry.notice, WITHDRAW_NOTICE, 'DSH says the earlier instructions no longer apply');
    excludes(systemPrompt.renderPrompt(third.assembly), '规则：空文件后出现。', 'withdrawn content is gone from the current prompt');
    includes(systemPrompt.renderPrompt(third.assembly), 'You are an AI agent powered by DeepSeek Harness.', 'other prompt content is unaffected');
  } finally {
    await disposeEnv(env);
  }
});

// ===========================================================================
// (c3) oversized loops.md: refuse with an explanatory notice instead of flooding
// ===========================================================================
await test('(c3) oversized loops.md is refused with a notice, not injected and not thrown', async () => {
  const file = fixture(`# 过大\n${'x'.repeat(200)}\n`);
  const env = await makeEnv({ path: file, pluginConfig: { completePresets: [], maxBytes: 64 } });
  try {
    const session = new FakeSession();
    const { assembly, updates } = await runStep(env, session);
    const section = ourSection(assembly);
    includes(section.text, '[dsh-self-loop]', 'oversize notice is tagged');
    includes(section.text, 'too large', 'notice explains the size');
    includes(section.text, '64', 'notice includes the configured cap');
    excludes(systemPrompt.renderPrompt(assembly), 'xxxxxxxxxx', 'oversized file content is not injected');
    equal(updates.length, 1, 'oversize notice is admitted as ordinary text');
  } finally {
    await disposeEnv(env);
  }
});

// ===========================================================================
// (d) complete-prompt presets: required runtime context fallback, gated by preset
// ===========================================================================
await test('(d) chat/minimal complete prompts receive loops.md as a required context; standard does not', async () => {
  const raw = '# 三循环（complete 预设测试）\n- 规则：complete 人格下也要生效。\n';
  const expected = normalize(raw);
  const file = fixture(raw);
  const env = await makeEnv({ path: file, pluginConfig: { completePresets: ['chat', 'minimal'] } });
  let completeFiber;
  try {
    // Simulate the shipped complete persona in the same scope where it is effective.
    completeFiber = await addCompletePreset(env);
    const chat = new FakeSession({ agentPreset: 'chat' });
    const chatStep = await runStep(env, chat);

    equal(systemPrompt.renderPrompt(chatStep.assembly), 'COMPLETE PERSONA ONLY',
      'a complete section remains the sole system-prompt section (dsh-system-prompt semantics)');
    excludes(systemPrompt.renderPrompt(chatStep.assembly), '规则：complete 人格下也要生效。',
      'the ordinary section is suppressed for complete prompts (why the fallback exists)');

    const rendered = systemPrompt.renderContextSections(chatStep.assembly);
    const ours = rendered.find((entry) => entry.name === SECTION_NAME);
    check(ours !== undefined, 'required context must survive includeRuntimeContext:false/suppressRuntimeContext');
    equal(ours.text, expected, 'fallback context carries the current loops.md text');
    includes(systemPrompt.renderContextSnapshot(chatStep.assembly), expected, 'runtime-context snapshot carries the rules');
    check(sectionOf(chat.events.at(-1).data.message) === undefined, 'no ordinary section is committed for chat');

    // Same composition, a standard session: fallback provider returns empty.
    const standard = new FakeSession({ agentPreset: 'standard' });
    const standardStep = await runStep(env, standard);
    check(systemPrompt.renderContextSections(standardStep.assembly).every((entry) => entry.name !== SECTION_NAME),
      'fallback context must stay empty for non-complete presets');

    // A recorded preset selection (agentPresets.presetForSession) wins over a stale creation header.
    await env.root.plugin(FakeAgentPresets);
    const presets = env.root.get('agentPresets');
    const switched = new FakeSession({ agentPreset: 'standard' });
    presets.set(switched, 'chat');
    const switchedStep = await runStep(env, switched);
    const switchedRendered = systemPrompt.renderContextSections(switchedStep.assembly);
    check(switchedRendered.some((entry) => entry.name === SECTION_NAME && entry.text === expected),
      'agentPresets.presetForSession decides the fallback, not only the creation header');
  } finally {
    if (completeFiber !== undefined) { try { await completeFiber.dispose(); } catch { /* ignore */ } }
    await disposeEnv(env);
  }
});

// ===========================================================================
// (e) unload / disable: section retires and a fresh Session gets nothing
// ===========================================================================
await test('(e) disposing the plugin retires the section with a notice and stops injection', async () => {
  const file = fixture('# 卸载测试\n- 规则：卸载后不再生效。\n');
  const env = await makeEnv({ path: file, pluginConfig: { completePresets: [] } });
  try {
    const session = new FakeSession();
    const first = await runStep(env, session);
    includes(systemPrompt.renderPrompt(first.assembly), '规则：卸载后不再生效。', 'step 1 has the content');

    await env.pluginFiber.dispose();

    const second = await runStep(env, session);
    const retired = ourSection(second.assembly);
    check(retired !== undefined, 'existing Session gets a retirement section');
    equal(retired.retire, true, 'retirement marker');
    includes(retired.text, 'no longer apply', 'retirement notice text');
    excludes(systemPrompt.renderPrompt(second.assembly), '规则：卸载后不再生效。', 'content is no longer in the current prompt');
    equal(second.updates.length, 1, 'retirement is admitted as a system update');
    const entry = sectionOf(session.events.at(-1).data.message);
    check(entry !== undefined, 'retirement is attributed to local:self-loop');
    equal(entry.state, 'retired', 'committed section state is retired');
    includes(entry.notice, 'no longer apply', 'retirement notice is in the message');

    const fresh = new FakeSession();
    const freshStep = await runStep(env, fresh);
    check(ourSection(freshStep.assembly) === undefined, 'a fresh Session after unload has no section');
    check(systemPrompt.renderContextSections(freshStep.assembly).every((entry) => entry.name !== SECTION_NAME),
      'a fresh Session after unload has no fallback context');
  } finally {
    await disposeEnv(env);
  }
});

// ===========================================================================
// (f) the post-install acceptance probe understands the same evidence
// ===========================================================================
await test('(f) verify-installed probe recognizes active, runtime-context, and retired evidence', async () => {
  const expected = '# probe test\n- 规则：探针能认出来。';
  const line = (value) => JSON.stringify(value);
  const activeMessage = {
    role: 'system',
    content: [{ type: 'text', text: REPLACEMENT_NOTICE }, { type: 'text', text: expected }],
    source: { kind: 'system-prompt', sections: [{ name: SECTION_NAME, state: 'active', order: 100, contentIndex: 1, noticeIndex: [0] }] },
  };
  let evidence = verifyTool.extractEvidence([
    line({ version: 4, id: 'probe' }), // Session header line (no type)
    line({ type: 'system/message', seq: 0, time: 1, data: { turn: 1, step: 1, message: activeMessage } }),
  ].join('\n'));
  equal(evidence.latest.kind, 'system/message', 'probe identifies system/message evidence');
  equal(evidence.latest.state, 'active', 'probe reads active state');
  equal(evidence.latest.text, expected, 'probe reads the contentIndex block');
  equal(evidence.latest.notice, REPLACEMENT_NOTICE, 'probe reads the replacement notice');

  const runtimeContextMessage = {
    role: 'user',
    content: [{ type: 'text', text: '<system-reminder>...</system-reminder>' }],
    source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: SECTION_NAME, text: expected }] },
  };
  evidence = verifyTool.extractEvidence(line({ type: 'user/message', seq: 0, time: 2, data: runtimeContextMessage }));
  equal(evidence.latest.kind, 'user/message (runtime-context)', 'probe identifies runtime-context evidence');
  equal(evidence.latest.text, expected, 'probe reads runtime-context section text');

  const retiredMessage = {
    role: 'system',
    content: [{ type: 'text', text: WITHDRAW_NOTICE }],
    source: { kind: 'system-prompt', sections: [{ name: SECTION_NAME, state: 'retired', order: 100, noticeIndex: [0] }] },
  };
  evidence = verifyTool.extractEvidence([
    line({ type: 'system/message', seq: 0, time: 1, data: { turn: 1, step: 1, message: activeMessage } }),
    line({ type: 'system/message', seq: 1, time: 3, data: { turn: 1, step: 2, message: retiredMessage } }),
  ].join('\n'));
  equal(evidence.latest.state, 'retired', 'later retirement wins over earlier active evidence');
  includes(evidence.latest.notice, 'no longer apply', 'probe reads the retirement notice');

  equal(verifyTool.normalizeLoops('\uFEFF# x\r\n\r\n'), '# x', 'probe uses the same BOM/CRLF/trim normalization');
});

// ===========================================================================
// Summary
// ===========================================================================
try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ }

console.log('');
if (failed > 0) {
  console.log(`RESULT: ${failed} failed, ${passed} passed`);
  for (const { name, error } of failures) console.log(`  - ${name}: ${error?.message?.split('\n')[0] ?? error}`);
  process.exit(1);
}
console.log(`RESULT: ${passed}/${passed} passed — real Cordis + real dsh-system-prompt assembly on DSH ${dshVersion}`);
