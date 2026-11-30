// ============================================================
//  CAPABILITY COMPOSITION CORE v1 (extension layer — Harness side)
//  Provenance: extracted from boccchi2993/Locus-browser-agent-runtime
//  (branch refactor/repository-split-m2c) at commit
//  2aec76e78431382873be1db8a6db6310cc89c782, src/extension-composition.js
//  (blob 86395ed3d765ddaac67d66941f61c86faddb5d96). Apache-2.0, see LICENSE. M3b conversion: real ESM
//  exports replace the classic globalThis publishes / declared core
//  table; the algorithmic content is unchanged.
//
//  Four-layer model (docs/CAPABILITY-BOUNDARIES.md):
//    Capability = user-facing composition
//    Plugin     = code        (runtime authority: always "none" in v1)
//    Skill      = knowledge   (trusted content, read on demand)
//    MCP        = authority   (external; a requirement, never auto-granted)
//
//  "Plugin adds code. Skill adds knowledge. MCP adds authority.
//   Capability composes them for the user."
//
//  This module owns:
//    - strict descriptor validators (an invalid trusted catalog fails
//      LOUDLY at load — never "skip the bad entry and keep running"),
//    - the production catalogs (deliberately EMPTY; tests/e2e inject
//      synthetic catalogs through the CapabilityManager constructor),
//    - StaticFileWorkspace — a read-only VFS provider (system-read-only)
//      backing the plugin / capability introspection mounts,
//    - SkillSourceStore — the immutable default Markdown source of each
//      SkillDefinition (separate from its metadata descriptor),
//    - CapabilityManager — enable/disable with shared-component
//      reference semantics, durable capability-private skill instance
//      materialization (install marker + rollback), capability state,
//      TaskEnvironment builds,
//    - SkillInstanceWorkspace — the task-bound approval-guarded VFS
//      provider mounted at /home/locus/.skills on task forks,
//    - wheel-only plugin payloads (D10 §6): a plugin enters Python only
//      as a verified wheel artifact registered with its capability
//      package via registerPackage. The source-text (files) payload
//      path and the PluginRuntimeProvider seam are deleted.
//
//  HARD invariants (pinned by tests/capability-composition.test.cjs):
//    - Plugin v1 descriptor authority === "none"; any other authority
//      is rejected at validation. Plugins never gain network, browser
//      credential, DOM, API-key, parent-RPC or MCP authority.
//    - The TaskEnvironment is deeply frozen. UI enable/disable mutates
//      only the MANAGER; a running task keeps the snapshot it started
//      with; mutations affect the NEXT buildTaskEnvironment() only.
//    - Shared components dedupe by id: a component stays active while
//      ANY enabled capability references it (never naive per-capability
//      add/remove).
//    - System prompt carries the capability INDEX (display names +
//      skill guide paths), never skill bodies (agent.js renders it;
//      guidance is read on demand from capability-private SkillInstance
//      files under /home/locus/.skills/<capability-id>/<skill-id>.skill).
//    - Skills are trusted harness content: a SkillDefinition is the
//      publisher's immutable metadata + default source template; an
//      ENABLED capability materializes its own private, durable
//      SkillInstance at /home/locus/.skills/<capability-id>/<skill-id>.skill.
//      Definitions may be shared; instances are NEVER shared.
//    - Skill bodies never enter the TaskEnvironment or the system prompt;
//      mutable SkillInstance contents DO persist as capability-private
//      durable files under /home/locus/.skills and become provider-visible
//      only through explicit on-demand reads. Skill READS are free, every
//      CREATE/WRITE/DELETE of an instance requires an explicit user
//      confirmation (behavior mutation) — enforced by
//      SkillInstanceWorkspace, never by shell command type.
// ============================================================
//  M2b SPLIT (repository split): THIS is the composition CORE — the
//  Harness-owned half. It depends on NO workspace.js/vfs.js (no VFS
//  provider class is constructed here — the introspection mounts leave as
//  pure spec data for the Product adapter) and no model/shell/DOM global.
//  The Product adapter half (StaticFileWorkspace / SkillInstanceStorage /
//  SkillInstanceWorkspace) stayed in src/extensions.js, which loads AFTER
//  this file; capability-package.js keeps reading the identity constants
//  through the classic lexical chain.
//  File ends with explicit globalThis publishes: the ESM self-assembly
//  mode (src/harness/core.js) needs cross-file names on globalThis;
//  classic loading is unaffected (same bindings).

// ---------- identity / path rules ----------
// Component and capability ids are path-safe: lowercase, digits, dot,
// dash, underscore — no slashes, no traversal, no unicode surprises.
const EXTENSION_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
// Python module names for `provides.pythonImports` and smoke imports.
const EXTENSION_PY_MODULE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

const CAPABILITIES_VFS_ROOT = '/usr/local/share/locus/capabilities';
const PLUGINS_VFS_ROOT = '/mnt/plugins';

// ---------- durable skill instances ----------
// A SkillInstance is a capability-private working copy of a shared
// SkillDefinition. The path IS the identity (capabilityId + skillId);
// every enabled capability owns an independent file under its own
// directory. Definitions may be shared; instances are never shared.
const SKILL_INSTANCE_ROOT = '/home/locus/.skills';
const SKILL_INSTANCE_MARKER = '.locus-installed.json';
const SKILL_INSTANCE_MAX_BYTES = 256 * 1024; // skills are Markdown text, never binary
const SKILL_DIFF_MAX_CHARS = 20000; // approval diffs above this fail closed

function skillCapabilityDir(capabilityId) {
  return SKILL_INSTANCE_ROOT + '/' + capabilityId;
}

function skillInstancePath(capabilityId, skillId) {
  return skillCapabilityDir(capabilityId) + '/' + skillId + '.skill';
}

// Capability-private install marker (Harness-owned metadata). Recorded
// AFTER every default instance materialized successfully; distinguishes
// "first install incomplete" from "user deliberately deleted a skill".
function skillInstanceMarkerPayload(capability, plans) {
  return JSON.stringify({
    markerVersion: 1,
    capabilityId: capability.id,
    capabilityVersion: capability.version,
    skills: plans.map((p) => ({ id: p.skillId, sourceVersion: p.version, sourceHash: p.hash })),
    installedAt: new Date().toISOString(),
  }, null, 2) + '\n';
}

// SHA-256 hex of bytes via Web Crypto (async — materialization and the
// mutation guard are async anyway). Fails loudly when unavailable.
async function sha256Hex(bytes) {
  const subtle = (typeof crypto !== 'undefined' && crypto && crypto.subtle) ? crypto.subtle : null;
  if (!subtle) throw new Error('Web Crypto SHA-256 is unavailable in this context');
  const digest = await subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function extensionDescriptorError(message) {
  const e = new Error(message);
  e.name = 'ExtensionDescriptorError';
  e.code = 'extension_descriptor_invalid';
  return e;
}

function extensionResolutionError(message) {
  const e = new Error(message);
  e.name = 'ExtensionResolutionError';
  e.code = 'extension_resolution_failed';
  return e;
}

function extensionRequireString(value, field, descriptorId) {
  if (typeof value !== 'string' || !value.trim()) {
    throw extensionDescriptorError(descriptorId + ': "' + field + '" must be a non-empty string');
  }
  return value;
}

function extensionRequireId(value, kind) {
  if (typeof value !== 'string' || !EXTENSION_ID_PATTERN.test(value)) {
    throw extensionDescriptorError(kind + ' id must match ' + EXTENSION_ID_PATTERN + ': ' + String(value));
  }
  return value;
}

function extensionNormalizeStringList(value, field, descriptorId) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw extensionDescriptorError(descriptorId + ': "' + field + '" must be an array of ids');
  }
  const out = [];
  for (const v of value) {
    if (typeof v !== 'string' || !EXTENSION_ID_PATTERN.test(v)) {
      throw extensionDescriptorError(descriptorId + ': "' + field + '" entries must be valid ids, got ' + String(v));
    }
    if (!out.includes(v)) out.push(v); // duplicate refs normalize/dedupe
  }
  return out;
}

// ---------- Plugin descriptor ----------
// v1 runtime binding metadata: what the plugin provides to its runtime.
// provides values are arrays of strings; python plugins declare the
// module names their payload installs and that a smoke `import` will
// verify BEFORE the runtime reports READY (no lazy-install-on-import).
const PLUGIN_RUNTIMES = ['python', 'javascript', 'wasm'];

// Plugin v1 authority is ALWAYS "none". A plugin is local code running
// inside the existing execution substrate; network, browser credentials,
// DOM, API keys, arbitrary parent RPC and MCP authority stay outside the
// plugin model (MCP is the authority layer, and Capability enable never
// auto-authorizes anything).
const PLUGIN_V1_AUTHORITY = 'none';

function validatePluginDescriptor(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw extensionDescriptorError('plugin descriptor must be an object');
  }
  const id = extensionRequireId(raw.id, 'plugin');
  extensionRequireString(raw.version, 'version', 'plugin ' + id);
  if (!PLUGIN_RUNTIMES.includes(raw.runtime)) {
    throw extensionDescriptorError('plugin ' + id + ': unsupported runtime ' + String(raw.runtime)
      + ' (supported: ' + PLUGIN_RUNTIMES.join(', ') + ')');
  }
  // THE v1 authority constraint. Reject anything else outright.
  if (raw.authority !== PLUGIN_V1_AUTHORITY) {
    throw extensionDescriptorError('plugin ' + id + ': v1 plugin authority must be "none", got '
      + JSON.stringify(raw.authority === undefined ? null : raw.authority));
  }
  let provides = raw.provides;
  if (provides === undefined || provides === null) provides = {};
  if (typeof provides !== 'object' || Array.isArray(provides)) {
    throw extensionDescriptorError('plugin ' + id + ': "provides" must be an object of string arrays');
  }
  const providesOut = {};
  for (const key of Object.keys(provides)) {
    const list = provides[key];
    if (!Array.isArray(list) || list.some((v) => typeof v !== 'string' || !v)) {
      throw extensionDescriptorError('plugin ' + id + ': provides.' + key + ' must be an array of non-empty strings');
    }
    providesOut[key] = list.slice();
  }
  if (raw.runtime === 'python') {
    if (!Array.isArray(providesOut.pythonImports)) {
      throw extensionDescriptorError('plugin ' + id + ': python plugins must declare provides.pythonImports (array of module names)');
    }
    for (const name of providesOut.pythonImports) {
      if (!EXTENSION_PY_MODULE_PATTERN.test(name)) {
        throw extensionDescriptorError('plugin ' + id + ': invalid python module name in provides.pythonImports: ' + name);
      }
    }
  }
  return {
    kind: 'plugin',
    id: id,
    version: raw.version,
    displayName: typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName : id,
    description: typeof raw.description === 'string' ? raw.description : '',
    runtime: raw.runtime,
    authority: PLUGIN_V1_AUTHORITY,
    provides: providesOut,
  };
}

