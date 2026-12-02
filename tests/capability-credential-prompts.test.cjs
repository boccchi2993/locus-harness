// Credential prompts unit tests (node): the OPTIONAL `prompt` object on a
// capability credential — the two scenarios (firstConnect /
// credentialRejected), the four length-capped plain-text fields each, the
// fallback rule (absent → nothing projected), the legacy byte-identical
// descriptor for credentials without a prompt, the "copy is not binding"
// rule (credentialBindingChanged ignores prompt edits), and the
// listCapabilities / TaskEnvironment projection. The REAL
// src/extension-composition.js runs unchanged.
// Run: node tests/capability-credential-prompts.test.cjs

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS ' + name); }
  else { failed++; console.log('FAIL ' + name + (detail !== undefined ? ' | ' + JSON.stringify(detail).slice(0, 300) : '')); }
}

async function throwsWith(name, fn, needle) {
  try {
    await fn();
    check(name, false, 'did not throw');
  } catch (e) {
    const msg = (e && e.message) || String(e);
    check(name, !needle || msg.indexOf(needle) !== -1,
      needle ? ('threw without ' + JSON.stringify(needle) + ': ' + msg) : msg);
  }
}

(async () => {
  const {
    CapabilityManager, validateCapabilityDescriptor, credentialBindingChanged,
    CREDENTIAL_PROMPT_SCENARIOS, CREDENTIAL_PROMPT_FIELD_LIMITS,
  } = await import('../src/extension-composition.js');
  const { harnessCapabilities } = await import('../src/index.js');

  const cap = (id, credentials) => ({
    id: id, version: '1', displayName: 'Cap ' + id, description: 'd',
    plugins: [], skills: [], mcps: [],
    ...(credentials !== undefined ? { credentials } : {}),
  });
  const credential = (over) => Object.assign({
    name: 'GITHUB_TOKEN', label: 'GitHub token', origin: 'https://api.githubcopilot.com',
    pathPrefix: '/mcp/', header: 'Authorization', scheme: 'Bearer',
  }, over || {});
  const bothPrompts = () => ({
    firstConnect: {
      title: 'Connect GitHub',
      description: 'Locus talks to GitHub through a token you create on GitHub.',
      inputLabel: 'Personal access token',
      helpText: 'Create one with read-only Pull requests and Contents permissions.',
    },
    credentialRejected: {
      title: 'GitHub rejected the token',
      description: 'The token is expired, revoked or lacks access.',
      inputLabel: 'New personal access token',
      helpText: 'Create a replacement with the same permissions.',
    },
  });
  const LEGACY_KEYS = ['name', 'label', 'description', 'origin', 'pathPrefix', 'header', 'scheme'];

  // ---------- CP1. a full prompt validates, normalizes and freezes ----------
  {
    const raw = credential({ prompt: bothPrompts() });
    const d = validateCapabilityDescriptor(cap('cap-a', [raw]));
    const c = d.credentials[0];
    check('CP1 prompt rides as the LAST key after the legacy seven',
      JSON.stringify(Object.keys(c)) === JSON.stringify(LEGACY_KEYS.concat(['prompt'])),
      Object.keys(c));
    check('CP1 both scenarios carried verbatim',
      c.prompt.firstConnect.title === 'Connect GitHub'
      && c.prompt.credentialRejected.title === 'GitHub rejected the token'
      && c.prompt.firstConnect.inputLabel === 'Personal access token'
      && c.prompt.credentialRejected.helpText === 'Create a replacement with the same permissions.');
    check('CP1 every scenario object and the prompt object are frozen',
      Object.isFrozen(c.prompt) && Object.isFrozen(c.prompt.firstConnect)
      && Object.isFrozen(c.prompt.credentialRejected));
    check('CP1 the normalized copy is detached from the raw input',
      c.prompt.firstConnect !== raw.prompt.firstConnect);
    raw.prompt.firstConnect.title = 'mutated after validation';
    check('CP1 a later mutation of the raw package object does not leak into the descriptor',
      c.prompt.firstConnect.title === 'Connect GitHub');
    check('CP1 scenario order is the declared order',
      JSON.stringify(Object.keys(c.prompt)) === JSON.stringify(['firstConnect', 'credentialRejected']));
  }

  // ---------- CP2. byte-identical legacy descriptor without a prompt ----------
  {
    const legacy = validateCapabilityDescriptor(cap('cap-a', [credential()])).credentials[0];
    check('CP2 a credential without prompt normalizes to exactly the legacy seven keys',
      JSON.stringify(Object.keys(legacy)) === JSON.stringify(LEGACY_KEYS), Object.keys(legacy));
    check('CP2 no prompt key is enumerated on a legacy credential',
      !Object.prototype.hasOwnProperty.call(legacy, 'prompt'));
    const explicitNull = validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: null })])).credentials[0];
    check('CP2 prompt: null is treated as absent (no key)',
      JSON.stringify(Object.keys(explicitNull)) === JSON.stringify(LEGACY_KEYS));
    const empty = validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: {} })])).credentials[0];
    check('CP2 prompt: {} is treated as absent (no key)',
      JSON.stringify(Object.keys(empty)) === JSON.stringify(LEGACY_KEYS));
    const nullScenes = validateCapabilityDescriptor(cap('cap-a', [credential({
      prompt: { firstConnect: null, credentialRejected: null },
    })])).credentials[0];
    check('CP2 both scenarios null is treated as absent (no key)',
      JSON.stringify(Object.keys(nullScenes)) === JSON.stringify(LEGACY_KEYS));
    const emptyScene = validateCapabilityDescriptor(cap('cap-a', [credential({
      prompt: { firstConnect: {} },
    })])).credentials[0];
    check('CP2 an empty scenario contributes nothing (no key)',
      JSON.stringify(Object.keys(emptyScene)) === JSON.stringify(LEGACY_KEYS));
  }

  // ---------- CP3. partial prompts: each scenario and each field is optional ----------
  {
    const onlyFirst = validateCapabilityDescriptor(cap('cap-a', [credential({
      prompt: { firstConnect: { title: 'Just a title' } },
    })])).credentials[0];
    check('CP3 one scenario with one field is enough',
      JSON.stringify(Object.keys(onlyFirst.prompt)) === '["firstConnect"]'
      && JSON.stringify(Object.keys(onlyFirst.prompt.firstConnect)) === '["title"]');
    const onlyRejected = validateCapabilityDescriptor(cap('cap-a', [credential({
      prompt: { credentialRejected: { title: 'Reconnect', helpText: 'Make a new one.' } },
    })])).credentials[0];
    check('CP3 credentialRejected alone is accepted and keeps the declared field order',
      JSON.stringify(Object.keys(onlyRejected.prompt)) === '["credentialRejected"]'
      && JSON.stringify(Object.keys(onlyRejected.prompt.credentialRejected)) === '["title","helpText"]',
      Object.keys(onlyRejected.prompt.credentialRejected));
    // The Product's fallback rule: a missing scenario/field is simply not
    // there — nothing is invented by the harness.
    check('CP3 absent fields are undefined, never fabricated strings',
      onlyFirst.prompt.credentialRejected === undefined
      && onlyFirst.prompt.firstConnect.description === undefined);
  }

  // ---------- CP4. structural rejections name the offending path ----------
  {
    const at = 'capability cap-a: credentials[0]';
    await throwsWith('CP4 prompt as a string is rejected',
      () => validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: 'Connect' })])),
      at + ': "prompt" must be an object');
    await throwsWith('CP4 prompt as an array is rejected',
      () => validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: [] })])),
      at + ': "prompt" must be an object');
    await throwsWith('CP4 an unknown scenario names the scenario and the supported list',
      () => validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: { reconnect: {} } })])),
      'unknown scenario "reconnect" (supported: firstConnect, credentialRejected)');
    await throwsWith('CP4 a scenario that is not an object names the scenario',
      () => validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: { firstConnect: 'x' } })])),
      '"prompt.firstConnect" must be an object');
    await throwsWith('CP4 an unknown field inside a scenario names the full path',
      () => validateCapabilityDescriptor(cap('cap-a', [credential({
        prompt: { firstConnect: { title: 'T', scopes: ['repo'] } },
      })])),
      '"prompt.firstConnect" has unknown field "scopes" (supported: title, description, inputLabel, helpText)');
    await throwsWith('CP4 a non-string field is rejected with its path and type',
      () => validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: { firstConnect: { title: 42 } } })])),
      '"prompt.firstConnect.title" must be a string when present, got "number"');
    await throwsWith('CP4 a null field is rejected (absent, not null, is the fallback)',
      () => validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: { firstConnect: { title: null } } })])),
      '"prompt.firstConnect.title" must be a string when present, got null');
    await throwsWith('CP4 a blank field is rejected and points at the omit rule',
      () => validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: { firstConnect: { helpText: '   ' } } })])),
      '"prompt.firstConnect.helpText" must not be blank (omit it to use the default copy)');
  }

  // ---------- CP5. length limits are code points, exact at the boundary ----------
  {
    check('CP5 the declared limits are the contract values',
      JSON.stringify(CREDENTIAL_PROMPT_FIELD_LIMITS) === JSON.stringify({ title: 80, description: 500, inputLabel: 80, helpText: 600 })
      && JSON.stringify(CREDENTIAL_PROMPT_SCENARIOS) === '["firstConnect","credentialRejected"]',
      CREDENTIAL_PROMPT_FIELD_LIMITS);
    for (const [field, limit] of Object.entries(CREDENTIAL_PROMPT_FIELD_LIMITS)) {
      const atLimit = 'x'.repeat(limit);
      const over = 'x'.repeat(limit + 1);
      const okDesc = validateCapabilityDescriptor(cap('cap-a', [credential({
        prompt: { firstConnect: { [field]: atLimit } },
      })]));
      check('CP5 ' + field + ' at exactly ' + limit + ' characters is accepted',
        okDesc.credentials[0].prompt.firstConnect[field].length === limit);
      await throwsWith('CP5 ' + field + ' at ' + (limit + 1) + ' characters is rejected with the limit named',
        () => validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: { firstConnect: { [field]: over } } })])),
        '"prompt.firstConnect.' + field + '" is ' + (limit + 1) + ' characters, over the ' + limit + '-character limit');
    }
    // CJK characters count as ONE code point each (surrogate pairs must not be double-counted).
    const cjk = validateCapabilityDescriptor(cap('cap-a', [credential({
      prompt: { firstConnect: { title: '标'.repeat(80) } },
    })]));
    check('CP5 80 CJK characters pass the 80-code-point title limit',
      cjk.credentials[0].prompt.firstConnect.title.length === 80);
    await throwsWith('CP5 81 CJK characters are rejected',
      () => validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: { firstConnect: { title: '标'.repeat(81) } } })])),
      'is 81 characters, over the 80-character limit');
    const emoji = validateCapabilityDescriptor(cap('cap-a', [credential({
      prompt: { firstConnect: { inputLabel: '🔑'.repeat(80) } },
    })]));
    check('CP5 80 astral characters (surrogate pairs) pass the 80-code-point limit',
      emoji.credentials[0].prompt.firstConnect.inputLabel.length === 160);
  }

  // ---------- CP6. plain text only: control characters ----------
  {
    await throwsWith('CP6 a line break in a title is rejected with the code point',
      () => validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: { firstConnect: { title: 'Two\nlines' } } })])),
      '"prompt.firstConnect.title" must be plain text (no control characters), found U+000A');
    await throwsWith('CP6 a tab in an inputLabel is rejected',
      () => validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: { firstConnect: { inputLabel: 'a\tb' } } })])),
      'found U+0009');
    await throwsWith('CP6 DEL in a description is rejected',
      () => validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: { firstConnect: { description: 'a\u007fb' } } })])),
      'found U+007F');
    await throwsWith('CP6 CR in helpText is rejected (LF is the only allowed break)',
      () => validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: { firstConnect: { helpText: 'a\rb' } } })])),
      'found U+000D');
    await throwsWith('CP6 a control char inside credentialRejected names that scenario',
      () => validateCapabilityDescriptor(cap('cap-a', [credential({ prompt: { credentialRejected: { title: 'a\u0000b' } } })])),
      '"prompt.credentialRejected.title" must be plain text');
    const wrapped = validateCapabilityDescriptor(cap('cap-a', [credential({
      prompt: {
        firstConnect: { description: 'Line one\nLine two', helpText: 'Step 1\nStep 2\nStep 3' },
        credentialRejected: { title: 'Single line only', inputLabel: 'Token' },
      },
    })])).credentials[0];
    check('CP6 description and helpText may wrap with LF and keep it verbatim',
      wrapped.prompt.firstConnect.description === 'Line one\nLine two'
      && wrapped.prompt.firstConnect.helpText.split('\n').length === 3);
  }

  // ---------- CP7. copy is NOT binding: a prompt edit keeps the connection ----------
  {
    const before = { origin: 'https://api.githubcopilot.com', pathPrefix: '/mcp/', header: 'authorization', scheme: 'Bearer' };
    const sameBindingNewCopy = Object.assign({}, before, { prompt: bothPrompts() });
    check('CP7 adding a prompt to an unchanged binding is not a binding change',
      credentialBindingChanged(before, sameBindingNewCopy) === false);
    check('CP7 rewriting the prompt on an unchanged binding is not a binding change',
      credentialBindingChanged(Object.assign({}, before, { prompt: { firstConnect: { title: 'v1' } } }),
        Object.assign({}, before, { prompt: { firstConnect: { title: 'v2' }, credentialRejected: { title: 'r' } } })) === false);
    check('CP7 removing the prompt is not a binding change',
      credentialBindingChanged(sameBindingNewCopy, before) === false);
    check('CP7 a changed pathPrefix IS a binding change (prompt irrelevant)',
      credentialBindingChanged(sameBindingNewCopy, Object.assign({}, before, { pathPrefix: '/mcp/x/', prompt: bothPrompts() })) === true);
    check('CP7 a changed origin IS a binding change',
      credentialBindingChanged(before, Object.assign({}, before, { origin: 'https://api.github.com' })) === true);
  }

  // ---------- CP8. projection: listCapabilities + TaskEnvironment ----------
  {
    const mgr = new CapabilityManager({
      catalogs: { capabilities: [
        cap('with-prompt', [credential({ name: 'TOKEN_A', prompt: bothPrompts() })]),
        cap('legacy', [credential({ name: 'TOKEN_B' })]),
      ] },
    });
    const listed = mgr.listCapabilities();
    const a = listed.find((c) => c.id === 'with-prompt').credentials[0];
    const b = listed.find((c) => c.id === 'legacy').credentials[0];
    check('CP8 listCapabilities carries prompt for a declaring credential',
      a.prompt && a.prompt.firstConnect.title === 'Connect GitHub'
      && a.prompt.credentialRejected.inputLabel === 'New personal access token');
    check('CP8 listCapabilities key order: the legacy keys, then state, then prompt',
      JSON.stringify(Object.keys(a)) === JSON.stringify(LEGACY_KEYS.concat(['state', 'prompt'])),
      Object.keys(a));
    check('CP8 listCapabilities legacy credential has no prompt key',
      !Object.prototype.hasOwnProperty.call(b, 'prompt')
      && JSON.stringify(Object.keys(b)) === JSON.stringify(LEGACY_KEYS.concat(['state'])));
    // A connection does not depend on the prompt: state flips as before.
    mgr.setCredentialState('TOKEN_A', 'connected');
    check('CP8 state changes leave the prompt untouched',
      mgr.listCapabilities().find((c) => c.id === 'with-prompt').credentials[0].state === 'connected'
      && mgr.listCapabilities().find((c) => c.id === 'with-prompt').credentials[0].prompt.firstConnect.title === 'Connect GitHub');
    await mgr.enable('with-prompt');
    await mgr.enable('legacy');
    const env = mgr.buildTaskEnvironment();
    const ea = env.capabilities.find((c) => c.id === 'with-prompt').credentials[0];
    const eb = env.capabilities.find((c) => c.id === 'legacy').credentials[0];
    check('CP8 TaskEnvironment carries the prompt, frozen',
      ea.prompt && ea.prompt.firstConnect.title === 'Connect GitHub' && Object.isFrozen(ea.prompt)
      && Object.isFrozen(ea.prompt.firstConnect));
    check('CP8 TaskEnvironment legacy credential has no prompt key',
      !Object.prototype.hasOwnProperty.call(eb, 'prompt'));
    const listedA = mgr.listCapabilities().find((c) => c.id === 'with-prompt').credentials[0];
    check('CP8 after enable listCapabilities credentials match the snapshot byte for byte (prompt included)',
      JSON.stringify(listedA) === JSON.stringify(ea));
  }

  // ---------- CP9. registerPackage + the public declaration ----------
  {
    const mgr = new CapabilityManager({});
    await mgr.registerPackage({
      capability: cap('pkg-with-prompt', [credential({ name: 'PKG_TOKEN', prompt: bothPrompts() })]),
      plugins: [], skills: [], mcps: [],
    });
    const listed = mgr.listCapabilities().find((c) => c.id === 'pkg-with-prompt').credentials[0];
    check('CP9 registerPackage keeps the prompt on the listed credential',
      listed.prompt && listed.prompt.credentialRejected.title === 'GitHub rejected the token');
    // The listed entry is the validated descriptor plus `state` (inserted
    // before prompt): re-validating the same package yields byte-identical
    // routing metadata — no drift between registration and later reads.
    const revalidated = validateCapabilityDescriptor(cap('pkg-with-prompt', [credential({ name: 'PKG_TOKEN', prompt: bothPrompts() })]));
    const listedMetadata = {};
    for (const key of Object.keys(listed)) if (key !== 'state') listedMetadata[key] = listed[key];
    check('CP9 re-validating the same package yields the same bytes (minus the live state)',
      JSON.stringify(revalidated.credentials[0]) === JSON.stringify(listedMetadata));
    const declaration = harnessCapabilities();
    check('CP9 harnessCapabilities declares credentialPrompts',
      declaration.capabilities.credentialPrompts === true);
    check('CP9 the companion credential declarations stay in place',
      declaration.capabilities.capabilityCredentials === true && declaration.capabilities.capabilityMcp === true);
  }

  console.log('---');
  console.log(failed ? failed + ' check(s) FAILED' : 'all ' + passed + ' credential-prompt checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error((e && e.stack) || e); process.exit(1); });