// ---------- Skill descriptor (SkillDefinition) ----------
// A SkillDefinition is the publisher's immutable METADATA template — and
// nothing else. The default source Markdown lives in the SkillSourceStore
// (keyed by skillId + version), never inline on the descriptor, and the
// runtime instance path is DERIVED (capabilityId + skillId), never stored.
// Inline source fields are rejected LOUDLY: a definition that smuggles its
// body would blur the definition/instance boundary this module exists to
// keep exact.
const SKILL_DEFINITION_FORBIDDEN_FIELDS = ['body', 'content', 'markdown', 'inlineSource', 'path'];

function validateSkillDescriptor(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw extensionDescriptorError('skill descriptor must be an object');
  }
  const id = extensionRequireId(raw.id, 'skill');
  extensionRequireString(raw.version, 'version', 'skill ' + id);
  const description = extensionRequireString(raw.description, 'description', 'skill ' + id);
  for (const field of SKILL_DEFINITION_FORBIDDEN_FIELDS) {
    if (raw[field] !== undefined) {
      throw extensionDescriptorError('skill ' + id + ': "' + field + '" is not allowed on a SkillDefinition'
        + ' (definitions are metadata only; the default source belongs to the SkillSourceStore'
        + ' and instance paths are derived from capabilityId + skillId)');
    }
  }
  return {
    kind: 'skill',
    id: id,
    version: raw.version,
    displayName: typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName : id,
    description: description,
  };
}

// ---------- SkillSourceStore ----------
// Trusted DEFAULT source of every SkillDefinition: (skillId, version) ->
// immutable UTF-8 Markdown. Deliberately separate from the descriptor
// registry (metadata) and from the durable instances (capability-private
// working copies). The production store stays EMPTY until real product
// skills exist; tests/e2e inject synthetic sources. A future production
// catalog feeds this store from build-time bundled sources — never from a
// runtime HTTP fetch.
class SkillSourceStore {
  constructor() {
    this._sources = new Map(); // skillId -> { version, bytes, text }
  }

  define(skillId, version, source) {
    extensionRequireId(skillId, 'skill');
    extensionRequireString(version, 'version', 'skill source ' + skillId);
    if (typeof source !== 'string') {
      throw extensionDescriptorError('skill source ' + skillId + ' must be UTF-8 text');
    }
    const bytes = new TextEncoder().encode(source);
    if (bytes.byteLength > SKILL_INSTANCE_MAX_BYTES) {
      throw extensionDescriptorError('skill source ' + skillId + ' is ' + bytes.byteLength
        + ' bytes, over the ' + SKILL_INSTANCE_MAX_BYTES + '-byte skill source limit');
    }
    // bytes stay un-frozen (typed arrays cannot be frozen with elements);
    // sourceOf hands out a copy so callers can never alias the store.
    this._sources.set(skillId, { version: version, bytes: bytes, text: source });
  }

  has(skillId, version) {
    const s = this._sources.get(skillId);
    return !!s && s.version === version;
  }

  // Returns { version, bytes (a copy), text } or null.
  sourceOf(skillId, version) {
    const s = this._sources.get(skillId);
    if (!s || s.version !== version) return null;
    return { version: s.version, bytes: s.bytes.slice(), text: s.text };
  }

  remove(skillId) { this._sources.delete(skillId); }
}

// ---------- MCP requirement descriptor ----------
// V1 carries the requirement REFERENCE: id + display metadata. C3
// phase-2 (§3.2) adds three OPTIONAL endpoint fields — url, auth,
// credential — that make a server connectable. They are all-or-nothing:
// all three present is a connectable server, all three absent is a
// legacy entry (§3.5, state unavailable/no-endpoint downstream), a
// partial set is a descriptor fault. Everything else about the shape
// stays exactly as before. There is still NO connector, no transport,
// no OAuth and no credential storage here — `credential` is a NAME
// reference into the declaring capability's credentials (validated
// against the capability by validateMcpBinding), never a value.
const MCP_URL_MAX_LENGTH = 2048;

// The three endpoint fields, validated per C3 phase-2 §3.2. Returns
// { url, auth, credential } when declared, null for a legacy entry.
// Throws ExtensionDescriptorError naming the offending field.
function validateMcpEndpointFields(raw, id) {
  const at = 'mcp ' + id;
  const present = ['url', 'auth', 'credential'].filter((f) => raw[f] !== undefined);
  if (present.length === 0) return null;
  if (present.length < 3) {
    const missing = ['url', 'auth', 'credential'].filter((f) => !present.includes(f));
    throw extensionDescriptorError(at + ': "url", "auth" and "credential" are declared together'
      + ' (all three make the server connectable, none keeps it a legacy entry); missing: '
      + missing.map((f) => '"' + f + '"').join(', '));
  }
  // auth: this version accepts exactly "bearer". Declaring "oauth" (or
  // anything else) fails loudly at validation so an author sees WHY the
  // package is refused, not a silent downgrade.
  if (raw.auth !== 'bearer') {
    throw extensionDescriptorError(at + ': "auth" must be "bearer" (this version supports bearer only), got '
      + JSON.stringify(raw.auth === undefined ? null : raw.auth));
  }
  if (typeof raw.credential !== 'string' || !CREDENTIAL_NAME_PATTERN.test(raw.credential)) {
    throw extensionDescriptorError(at + ': "credential" must match ' + CREDENTIAL_NAME_PATTERN
      + ', got ' + JSON.stringify(raw.credential === undefined ? null : raw.credential));
  }
  const rawUrl = raw.url;
  if (typeof rawUrl !== 'string' || !rawUrl) {
    throw extensionDescriptorError(at + ': "url" must be a non-empty string, got '
      + JSON.stringify(rawUrl === undefined ? null : rawUrl));
  }
  if (rawUrl.length > MCP_URL_MAX_LENGTH) {
    throw extensionDescriptorError(at + ': "url" is ' + rawUrl.length
      + ' characters, over the ' + MCP_URL_MAX_LENGTH + '-character limit');
  }
  let parsed = null;
  try { parsed = new URL(rawUrl); } catch (e) { parsed = null; }
  // Query and fragment are refused outright: some providers accept tokens
  // in the query string, and such an address must never enter a package.
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password
    || parsed.search || parsed.hash) {
    throw extensionDescriptorError(at + ': "url" must be an https URL without userinfo, query or fragment, got '
      + JSON.stringify(rawUrl));
  }
  // Canonical form ONLY: host lowercase, no default port, no dot segments,
  // non-empty path — so every address has exactly one spelling and the
  // connection record's "as confirmed" comparison is plain string equality.
  if (parsed.href !== rawUrl) {
    throw extensionDescriptorError(at + ': "url" must be written in its canonical form (new URL(raw).href === raw,'
      + ' e.g. "https://mcp.acme.example/" not "https://mcp.acme.example"), got ' + JSON.stringify(rawUrl));
  }
  if (!hostIsPublicDnsName(parsed.hostname)) {
    throw extensionDescriptorError(at + ': "url" host ' + JSON.stringify(parsed.hostname)
      + ' is not a public DNS name (MCP servers are reached only at public hosts)');
  }
  const pathname = parsed.pathname;
  if (!pathname.startsWith('/') || pathname.includes('..') || pathname.includes('//')
    || pathname.includes('%')) {
    throw extensionDescriptorError(at + ': "url" pathname must start with "/" and contain none of "..", "//", "%", got '
      + JSON.stringify(pathname));
  }
  return { url: rawUrl, auth: raw.auth, credential: raw.credential };
}

function validateMcpDescriptor(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw extensionDescriptorError('mcp descriptor must be an object');
  }
  const id = extensionRequireId(raw.id, 'mcp');
  const descriptor = {
    kind: 'mcp',
    id: id,
    displayName: typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName : id,
    description: typeof raw.description === 'string' ? raw.description : '',
  };
  // Endpoint fields are appended LAST and only when declared: a legacy
  // descriptor normalizes to exactly the four baseline keys, so old
  // packages keep byte-identical locks (C3 phase-2 §3.5).
  const endpoint = validateMcpEndpointFields(raw, id);
  if (endpoint) {
    descriptor.url = endpoint.url;
    descriptor.auth = endpoint.auth;
    descriptor.credential = endpoint.credential;
  }
  return descriptor;
}

// C3 phase-2 §3.3: the binding rules between a connectable MCP descriptor
// and the capability that declares it. mcp/capability are VALIDATED
// descriptors (products of validateMcpDescriptor / validateCapabilityDescriptor).
//   - a legacy descriptor (no endpoint fields) returns null: no binding to check;
//   - otherwise every rule must hold, and a violation throws
//     ExtensionDescriptorError whose `mcpBindingRule` names the rule
//     ('credential-reference' | 'bearer-scheme' | 'endpoint-coverage') so a
//     consumer can map it to its own diagnostic codes.
// Pure data in — no registry, no state, no manager access.
function validateMcpBinding(mcp, capability) {
  if (!mcp || typeof mcp !== 'object' || mcp.url === undefined) return null;
  const cap = capability || {};
  const id = mcp.id;
  const declared = Array.isArray(cap.credentials)
    ? cap.credentials.find((c) => c && c.name === mcp.credential) : null;
  if (!declared) {
    const e = extensionDescriptorError('mcp ' + id + ': credential "' + String(mcp.credential)
      + '" is not declared by capability ' + String(cap.id || '(unknown)')
      + ' (a package server may only reference a credential of its own capability)');
    e.mcpBindingRule = 'credential-reference';
    throw e;
  }
  // Bearer form ONLY: the Authorization header with the Bearer scheme.
  // An x-api-key binding or a binding without a scheme cannot carry an
  // MCP bearer token.
  if (declared.header !== 'authorization' || declared.scheme !== 'Bearer') {
    const e = extensionDescriptorError('mcp ' + id + ': credential "' + declared.name
      + '" must be a bearer binding (header "authorization", scheme "Bearer") to secure an MCP server, got header '
      + JSON.stringify(declared.header === undefined ? null : declared.header) + ', scheme '
      + JSON.stringify(declared.scheme === undefined ? null : declared.scheme));
    e.mcpBindingRule = 'bearer-scheme';
    throw e;
  }
  // The binding's origin + pathPrefix must COVER the server url: same
  // origin, and the url path inside the prefix. This is where the token
  // may travel — nowhere else.
  let parsed = null;
  try { parsed = new URL(mcp.url); } catch (e2) { parsed = null; }
  const covered = !!parsed && parsed.origin === declared.origin
    && typeof declared.pathPrefix === 'string' && parsed.pathname.startsWith(declared.pathPrefix);
  if (!covered) {
    const e = extensionDescriptorError('mcp ' + id + ': credential "' + declared.name
      + '" binding (origin ' + JSON.stringify(declared.origin === undefined ? null : declared.origin)
      + ', pathPrefix ' + JSON.stringify(declared.pathPrefix === undefined ? null : declared.pathPrefix)
      + ') does not cover the server url ' + JSON.stringify(mcp.url));
    e.mcpBindingRule = 'endpoint-coverage';
    throw e;
  }
  return null;
}

// ---------- credential binding descriptor (C3) ----------
// A credential BINDING is routing metadata only: WHAT the task may name
// (name / label / description) and WHERE an authorized bearer string may
// be sent (origin / pathPrefix / header / scheme). It never carries a
// secret value — the value itself stays in the Product-side credential
// store, outside the TaskEnvironment entirely.
const CREDENTIAL_NAME_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const CREDENTIAL_HEADER_PATTERN = /^[A-Za-z0-9-]+$/;
// Host names that can never receive credentials. Stricter than the
// relay's SSRF classifier ON PURPOSE: credentials only ever travel to
// public DNS names, so loopback names and the private DNS suffixes of
// home/office networks are rejected at descriptor validation.
const CREDENTIAL_FORBIDDEN_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];

// Public-DNS host judgment, shared by credential origins (C3) and MCP
// server urls (C3 phase-2 §3.2) — ONE judgment, two callers, so the two
// surfaces can never drift apart. Loopback names, IP literals and the
// private DNS suffixes of home/office networks are never public.
function hostIsPublicDnsName(host) {
  const isIPv4 = /^[0-9.]+$/.test(host) && host.indexOf('.') !== -1;
  const isIPv6 = host.charAt(0) === '[' || host.indexOf(':') !== -1;
  const forbiddenSuffix = CREDENTIAL_FORBIDDEN_HOST_SUFFIXES.some((s) => host.endsWith(s));
  return !(isIPv4 || isIPv6 || host === 'localhost' || host.endsWith('.') || forbiddenSuffix
    || host.indexOf('.') === -1);
}
// Credential connection state vocabulary (C3 §3.2). Default is
// needs-connection: a registered credential binding is not a connection.
const CREDENTIAL_STATES = Object.freeze(['connected', 'needs-connection', 'needs-reconfirm']);
const CREDENTIAL_DEFAULT_STATE = 'needs-connection';
const CREDENTIAL_FIELDS = Object.freeze(['name', 'label', 'description', 'origin', 'pathPrefix', 'header', 'scheme', 'prompt']);

// ---------- credential prompts ----------
// OPTIONAL copy a package may ship for the two connection moments the
// Product renders: `firstConnect` (the credential was never connected)
// and `credentialRejected` (the service refused the connected value).
// Copy ONLY — where the value travels, the permission scope, the save
// option, the confirm button and every OAuth address stay Locus-controlled
// and are never read from here. Every field is optional and length-
// capped plain text (code points; description and helpText may wrap with
// LF); an absent field falls back to the existing label / description and
// the generic UI copy. Prompts are NOT part of the binding: a prompt edit
// never trips credentialBindingChanged (a copy upgrade keeps the user's
// connection), and a credential without `prompt` normalizes to exactly the
// legacy seven keys so old packages keep byte-identical descriptors.
const CREDENTIAL_PROMPT_SCENARIOS = Object.freeze(['firstConnect', 'credentialRejected']);
const CREDENTIAL_PROMPT_FIELD_LIMITS = Object.freeze({ title: 80, description: 500, inputLabel: 80, helpText: 600 });
const CREDENTIAL_PROMPT_MULTILINE = Object.freeze(['description', 'helpText']);
const CONTROL_CHARS_SINGLE_LINE = /[\u0000-\u001f\u007f]/;
const CONTROL_CHARS_MULTILINE = /[\u0000-\u0009\u000b-\u001f\u007f]/; // LF allowed

// Validate + normalize the optional `prompt` object. Returns a frozen
// { scenario: { field } } carrying ONLY the declared, non-empty scenarios,
// or undefined when nothing usable was declared.
function validateCredentialPrompt(raw, at) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw extensionDescriptorError(at + ': "prompt" must be an object when present, got '
      + JSON.stringify(raw === null ? null : Array.isArray(raw) ? 'array' : typeof raw));
  }
  for (const key of Object.keys(raw)) {
    if (!CREDENTIAL_PROMPT_SCENARIOS.includes(key)) {
      throw extensionDescriptorError(at + ': "prompt" has unknown scenario "' + key
        + '" (supported: ' + CREDENTIAL_PROMPT_SCENARIOS.join(', ') + ')');
    }
  }
  const out = {};
  for (const scenario of CREDENTIAL_PROMPT_SCENARIOS) {
    const scene = raw[scenario];
    if (scene === undefined || scene === null) continue;
    if (typeof scene !== 'object' || Array.isArray(scene)) {
      throw extensionDescriptorError(at + ': "prompt.' + scenario + '" must be an object when present, got '
        + JSON.stringify(scene === null ? null : Array.isArray(scene) ? 'array' : typeof scene));
    }
    for (const key of Object.keys(scene)) {
      if (!Object.prototype.hasOwnProperty.call(CREDENTIAL_PROMPT_FIELD_LIMITS, key)) {
        throw extensionDescriptorError(at + ': "prompt.' + scenario + '" has unknown field "' + key
          + '" (supported: ' + Object.keys(CREDENTIAL_PROMPT_FIELD_LIMITS).join(', ') + ')');
      }
    }
    const fields = {};
    for (const field of Object.keys(CREDENTIAL_PROMPT_FIELD_LIMITS)) {
      const value = scene[field];
      if (value === undefined) continue;
      const where = '"prompt.' + scenario + '.' + field + '"';
      const limit = CREDENTIAL_PROMPT_FIELD_LIMITS[field];
      if (typeof value !== 'string') {
        throw extensionDescriptorError(at + ': ' + where + ' must be a string when present, got '
          + JSON.stringify(value === null ? null : typeof value));
      }
      const length = Array.from(value).length;
      if (length > limit) {
        throw extensionDescriptorError(at + ': ' + where + ' is ' + length + ' characters, over the '
          + limit + '-character limit');
      }
      if (!value.trim()) {
        throw extensionDescriptorError(at + ': ' + where + ' must not be blank (omit it to use the default copy)');
      }
      const control = CREDENTIAL_PROMPT_MULTILINE.includes(field)
        ? CONTROL_CHARS_MULTILINE : CONTROL_CHARS_SINGLE_LINE;
      const hit = control.exec(value);
      if (hit) {
        const cp = hit[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
        throw extensionDescriptorError(at + ': ' + where + ' must be plain text'
          + (CREDENTIAL_PROMPT_MULTILINE.includes(field) ? ' (line breaks allowed, no other control characters)' : ' (no control characters)')
          + ', found U+' + cp);
      }
      fields[field] = value;
    }
    if (Object.keys(fields).length) out[scenario] = Object.freeze(fields);
  }
  return Object.keys(out).length ? Object.freeze(out) : undefined;
}

// Validate + normalize ONE credential binding of a capability descriptor.
// Errors name the capability id, the credential index and the field.
function validateCredentialBinding(raw, capabilityId, index) {
  const at = 'capability ' + capabilityId + ': credentials[' + index + ']';
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw extensionDescriptorError(at + ' must be an object');
  }
  for (const key of Object.keys(raw)) {
    if (!CREDENTIAL_FIELDS.includes(key)) {
      throw extensionDescriptorError(at + ': unknown credential field "' + key + '"');
    }
  }
  const name = raw.name;
  if (typeof name !== 'string' || !CREDENTIAL_NAME_PATTERN.test(name)) {
    throw extensionDescriptorError(at + ': "name" must match ' + CREDENTIAL_NAME_PATTERN + ', got '
      + JSON.stringify(name === undefined ? null : name));
  }
  if (typeof raw.label !== 'string' || !raw.label.trim()) {
    throw extensionDescriptorError(at + ': "label" must be a non-empty string, got '
      + JSON.stringify(raw.label === undefined ? null : raw.label));
  }
  if (raw.description !== undefined && raw.description !== null && typeof raw.description !== 'string') {
    throw extensionDescriptorError(at + ': "description" must be a string when present, got '
      + JSON.stringify(raw.description));
  }
  // origin: an https URL string that is EXACTLY an origin — the
  // url.origin round-trip rejects any path, query, fragment, userinfo and
  // non-default port — pointing at a public DNS host name.
  let url = null;
  try { url = new URL(raw.origin); } catch (e) { url = null; }
  if (!url || url.protocol !== 'https:' || url.origin !== raw.origin) {
    throw extensionDescriptorError(at + ': "origin" must be an https origin string (no path, query, fragment or userinfo), got '
      + JSON.stringify(raw.origin === undefined ? null : raw.origin));
  }
  const host = url.hostname;
  // A trailing dot round-trips through url.origin verbatim (WHATWG keeps
  // the DNS root hint), but bindings compare origins EXACTLY — accepting
  // "https://api.example.com." would fork a second binding beside the
  // dot-less one. Rejected even for otherwise-public names.
  if (!hostIsPublicDnsName(host)) {
    throw extensionDescriptorError(at + ': "origin" host ' + JSON.stringify(host)
      + ' is not a public DNS name (credentials are sent only to public hosts)');
  }
  const pathPrefix = raw.pathPrefix;
  if (typeof pathPrefix !== 'string' || !pathPrefix.startsWith('/') || !pathPrefix.endsWith('/')
    || pathPrefix.includes('..') || pathPrefix.includes('//')
    || pathPrefix.includes('%') || pathPrefix.includes('?') || pathPrefix.includes('#')) {
    throw extensionDescriptorError(at + ': "pathPrefix" must start and end with "/" and contain none of "..", "//", "%", "?", "#", got '
      + JSON.stringify(pathPrefix === undefined ? null : pathPrefix));
  }
  const header = raw.header;
  const headerLower = typeof header === 'string' ? header.toLowerCase() : null;
  const headerOk = headerLower !== null && headerLower !== ''
    && (headerLower === 'authorization' || headerLower === 'x-api-key'
      || (headerLower.startsWith('x-') && CREDENTIAL_HEADER_PATTERN.test(header)
        && !headerLower.startsWith('x-forwarded-') && headerLower !== 'x-real-ip'));
  if (!headerOk) {
    throw extensionDescriptorError(at + ': "header" must be "authorization", "x-api-key" or a custom "x-" name of [A-Za-z0-9-] (never "x-forwarded-*" or "x-real-ip"), got '
      + JSON.stringify(header === undefined ? null : header));
  }
  if (raw.scheme !== undefined && raw.scheme !== 'Bearer') {
    throw extensionDescriptorError(at + ': "scheme" (when present) must be exactly "Bearer", got '
      + JSON.stringify(raw.scheme));
  }
  const prompt = validateCredentialPrompt(raw.prompt, at);
  // `prompt` is appended LAST and only when declared: a credential without
  // it normalizes to exactly the legacy seven keys (old packages keep
  // byte-identical descriptors and locks).
  const normalized = {
    name: name,
    label: raw.label,
    description: typeof raw.description === 'string' ? raw.description : '',
    origin: raw.origin,
    pathPrefix: pathPrefix,
    header: headerLower,
    scheme: raw.scheme === undefined ? null : raw.scheme,
  };
  if (prompt !== undefined) normalized.prompt = prompt;
  return Object.freeze(normalized);
}

// ---------- Capability descriptor ----------
function validateCapabilityDescriptor(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw extensionDescriptorError('capability descriptor must be an object');
  }
  const id = extensionRequireId(raw.id, 'capability');
  extensionRequireString(raw.version, 'version', 'capability ' + id);
  const displayName = extensionRequireString(raw.displayName, 'displayName', 'capability ' + id);
  const description = extensionRequireString(raw.description, 'description', 'capability ' + id);
  let credentialsRaw = raw.credentials;
  if (credentialsRaw === undefined || credentialsRaw === null) credentialsRaw = [];
  if (!Array.isArray(credentialsRaw)) {
    throw extensionDescriptorError('capability ' + id + ': "credentials" must be an array');
  }
  const credentials = [];
  const names = new Set();
  for (let i = 0; i < credentialsRaw.length; i++) {
    const credential = validateCredentialBinding(credentialsRaw[i], id, i);
    if (names.has(credential.name)) {
      throw extensionDescriptorError('capability ' + id + ': duplicate credential name "' + credential.name + '" in credentials[' + i + ']');
    }
    names.add(credential.name);
    credentials.push(credential);
  }
  return {
    kind: 'capability',
    id: id,
    version: raw.version,
    displayName: displayName,
    description: description,
    plugins: extensionNormalizeStringList(raw.plugins, 'plugins', 'capability ' + id),
    skills: extensionNormalizeStringList(raw.skills, 'skills', 'capability ' + id),
    mcps: extensionNormalizeStringList(raw.mcps, 'mcps', 'capability ' + id),
    credentials: Object.freeze(credentials),
  };
}

// ---------- catalog-set validation (load time, fail loudly) ----------
// One manager owns ONE validated catalog set. Structural problems (dup
// ids, bad fields, capability -> missing local component) throw here so
// a broken trusted catalog can never half-load. MCP ids are free-form
// requirement references (valid strings only) — external authorities do
// not need to exist locally to be nameable.
function validateCatalogSet(catalogs) {
  const c = catalogs || {};
  const plugins = new Map();
  const skills = new Map();
  const mcps = new Map();
  const capabilities = new Map();
  // credential name -> capability id (C3: credential names are unique
  // ACROSS capabilities — they are the user-facing connection keys).
  const credentialOwners = new Map();
  const list = (v, kind) => (v === undefined || v === null ? [] : v);
  for (const raw of list(c.plugins, 'plugins')) {
    const p = validatePluginDescriptor(raw);
    if (plugins.has(p.id)) throw extensionDescriptorError('duplicate plugin id in catalog: ' + p.id);
    plugins.set(p.id, p);
  }
  for (const raw of list(c.skills, 'skills')) {
    const s = validateSkillDescriptor(raw);
    if (skills.has(s.id)) throw extensionDescriptorError('duplicate skill id in catalog: ' + s.id);
    skills.set(s.id, s);
  }
  for (const raw of list(c.mcps, 'mcps')) {
    const m = validateMcpDescriptor(raw);
    if (mcps.has(m.id)) throw extensionDescriptorError('duplicate mcp id in catalog: ' + m.id);
    mcps.set(m.id, m);
  }
  for (const raw of list(c.capabilities, 'capabilities')) {
    const cap = validateCapabilityDescriptor(raw);
    if (capabilities.has(cap.id)) throw extensionDescriptorError('duplicate capability id in catalog: ' + cap.id);
    for (const ref of cap.plugins) {
      if (!plugins.has(ref)) {
        throw extensionDescriptorError('capability ' + cap.id + ' references unknown plugin: ' + ref);
      }
    }
    for (const ref of cap.skills) {
      if (!skills.has(ref)) {
        throw extensionDescriptorError('capability ' + cap.id + ' references unknown skill: ' + ref);
      }
    }
    for (const credential of cap.credentials) {
      const owner = credentialOwners.get(credential.name);
      if (owner !== undefined) {
        throw extensionDescriptorError('credential name "' + credential.name + '" is declared by both capability ' + owner + ' and capability ' + cap.id);
      }
      credentialOwners.set(credential.name, cap.id);
    }
    // C3 phase-2 §3.3: a capability that references a LOCAL connectable
    // mcp descriptor must satisfy the binding rules against its own
    // credentials. References to non-local ids stay free-form (external
    // authorities are nameable without existing locally).
    for (const ref of cap.mcps) {
      const m = mcps.get(ref);
      if (m) validateMcpBinding(m, cap);
    }
    capabilities.set(cap.id, cap);
  }
  return { capabilities: capabilities, plugins: plugins, skills: skills, mcps: mcps, credentialOwners: credentialOwners };
}

// ---------- production catalogs ----------
// EMPTY by design: no capability ships without a real product decision.
// Tests and e2e inject synthetic catalogs via the manager constructor —
// never by mutating these (frozen) arrays.
const CAPABILITY_CATALOG = Object.freeze([]);
const PLUGIN_CATALOG = Object.freeze([]);
const SKILL_CATALOG = Object.freeze([]);
const MCP_CATALOG = Object.freeze([]);

// ---------- capability / MCP state vocabulary ----------
const CAPABILITY_STATES = Object.freeze(['disabled', 'needs-connection', 'ready', 'error']);
const MCP_STATES = Object.freeze(['connected', 'needs-connection', 'unavailable']);

// Structural validation of one prepared payload (trusted harness data,
// but wheel metadata is load-bearing for the runtime install step).
// A payload carries EXACTLY ONE verified wheel — metadata only: the bytes
// stay in the manager's artifact registry, they never travel in the
// payload. Source-text (files) payloads are rejected (D10 §6: plugins
// install only from capability packages, never from synthesized text).
function validatePluginPayload(plugin, payload) {
  if (!payload || typeof payload !== 'object') {
    throw extensionResolutionError('plugin ' + plugin.id + ': runtime provider returned no payload');
  }
  const imports = payload.imports;
  if (!Array.isArray(imports) || imports.some((n) => !EXTENSION_PY_MODULE_PATTERN.test(String(n)))) {
    throw extensionResolutionError('plugin ' + plugin.id + ': payload.imports must be an array of module names');
  }
  if (payload.files !== undefined) {
    throw extensionResolutionError('plugin ' + plugin.id + ': source-text payloads are no longer supported (wheel artifacts only)');
  }
  if (payload.wheels === undefined) {
    throw extensionResolutionError('plugin ' + plugin.id + ': payload must carry exactly one wheel');
  }
  const w = payload.wheels;
  if (!Array.isArray(w) || w.length !== 1 || !w[0] || typeof w[0] !== 'object') {
    throw extensionResolutionError('plugin ' + plugin.id + ': payload.wheels must hold exactly one wheel');
  }
  const m = w[0];
  if (typeof m.filename !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.whl$/.test(m.filename)
    || m.format !== 'python-wheel' || !Number.isInteger(m.size) || m.size < 0
    || typeof m.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.sha256)) {
    throw extensionResolutionError('plugin ' + plugin.id + ': invalid wheel metadata');
  }
  if (m.bytes !== undefined) {
    throw extensionResolutionError('plugin ' + plugin.id + ': wheel bytes never travel in the payload');
  }
  return { wheels: [{ filename: m.filename, format: m.format, size: m.size, sha256: m.sha256 }], imports: imports.map(String) };
}

// Stable identity of the python-side extension set (which plugin
// payloads a booted Python worker already contains). The harness uses it
// to decide whether the interpreter must be rebuilt for the NEXT task.
function pythonExtensionKeyOf(plugins) {
  const py = (plugins || []).filter((p) => p.runtime === 'python')
    .map((p) => {
      const w = p.payload && Array.isArray(p.payload.wheels) && p.payload.wheels[0];
      return p.id + '@' + p.version + (w ? '#' + w.sha256 : '');
    }).sort();
  return py.length ? py.join('|') : null;
}

// C3: did a credential's BINDING change between two versions of its
// descriptor? origin, pathPrefix, header (case-insensitively) and scheme
// decide; label/description edits alone keep the user's connection. The
// Product flips a connected credential to 'needs-reconfirm' when this
// returns true during a package version replacement. Pure data in,
// boolean out — no validation, no manager access.
function credentialBindingChanged(oldCredential, newCredential) {
  const a = oldCredential || {};
  const b = newCredential || {};
  const header = (c) => (typeof c.header === 'string' ? c.header.toLowerCase() : null);
  return a.origin !== b.origin
    || a.pathPrefix !== b.pathPrefix
    || header(a) !== header(b)
    || a.scheme !== b.scheme;
}

// ------------------------------------------------------------
//  CapabilityManager
//
//  new CapabilityManager({ catalogs, sources, instances })
//
//  Catalogs are validated LOUDLY at construction. Production passes the
//  (empty) frozen catalogs, an EMPTY SkillSourceStore and the durable
//  SkillInstanceStorage; tests inject synthetic sets. Enabled-state is
//  page-session only (no persistence — reload resets to default), but a
//  capability's materialized skill INSTANCES are durable: re-enabling
//  finds the install marker and reuses the user's customized copies.
//  ------------------------------------------------------------
class CapabilityManager {
  constructor(opts) {
    const o = opts || {};
    const catalogs = validateCatalogSet(o.catalogs ? o.catalogs : {});
    this._capabilities = catalogs.capabilities;
    this._plugins = catalogs.plugins;
    this._skills = catalogs.skills;
    this._mcps = catalogs.mcps;
    // credential name -> owning capability id (C3 catalog fact), and
    // credential name -> connection state. Every registered credential
    // starts needs-connection: a declared binding is not a connection.
    this._initCredentials(catalogs);
    // C3: credential-state change observer — the manager's first change
    // notification surface. ApprovalController observer style: one
    // constructor-injected callback, best-effort (a throwing observer is
    // contained, it never breaks the mutation).
    //   onChange({ capabilityId, name, state, previousState })
    this._onCredentialChange = typeof o.onChange === 'function' ? o.onChange : null;
    // capabilityId -> { state, error, plugins: Map(id -> {descriptor,payload}),
    //                   skills: Map(id -> descriptor),
    //                   skillPresence: Map(skillId -> bool),
    //                   mcps: Set(id) }
    this._enabled = new Map();
    // mcpId -> 'connected' | 'needs-connection' | 'unavailable'
    // Default for a referenced requirement is needs-connection: a
    // capability may be installed locally while its external authority
    // is not connected. Only an EXPLICIT connection decision flips it.
    this._mcpStates = new Map();
    // Immutable default sources for the catalog's SkillDefinitions.
    // Metadata (this._skills) and source bytes are separate concepts.
    this.skillSources = o.sources instanceof SkillSourceStore ? o.sources : new SkillSourceStore();
    // Durable instance primitives arrive as the NARROW PORT the manager
    // actually calls (M2b): readBytes / writeBytes / removeDir / stat. The
    // durable Product storage implementation stays on the Product side;
    // null (or an incomplete port) means capabilities with skills fail
    // enable LOUDLY instead of pretending to materialize.
    const instances = o.instances || null;
    const portOk = !!instances && ['readBytes', 'writeBytes', 'removeDir', 'stat']
      .every((m) => typeof instances[m] === 'function');
    this.skillInstances = portOk ? instances : null;
    // Package registrations (docs/CAPABILITY-INSTALL.md §6): capabilityId ->
    // { plugins: [ids], skills: [ids], mcps: [ids] } — the components that
    // arrived with that package — and pluginId -> verified wheel artifact.
    this._packages = new Map();
    this._artifacts = new Map(); // pluginId -> { filename, format, size, sha256, bytes }
  }

  // ---- catalog view (UI / introspection) ----
  listCapabilities() {
    const out = [];
    for (const cap of this._capabilities.values()) {
      const entry = this._enabled.get(cap.id);
      const state = entry ? entry.state : 'disabled';
      out.push({
        id: cap.id,
        version: cap.version,
        displayName: cap.displayName,
        description: cap.description,
        state: state,
        error: entry && entry.error ? entry.error : null,
        enabled: !!entry,
        includes: {
          plugins: cap.plugins.length,
          skills: cap.skills.length,
          mcps: cap.mcps.length,
        },
        plugins: cap.plugins.map((id) => this._pluginSummary(id)),
        skills: cap.skills.map((id) => this._skillSummary(id)),
        // C3 phase-2 §10.3: the catalog view carries the endpoint fields
        // when the descriptor declares them (the Product captures a
        // version's OLD declarations from here at replacement time).
        mcps: cap.mcps.map((id) => {
          const m = this._mcps.get(id);
          const entry = {
            id: id,
            displayName: this._mcpDisplayName(id),
            state: this._mcpState(id),
          };
          if (m && m.url !== undefined) {
            entry.url = m.url;
            entry.auth = m.auth;
            entry.credential = m.credential;
          }
          return entry;
        }),
        // C3: credential BINDINGS are catalog facts visible in EVERY
        // state — the settings UI renders credentials + Connect on
        // disabled and failed capabilities too. Fresh objects each call
        // (same shape as the TaskEnvironment snapshot entries).
        credentials: cap.credentials.map((c) => {
          const entry = {
            name: c.name,
            label: c.label,
            description: c.description,
            origin: c.origin,
            pathPrefix: c.pathPrefix,
            header: c.header,
            scheme: c.scheme,
            state: this._credentialStates.get(c.name) || CREDENTIAL_DEFAULT_STATE,
          };
          // Credential prompts ride along ONLY when declared, so the
          // legacy entry shape is unchanged for old packages.
          if (c.prompt !== undefined) entry.prompt = c.prompt;
          return entry;
        }),
      });
    }
    return out;
  }

  isEnabled(capabilityId) { return this._enabled.has(capabilityId); }

  // TEST/E2E-ONLY catalog injection: validate the replacement set LOUDLY
  // first (a broken set leaves the current state untouched), then swap
  // catalogs — and, when provided, the synthetic source store — and reset
  // enabled-state — page-session semantics, so a reload resets to the
  // default anyway. Production code never calls this; the production
  // catalogs stay the frozen, empty arrays. sources: { [skillId]:
  // { version, source } }.
  replaceCatalogs(catalogs, sources) {
    const next = validateCatalogSet(catalogs || {});
    const store = new SkillSourceStore();
    if (sources && typeof sources === 'object') {
      for (const skillId of Object.keys(sources)) {
        const s = sources[skillId];
        if (!s || typeof s !== 'object') {
          throw extensionDescriptorError('synthetic skill source ' + skillId + ' must be { version, source }');
        }
        store.define(skillId, s.version, s.source);
      }
    }
    this._capabilities = next.capabilities;
    this._plugins = next.plugins;
    this._skills = next.skills;
    this._mcps = next.mcps;
    this._initCredentials(next);
    if (sources !== undefined) this.skillSources = store;
    this._enabled = new Map();
    this._mcpStates = new Map();
    this._packages = new Map();
    this._artifacts = new Map();
  }

  // C3: reset the credential name registry and the connection states from
  // a validated catalog set. Credential state is registration-scoped, not
  // enable-scoped: it survives enable/disable and dies with registration.
  _initCredentials(catalogs) {
    this._credentialOwners = catalogs.credentialOwners;
    this._credentialStates = new Map();
    for (const name of this._credentialOwners.keys()) {
      this._credentialStates.set(name, CREDENTIAL_DEFAULT_STATE);
    }
  }

  // Additive registration of ONE imported capability package
  // (docs/CAPABILITY-INSTALL.md §6). Validates everything before touching
  // any manager state; other capabilities' enabled state is untouched.
  //   pkg = {
  //     capability, plugins: [], skills: [], mcps: [],   // raw descriptors
  //     sources:   { [skillId]: { version, source } },   // default skill text
  //     artifacts: { [pluginId]: { filename, format, size, sha256, bytes } },
  //   }
  // A package is self-contained: every plugin / skill the capability
  // references must arrive in the same package. A component id that is
  // already registered must be IDENTICAL (same descriptor, same artifact
  // sha256, same skill source) — otherwise the registration is refused.
  async registerPackage(pkg) {
    const p = pkg || {};
    const cap = validateCapabilityDescriptor(p.capability);
    if (this._capabilities.has(cap.id)) {
      throw extensionDescriptorError('capability already registered: ' + cap.id);
    }
    const byId = (list, validate, kind) => {
      const out = new Map();
      for (const raw of (list || [])) {
        const d = validate(raw);
        if (out.has(d.id)) throw extensionDescriptorError('duplicate ' + kind + ' id in package ' + cap.id + ': ' + d.id);
        out.set(d.id, d);
      }
      return out;
    };
    const plugins = byId(p.plugins, validatePluginDescriptor, 'plugin');
    const skills = byId(p.skills, validateSkillDescriptor, 'skill');
    const mcps = byId(p.mcps, validateMcpDescriptor, 'mcp');
    for (const ref of cap.plugins) {
      if (!plugins.has(ref)) throw extensionDescriptorError('package ' + cap.id + ' does not ship referenced plugin: ' + ref);
    }
    for (const ref of cap.skills) {
      if (!skills.has(ref)) throw extensionDescriptorError('package ' + cap.id + ' does not ship referenced skill: ' + ref);
    }
    const sources = p.sources && typeof p.sources === 'object' ? p.sources : {};
    for (const [id, d] of skills) {
      const s = sources[id];
      if (!s || typeof s !== 'object' || s.version !== d.version || typeof s.source !== 'string') {
        throw extensionDescriptorError('package ' + cap.id + ': skill ' + id + ' needs a default source { version: "' + d.version + '", source }');
      }
    }
    const artifactsIn = p.artifacts && typeof p.artifacts === 'object' ? p.artifacts : {};
    const artifacts = new Map();
    for (const [id, d] of plugins) {
      const a = artifactsIn[id];
      if (d.runtime !== 'python') {
        throw extensionDescriptorError('package ' + cap.id + ': plugin ' + id + ' runtime ' + d.runtime + ' is not installable from a package');
      }
      if (!a || typeof a !== 'object') throw extensionDescriptorError('package ' + cap.id + ': plugin ' + id + ' has no wheel artifact');
      if (typeof a.filename !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.whl$/.test(a.filename)) {
        throw extensionDescriptorError('package ' + cap.id + ': plugin ' + id + ' artifact filename must be a plain .whl basename');
      }
      if (a.format !== 'python-wheel') throw extensionDescriptorError('package ' + cap.id + ': plugin ' + id + ' artifact format must be "python-wheel"');
      if (!(a.bytes instanceof Uint8Array) || !Number.isInteger(a.size) || a.bytes.byteLength !== a.size) {
        throw extensionDescriptorError('package ' + cap.id + ': plugin ' + id + ' artifact bytes do not match the declared size');
      }
      if (typeof a.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(a.sha256) || (await sha256Hex(a.bytes)) !== a.sha256) {
        throw extensionDescriptorError('package ' + cap.id + ': plugin ' + id + ' artifact sha256 does not match its bytes');
      }
      artifacts.set(id, { filename: a.filename, format: a.format, size: a.size, sha256: a.sha256, bytes: new Uint8Array(a.bytes) });
    }
    // Conflicts with already-registered components.
    const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
    for (const [id, d] of plugins) {
      if (this._plugins.has(id) && (!same(this._plugins.get(id), d)
        || !this._artifacts.has(id) || this._artifacts.get(id).sha256 !== artifacts.get(id).sha256)) {
        throw extensionDescriptorError('package ' + cap.id + ': plugin ' + id + ' conflicts with an already registered plugin of the same id');
      }
    }
    for (const [id, d] of skills) {
      if (this._skills.has(id)) {
        const existing = this.skillSources.sourceOf(id, d.version);
        if (!same(this._skills.get(id), d) || !existing || existing.text !== sources[id].source) {
          throw extensionDescriptorError('package ' + cap.id + ': skill ' + id + ' conflicts with an already registered skill of the same id');
        }
      }
    }
    for (const [id, d] of mcps) {
      if (this._mcps.has(id) && !same(this._mcps.get(id), d)) {
        throw extensionDescriptorError('package ' + cap.id + ': mcp ' + id + ' conflicts with an already registered mcp of the same id');
      }
    }
    // C3 phase-2 §3.3: every connectable server the package ships must
    // satisfy the binding rules against the package's own credentials
    // (declared by this capability, bearer form, binding covers the url).
    // Legacy entries pass through untouched.
    for (const [id, d] of mcps) {
      validateMcpBinding(d, cap);
    }
    // C3: credential names are unique ACROSS capabilities — a package may
    // not register a credential name another capability already owns.
    for (const credential of cap.credentials) {
      const owner = this._credentialOwners.get(credential.name);
      if (owner !== undefined) {
        throw extensionDescriptorError('credential name "' + credential.name + '" is declared by both capability ' + owner + ' and capability ' + cap.id);
      }
    }
    // Validate skill sources BEFORE committing (define() enforces the size bound).
    const probe = new SkillSourceStore();
    for (const [id, d] of skills) probe.define(id, d.version, sources[id].source);
    // Commit.
    for (const [id, d] of plugins) { this._plugins.set(id, d); this._artifacts.set(id, artifacts.get(id)); }
    for (const [id, d] of skills) { this._skills.set(id, d); this.skillSources.define(id, d.version, sources[id].source); }
    for (const [id, d] of mcps) this._mcps.set(id, d);
    this._capabilities.set(cap.id, cap);
    for (const credential of cap.credentials) {
      this._credentialOwners.set(credential.name, cap.id);
      this._credentialStates.set(credential.name, CREDENTIAL_DEFAULT_STATE);
    }
    this._packages.set(cap.id, { plugins: [...plugins.keys()], skills: [...skills.keys()], mcps: [...mcps.keys()] });
  }

  // Remove a package registration. keepInstances: true (uninstall and
  // version replacement) drops the enabled entry WITHOUT deleting the
  // capability's skill instance directory; false behaves like disable()
  // first. Components still referenced by another capability stay.
  async unregisterPackage(capabilityId, opts) {
    const owned = this._packages.get(capabilityId);
    if (!owned) throw extensionResolutionError('not a registered package: ' + String(capabilityId));
    const cap = this._capabilities.get(capabilityId);
    const keep = !!(opts && opts.keepInstances);
    if (this._enabled.has(capabilityId)) {
      if (keep) this._enabled.delete(capabilityId);
      else await this.disable(capabilityId);
    }
    this._capabilities.delete(capabilityId);
    this._packages.delete(capabilityId);
    // C3: unregistering releases the capability's credential names and
    // their connection states (credential state is registration-scoped).
    for (const credential of cap.credentials) {
      if (this._credentialOwners.get(credential.name) === capabilityId) {
        this._credentialOwners.delete(credential.name);
        this._credentialStates.delete(credential.name);
      }
    }
    const stillUsed = (field, id) => [...this._capabilities.values()].some((c) => c[field].includes(id));
    for (const id of owned.plugins) {
      if (!stillUsed('plugins', id)) { this._plugins.delete(id); this._artifacts.delete(id); }
    }
    for (const id of owned.skills) {
      if (!stillUsed('skills', id)) { this._skills.delete(id); this.skillSources.remove(id); }
    }
    for (const id of owned.mcps) {
      if (!stillUsed('mcps', id)) { this._mcps.delete(id); this._mcpStates.delete(id); }
    }
  }

  isPackage(capabilityId) { return this._packages.has(capabilityId); }

  capabilityState(capabilityId) {
    const entry = this._enabled.get(capabilityId);
    return entry ? entry.state : 'disabled';
  }

  _pluginSummary(id) {
    const p = this._plugins.get(id);
    return p ? { id: p.id, displayName: p.displayName, runtime: p.runtime, authority: p.authority } : { id: id, displayName: id, missing: true };
  }

  _skillSummary(id) {
    const s = this._skills.get(id);
    return s ? { id: s.id, displayName: s.displayName, version: s.version } : { id: id, displayName: id, missing: true };
  }

  _mcpDisplayName(id) {
    const m = this._mcps.get(id);
    return m ? m.displayName : id;
  }

  _mcpState(id) {
    return this._mcpStates.get(id) || 'needs-connection';
  }

  // ---- MCP connection state (the future connector's only write path) ----
  setMcpState(mcpId, state) {
    if (!MCP_STATES.includes(state)) {
      throw extensionResolutionError('invalid MCP state: ' + String(state));
    }
    this._mcpStates.set(mcpId, state);
    // Capabilities referencing this authority recompute immediately —
    // but any TaskEnvironment already built stays frozen at its old
    // state by construction.
    for (const [capId, entry] of this._enabled) {
      if (entry.state !== 'error' && this._capabilities.get(capId).mcps.includes(mcpId)) {
        entry.state = this._computeState(entry);
      }
    }
    return this._mcpState(mcpId);
  }

  _computeState(entry) {
    for (const mcpId of entry.mcps) {
      if (this._mcpState(mcpId) !== 'connected') return 'needs-connection';
    }
    return 'ready';
  }

  // ---- credential connection state (C3 §3.2) ----
  // Credential state is REGISTRATION-scoped: it is created at catalog
  // load / registerPackage (default needs-connection) and deleted at
  // unregisterPackage. Enable/disable NEVER touches it — connecting an
  // authority is orthogonal to composing with it.
  setCredentialState(name, state) {
    if (!this._credentialStates.has(name)) {
      throw extensionResolutionError('unknown credential: ' + String(name));
    }
    if (!CREDENTIAL_STATES.includes(state)) {
      throw extensionResolutionError('invalid credential state: ' + String(state)
        + ' (supported: ' + CREDENTIAL_STATES.join(', ') + ')');
    }
    const previous = this._credentialStates.get(name);
    if (previous === state) return state; // no change, no notification
    this._credentialStates.set(name, state);
    const capabilityId = this._credentialOwners.get(name);
    if (this._onCredentialChange) {
      try {
        this._onCredentialChange({ capabilityId: capabilityId, name: name, state: state, previousState: previous });
      } catch (error) {
        try {
          console.error('CapabilityManager: credential-state observer threw (contained):', error);
        } catch (ignored) {}
      }
    }
    return state;
  }

  // The connection state of one registered credential (default when only
  // the catalog fact exists). Unknown names throw — callers read states
  // of credentials they resolved through a descriptor.
  credentialState(name) {
    if (!this._credentialStates.has(name)) {
      throw extensionResolutionError('unknown credential: ' + String(name));
    }
    return this._credentialStates.get(name);
  }

  // ---- enable ----
  // 1. validate + resolve plugins (wheel-only, D10 §6: every plugin must
  //    have a verified wheel artifact registered with its package)
  // 2. resolve skills (definitions) + materialize capability-private
  //    durable instances (reuse a compatible install, else build one)
  // 3. collect MCP requirements
  // 4. dedupe by id (Map semantics — shared components stay shared;
  //    skill INSTANCES are per-capability and never deduped)
  // 5. compute state (error > needs-connection > ready)
  // Local resolution failure (e.g. a python plugin whose verified wheel
  // artifact is not registered, or a skill materialization fault)
  // does NOT throw: the capability is recorded with state "error" and
  // contributes nothing to task environments. Unknown ids and invalid
  // state transitions throw.
  async enable(capabilityId) {
    const cap = this._capabilities.get(capabilityId);
    if (!cap) throw extensionResolutionError('unknown capability: ' + String(capabilityId));
    if (this._enabled.has(capabilityId)) return this._enabled.get(capabilityId).state;

    const entry = {
      state: 'error', error: null, plugins: new Map(), skills: new Map(),
      skillPresence: new Map(), mcps: new Set(cap.mcps),
    };
    this._enabled.set(capabilityId, entry); // reserve first: recompute paths see it

    let failure = null;
    for (const pluginId of cap.plugins) {
      const descriptor = this._plugins.get(pluginId);
      const artifact = this._artifacts.get(pluginId);
      if (!artifact) {
        failure = 'plugin ' + pluginId + ': no verified wheel artifact is registered (plugins install only from capability packages)';
        break;
      }
      // Package plugin: the verified wheel registered with the package.
      // Metadata only — the bytes stay in this._artifacts (§6).
      entry.plugins.set(pluginId, {
        descriptor: descriptor,
        payload: validatePluginPayload(descriptor, {
          wheels: [{ filename: artifact.filename, format: artifact.format, size: artifact.size, sha256: artifact.sha256 }],
          imports: descriptor.provides.pythonImports.slice(),
        }),
      });
    }
    if (!failure) {
      for (const skillId of cap.skills) {
        entry.skills.set(skillId, this._skills.get(skillId));
      }
      if (cap.skills.length) {
        failure = await this._materializeSkills(cap, entry);
      }
    }

    if (failure) {
      entry.state = 'error';
      entry.error = failure;
    } else {
      await this._refreshPresence(cap.id);
      entry.state = this._computeState(entry);
    }
    return entry.state;
  }

  // ---- durable skill instance materialization ----
  // A capability owns /home/locus/.skills/<capabilityId>/ exclusively.
  //   marker present + compatible (capabilityVersion + per-skill source
  //   version/hash) -> REUSE the existing instances untouched (user edits
  //   and deliberate deletions survive re-enables and page reloads);
  //   marker present + INCOMPATIBLE -> state error, never auto-overwrite;
  //   marker absent -> incomplete/first install: clean any leftovers,
  //   write every default, verify, write the marker LAST; any failure
  //   rolls the whole first install back so no half-installed state
  //   can ever "look enabled".
  async _materializeSkills(cap, entry) {
    if (!this.skillInstances) {
      return 'capability ' + cap.id + ': skill instance storage is unavailable';
    }
    const storage = this.skillInstances;
    const plans = [];
    for (const skillId of cap.skills) {
      const def = entry.skills.get(skillId);
      const source = this.skillSources.sourceOf(skillId, def.version);
      if (!source) {
        return 'skill ' + skillId + ': no default source in the skill source store for version ' + def.version;
      }
      const hash = await sha256Hex(source.bytes);
      plans.push({ skillId: skillId, version: def.version, bytes: source.bytes, hash: hash });
    }
    const markerRel = cap.id + '/' + SKILL_INSTANCE_MARKER;

    let marker = null;
    try {
      marker = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await storage.readBytes(markerRel)));
    } catch (e) {
      if (!e || e.name !== 'NotFoundError') marker = null; // corrupt/unreadable marker = incomplete install
    }
    if (marker && typeof marker === 'object') {
      const compatible = marker.capabilityId === cap.id
        && marker.capabilityVersion === cap.version
        && Array.isArray(marker.skills)
        && marker.skills.length === plans.length
        && plans.every((p) => marker.skills.some((m) => m
          && m.id === p.skillId && m.sourceVersion === p.version && m.sourceHash === p.hash));
      if (compatible) return null; // REUSE: the user's instances stay exactly as they are
      if (marker.capabilityId === cap.id && Array.isArray(marker.skills)) {
        return this._upgradeSkillInstances(cap, plans, marker, markerRel);
      }
      return 'capability ' + cap.id + ': installed skill instances do not match the current catalog'
        + ' (installed capability version ' + JSON.stringify(marker.capabilityVersion || null) + ')'
        + '; remove and re-add the capability to reset its guidance';
    }

    // FIRST INSTALL (or recovery from an incomplete one): rollback on any
    // failure — nothing partially written survives as "installed".
    try {
      await storage.removeDir(cap.id); // clear incomplete leftovers (no-op when absent)
      for (const p of plans) {
        await storage.writeBytes(cap.id + '/' + p.skillId + '.skill', p.bytes);
      }
      for (const p of plans) {
        const back = await storage.readBytes(cap.id + '/' + p.skillId + '.skill');
        if ((await sha256Hex(back)) !== p.hash) {
          throw new Error('verification failed for ' + skillInstancePath(cap.id, p.skillId));
        }
      }
      await storage.writeBytes(markerRel, new TextEncoder().encode(skillInstanceMarkerPayload(cap, plans)));
    } catch (e) {
      try { await storage.removeDir(cap.id); } catch (ignored) { /* best-effort rollback */ }
      return 'capability ' + cap.id + ': skill materialization failed: ' + (e && e.message ? e.message : String(e));
    }
    return null;
  }

  // Version upgrade of an installed capability (docs/CAPABILITY-INSTALL.md
  // §6.3). For every skill of the NEW version:
  //   in old marker, file present, file hash == old sourceHash (unmodified)
  //       -> overwrite with the new default
  //   in old marker, file present, hash differs (user customized) -> keep
  //   in old marker, file absent (user deleted it)                -> keep absent
  //   not in old marker (new skill), file absent                 -> write default
  //   not in old marker, file present                            -> keep (never overwrite user content)
  // Skills only in the old marker are left on disk as orphans. The marker
  // is rewritten LAST with the new version's source hashes. On failure the
  // overwritten files are restored and the old marker stays.
  async _upgradeSkillInstances(cap, plans, marker, markerRel) {
    const storage = this.skillInstances;
    const old = new Map();
    for (const m of marker.skills) if (m && typeof m.id === 'string') old.set(m.id, m);
    const overwritten = []; // { rel, previous }
    const written = [];     // { rel, hash }
    try {
      for (const p of plans) {
        const rel = cap.id + '/' + p.skillId + '.skill';
        let current = null;
        try { current = await storage.readBytes(rel); } catch (e) {
          if (!e || e.name !== 'NotFoundError') throw e;
          current = null;
        }
        const prev = old.get(p.skillId);
        if (prev) {
          if (current === null) continue;
          if ((await sha256Hex(current)) !== prev.sourceHash) continue;
          if (prev.sourceHash === p.hash) continue;
          overwritten.push({ rel: rel, previous: current });
        } else if (current !== null) {
          continue;
        }
        await storage.writeBytes(rel, p.bytes);
        written.push({ rel: rel, hash: p.hash });
      }
      for (const w of written) {
        if ((await sha256Hex(await storage.readBytes(w.rel))) !== w.hash) {
          throw new Error('verification failed for ' + SKILL_INSTANCE_ROOT + '/' + w.rel);
        }
      }
      await storage.writeBytes(markerRel, new TextEncoder().encode(skillInstanceMarkerPayload(cap, plans)));
    } catch (e) {
      for (const o of overwritten.reverse()) {
        try { await storage.writeBytes(o.rel, o.previous); } catch (ignored) { /* best-effort restore */ }
      }
      return 'capability ' + cap.id + ': skill instance upgrade failed: ' + (e && e.message ? e.message : String(e));
    }
    return null;
  }

  // Re-observe which skill instances currently exist (user deletions and
  // recreations change durability behind the manager's back). Called at
  // enable and before every TaskEnvironment build; presence affects the
  // system-prompt index only — never the frozen instance identity.
  async refreshSkillPresence() {
    for (const capId of this._enabled.keys()) {
      await this._refreshPresence(capId);
    }
  }

  async _refreshPresence(capId) {
    const entry = this._enabled.get(capId);
    if (!entry || !entry.skills.size) return;
    const storage = this.skillInstances;
    for (const skillId of entry.skills.keys()) {
      let present = false;
      if (storage) {
        try { present = (await storage.stat(capId + '/' + skillId + '.skill')).kind === 'file'; } catch (e) { present = false; }
      }
      entry.skillPresence.set(skillId, present);
    }
  }

  // ---- disable (= REMOVE, the reset boundary) ----
  // The user explicitly removing a capability deletes its ENTIRE private
  // skill instance directory — customizations included — then releases
  // the component references. Re-adding rematerializes from the immutable
  // definitions: this IS the v1 "restore defaults" path. Idempotent for
  // unknown/disabled ids. A failed cleanup leaves the capability ENABLED
  // and throws: the UI must never claim "Removed" when the destructive
  // deletion did not happen.
  async disable(capabilityId) {
    if (!this._capabilities.has(capabilityId)) {
      throw extensionResolutionError('unknown capability: ' + String(capabilityId));
    }
    const entry = this._enabled.get(capabilityId);
    if (!entry) return; // a UI toggle can race a reload
    if (entry.skills.size && this.skillInstances) {
      try {
        await this.skillInstances.removeDir(capabilityId);
      } catch (e) {
        throw extensionResolutionError('capability ' + capabilityId
          + ' was NOT removed: deleting its skill instances failed: '
          + (e && e.message ? e.message : String(e)));
      }
    }
    this._enabled.delete(capabilityId);
  }

  // ------------------------------------------------------------
  //  TaskEnvironment — THE immutable per-task snapshot.
  //
  //  Deeply frozen plain data: capabilities (with resolved state),
  //  plugins (safe descriptors + prepared payloads), skill INSTANCES
  //  (one entry per enabled capability × declared skill — the SAME
  //  SkillDefinition referenced by two capabilities yields TWO entries
  //  with two independent paths; never deduped, never a body), mcps
  //  (requirement states). Built ONCE per task start by the harness;
  //  mutations afterwards are invisible to it. pythonExtensionKey
  //  identifies the python plugin payload set so the harness can rebuild
  //  the interpreter when the NEXT task needs a different set.
  //
  //  The snapshot freezes instance IDENTITY (capabilityId + skillId +
  //  path), not file content: an approved in-task mutation changes the
  //  file, never this object; the NEXT build re-observes `present`.
  //  ------------------------------------------------------------
  buildTaskEnvironment() {
    const capabilities = [];
    const plugins = new Map();
    const skills = [];
    const mcps = new Map();
    for (const [capId, entry] of this._enabled) {
      const cap = this._capabilities.get(capId);
      // C3: credential BINDINGS are catalog facts (safe routing metadata,
      // never secret values) — every snapshot capability carries them with
      // their current connection state, error-state capabilities included.
      const credentials = this._freeze(cap.credentials.map((c) => {
        const entry = {
          name: c.name,
          label: c.label,
          description: c.description,
          origin: c.origin,
          pathPrefix: c.pathPrefix,
          header: c.header,
          scheme: c.scheme,
          state: this._credentialStates.get(c.name) || CREDENTIAL_DEFAULT_STATE,
        };
        if (c.prompt !== undefined) entry.prompt = c.prompt;
        return entry;
      }));
      if (entry.state === 'error') {
        // A capability whose local resolution failed contributes nothing
        // but its (honest) error record.
        capabilities.push(this._freeze({
          id: cap.id, version: cap.version, displayName: cap.displayName,
          description: cap.description, state: entry.state, error: entry.error,
          pluginIds: [], skillIds: [], mcpIds: [], skillPaths: [],
          includes: { plugins: 0, skills: 0, mcps: 0 },
          credentials: credentials,
        }));
        continue;
      }
      const pluginIds = [];
      for (const [pluginId, resolved] of entry.plugins) {
        if (!plugins.has(pluginId)) plugins.set(pluginId, resolved);
        pluginIds.push(pluginId);
      }
      const skillIds = [];
      const skillPaths = [];
      for (const [skillId, descriptor] of entry.skills) {
        // One instance entry per capability × skill — paths are
        // capability-private, so shared definitions stay separate rows.
        const path = skillInstancePath(capId, skillId);
        const present = entry.skillPresence.get(skillId) === true;
        skills.push(this._freeze({
          capabilityId: capId,
          skillId: skillId,
          version: descriptor.version,
          displayName: descriptor.displayName,
          description: descriptor.description,
          path: path,
          present: present,
        }));
        skillIds.push(skillId);
        if (present) skillPaths.push(path);
      }
      const mcpIds = [];
      for (const mcpId of entry.mcps) {
        if (!mcps.has(mcpId)) mcps.set(mcpId, this._mcpState(mcpId));
        mcpIds.push(mcpId);
      }
      capabilities.push(this._freeze({
        id: cap.id, version: cap.version, displayName: cap.displayName,
        description: cap.description, state: entry.state, error: null,
        pluginIds: pluginIds, skillIds: skillIds, mcpIds: mcpIds,
        skillPaths: skillPaths,
        includes: { plugins: pluginIds.length, skills: skillIds.length, mcps: mcpIds.length },
        credentials: credentials,
      }));
    }
    const pluginList = [];
    for (const [pluginId, resolved] of plugins) {
      pluginList.push(this._freeze({
        id: pluginId,
        version: resolved.descriptor.version,
        displayName: resolved.descriptor.displayName,
        runtime: resolved.descriptor.runtime,
        authority: resolved.descriptor.authority,
        provides: this._freeze(Object.assign({}, resolved.descriptor.provides)),
        payload: this._freeze({
          wheels: resolved.payload.wheels.map((w) => ({ filename: w.filename, format: w.format, size: w.size, sha256: w.sha256 })),
          imports: resolved.payload.imports.slice(),
        }),
      }));
    }
    const mcpList = [];
    for (const [mcpId, state] of mcps) {
      // C3 phase-2 §10.2: the snapshot entries carry the endpoint fields
      // when the descriptor declares them (routing metadata only — never
      // values); legacy entries keep the exact baseline shape.
      const m = this._mcps.get(mcpId);
      const entry = { id: mcpId, displayName: this._mcpDisplayName(mcpId) };
      if (m && m.url !== undefined) {
        entry.url = m.url;
        entry.auth = m.auth;
        entry.credential = m.credential;
      }
      entry.state = state;
      mcpList.push(this._freeze(entry));
    }
    const pythonPlugins = pluginList.filter((p) => p.runtime === 'python');
    return this._freeze({
      generatedAt: new Date().toISOString(),
      capabilities: capabilities,
      plugins: pluginList,
      skills: skills,
      mcps: mcpList,
      pythonExtensionKey: pythonExtensionKeyOf(pluginList),
    });
  }

  // Deep-freeze helper: every nested array/object of the snapshot is
  // frozen; mutation attempts from any consumer are silent no-ops
  // (strict mode throws) — the snapshot stays exactly what the task
  // started with.
  _freeze(value) {
    if (ArrayBuffer.isView(value)) return value; // typed arrays with elements cannot be frozen
    if (Array.isArray(value)) {
      value.forEach((v) => this._freeze(v));
      return Object.freeze(value);
    }
    if (value && typeof value === 'object') {
      for (const k of Object.keys(value)) this._freeze(value[k]);
      return Object.freeze(value);
    }
    return value;
  }

  // ---- python extension payload for the worker bootstrap ----
  // Modules from ALL enabled python plugins, deduped by plugin id —
  // the exact set a freshly booted Python worker installs BEFORE READY
  // (no lazy-install-on-import, ever).
  pythonExtensionPayload(env) {
    const source = env || this.buildTaskEnvironment();
    const modules = [];
    for (const p of source.plugins) {
      if (p.runtime !== 'python') continue;
      const artifact = this._artifacts.get(p.id);
      if (!artifact || artifact.sha256 !== p.payload.wheels[0].sha256) {
        throw extensionResolutionError('plugin ' + p.id + ': wheel bytes for ' + p.payload.wheels[0].sha256 + ' are not registered');
      }
      modules.push(this._freeze({
        pluginId: p.id,
        wheels: [{ filename: artifact.filename, format: artifact.format, size: artifact.size, sha256: artifact.sha256, bytes: artifact.bytes.slice() }],
        imports: p.payload.imports.slice(),
      }));
    }
    return this._freeze({ key: source.pythonExtensionKey, modules: modules });
  }

  // ---- per-task mount SPECS (M2b: pure data, no VFS providers) ----
  // The introspection mounts for the task fork of the VirtualWorkspace:
  //   PLUGINS_VFS_ROOT/<plugin-id>/plugin.json   (safe introspection)
  //   CAPABILITIES_VFS_ROOT/<cap-id>/capability.json (safe introspection)
  // The composition core returns pure SPEC objects ({ path, name, files,
  // authority }) — constructing the read-only providers is the PRODUCT
  // adapter's job (productTaskVfsMounts in src/extensions.js over the
  // Runtime's StaticFileWorkspace), so this Harness-owned file depends on
  // no VFS class. Skill instances are NOT mounted here: they live as
  // durable, capability-private files under /home/locus/.skills, exposed
  // to the task through the approval-guarded SkillInstanceWorkspace
  // (store.js mounts it on the fork when the environment carries skills).
  // Introspection JSON carries safe metadata only — never payload bytes,
  // credentials or internal object references. An empty environment
  // yields NO specs (the production VFS stays exactly as before).
  taskVfsMountSpecs(env) {
    const source = env || this.buildTaskEnvironment();
    const specs = [];
    if (source.plugins.length) {
      const files = {};
      for (const p of source.plugins) {
        files[p.id + '/plugin.json'] = JSON.stringify({
          id: p.id, version: p.version, runtime: p.runtime,
          authority: p.authority, provides: p.provides,
        }, null, 2) + '\n';
      }
      specs.push({ path: PLUGINS_VFS_ROOT, name: 'locus-plugins', files: files, authority: 'system-read-only' });
    }
    if (source.capabilities.length) {
      const files = {};
      for (const c of source.capabilities) {
        files[c.id + '/capability.json'] = JSON.stringify({
          id: c.id, version: c.version, displayName: c.displayName,
          description: c.description, plugins: c.pluginIds,
          skills: c.skillPaths, mcps: c.mcpIds, state: c.state,
        }, null, 2) + '\n';
      }
      specs.push({ path: CAPABILITIES_VFS_ROOT, name: 'locus-capabilities', files: files, authority: 'system-read-only' });
    }
    return specs;
  }
}

// EXTENSION_ID_PATTERN / EXTENSION_PY_MODULE_PATTERN and
// SKILL_INSTANCE_MAX_BYTES are contract data the Product adapter files
// (extensions.js, capability-package.js) consumed through the classic
// lexical chain — they surface through the public entry for exactly
// that M3c consumer (the identity patterns must stay EQUAL to the
// Runtime's own copies; see docs/EXTRACTION-PLAN.md).
export {
  CapabilityManager, SkillSourceStore, pythonExtensionKeyOf,
  validatePluginPayload, credentialBindingChanged, CREDENTIAL_STATES,
  CREDENTIAL_PROMPT_SCENARIOS, CREDENTIAL_PROMPT_FIELD_LIMITS,
  EXTENSION_ID_PATTERN, EXTENSION_PY_MODULE_PATTERN,
  CAPABILITY_CATALOG, PLUGIN_CATALOG, SKILL_CATALOG, MCP_CATALOG,
};
export {
  validatePluginDescriptor, validateSkillDescriptor, validateMcpDescriptor,
  validateMcpBinding,
  validateCapabilityDescriptor, validateCatalogSet,
  CAPABILITY_STATES, MCP_STATES, SKILL_INSTANCE_ROOT, skillInstancePath,
  SKILL_INSTANCE_MARKER, SKILL_INSTANCE_MAX_BYTES, PLUGIN_RUNTIMES, sha256Hex,
};
