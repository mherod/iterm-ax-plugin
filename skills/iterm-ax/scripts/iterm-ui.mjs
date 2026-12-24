// Opt-in accessibility diagnostics. Capture-local references describe one snapshot
// and are never selectors or authorization for an input operation.
const reasons = new Set([
  'result-limit',
  'depth-limit',
  'visited-limit',
  'deadline',
  'redacted-subtree',
  'capability-limit',
  'field-limit',
  'operation-limit',
  'ax-read-error',
]);
const redactions = new Set(['secure-content', 'unreadable-content']);
const omissions = new Set(['terminal-content', 'aggregate-content']);
const nodeFields = new Set(['role', 'subrole', 'id', 'label', 'value']);
const identityFields = new Set(['role', 'title']);
const axErrorNames = new Map([
  [-25200, 'failure'],
  [-25201, 'illegal-argument'],
  [-25202, 'invalid-ui-element'],
  [-25204, 'cannot-complete'],
  [-25205, 'attribute-unsupported'],
  [-25206, 'action-unsupported'],
  [-25208, 'not-implemented'],
  [-25211, 'api-disabled'],
  [-25212, 'no-value'],
]);

function requireUI(condition, message) {
  if (!condition) throw new Error(`Invalid UI inspection receipt: ${message}`);
}

function object(value, name) {
  requireUI(value !== null && typeof value === 'object' && !Array.isArray(value), name);
  return value;
}

function text(value, name, maximum = 1000, nullable = false) {
  if (nullable && value === null) return null;
  requireUI(typeof value === 'string' && value.length <= maximum * 2, name);
  const characters = Array.from(value);
  requireUI(
    characters.length <= maximum &&
      characters.every((character) => {
        const point = character.codePointAt(0);
        return point < 0xd800 || point > 0xdfff;
      }),
    name
  );
  return value;
}

function integer(value, name, minimum, maximum) {
  requireUI(Number.isSafeInteger(value) && value >= minimum && value <= maximum, name);
  return value;
}

function boolean(value, name, nullable = false) {
  requireUI(typeof value === 'boolean' || (nullable && value === null), name);
  return value;
}

function strings(value, name, maximum = 128, width = 128, nullable = false, unique = true) {
  if (nullable && value === null) return null;
  requireUI(Array.isArray(value) && value.length <= maximum, name);
  const result = value.map((entry) => text(entry, name, width));
  requireUI(!unique || new Set(result).size === result.length, `${name} contains duplicates`);
  return result;
}

function clipped(value, allowed, name) {
  if (value === undefined) return {};
  const fields = strings(value, name, allowed.size, 128);
  requireUI(fields.length > 0 && fields.every((field) => allowed.has(field)), name);
  return { truncatedFields: fields };
}

function timestamp(value, name) {
  text(value, name, 24);
  requireUI(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value), name);
  const parsed = Date.parse(value);
  requireUI(Number.isFinite(parsed), name);
  return value;
}

function bounds(value, name) {
  if (value === null) return null;
  object(value, name);
  const result = {};
  for (const key of ['x', 'y', 'width', 'height']) {
    requireUI(typeof value[key] === 'number' && Number.isFinite(value[key]), `${name}.${key}`);
    result[key] = value[key];
  }
  requireUI(result.width >= 0 && result.height >= 0, `${name} has negative size`);
  return result;
}

function identity(value) {
  object(value, 'root identity');
  return {
    role: text(value.role, 'root role', 128),
    title: text(value.title, 'root title', 1000, true),
    bounds: bounds(value.bounds, 'root bounds'),
    ...clipped(value.truncatedFields, identityFields, 'root truncated fields'),
  };
}

function node(value, maximumDepth, visitedCount) {
  object(value, 'node');
  const result = {
    index: integer(value.index, 'node index', 0, visitedCount - 1),
    parent:
      value.parent === null ? null : integer(value.parent, 'node parent', 0, visitedCount - 1),
    depth: integer(value.depth, 'node depth', 0, maximumDepth),
    matched: boolean(value.matched, 'node matched'),
    role: text(value.role, 'node role', 128),
    subrole: text(value.subrole, 'node subrole', 128),
    id: text(value.id, 'node id'),
    label: text(value.label, 'node label', 1000, true),
    value: text(value.value, 'node value', 1000, true),
    actions: strings(value.actions, 'node actions', 128, 128, true),
    attributeNames: strings(value.attributeNames, 'node attributes', 128, 128, true),
    settableAttributeNames: strings(
      value.settableAttributeNames,
      'settable attributes',
      128,
      128,
      true
    ),
    unknownSettableAttributeNames: strings(
      value.unknownSettableAttributeNames,
      'unknown settable attributes',
      128,
      128,
      true
    ),
    enabled: boolean(value.enabled, 'node enabled', true),
    focused: boolean(value.focused, 'node focused', true),
    selected: boolean(value.selected, 'node selected', true),
    bounds: bounds(value.bounds, 'node bounds'),
    redacted: value.redacted,
    contentOmitted: value.contentOmitted ?? null,
    ...clipped(value.truncatedFields, nodeFields, 'node truncated fields'),
  };
  requireUI(result.redacted === null || redactions.has(result.redacted), 'node redaction');
  requireUI(
    result.contentOmitted === null || omissions.has(result.contentOmitted),
    'node content omission'
  );
  requireUI(
    result.redacted === null || (result.label === null && result.value === null),
    'redacted node exposes content'
  );
  requireUI(
    result.contentOmitted === null ||
      (result.value === null &&
        (result.contentOmitted !== 'aggregate-content' || result.label === null)),
    'omitted content was exposed'
  );
  const attributes = result.attributeNames;
  if (attributes === null) {
    requireUI(
      result.settableAttributeNames === null && result.unknownSettableAttributeNames === null,
      'settable evidence requires observed attribute names'
    );
  } else {
    requireUI(
      result.settableAttributeNames !== null && result.unknownSettableAttributeNames !== null,
      'attribute capability evidence is incomplete'
    );
    requireUI(
      [...result.settableAttributeNames, ...result.unknownSettableAttributeNames].every((name) =>
        attributes.includes(name)
      ) &&
        result.settableAttributeNames.every(
          (name) => !result.unknownSettableAttributeNames.includes(name)
        ),
      'attribute capability lists conflict'
    );
  }
  return result;
}

function requestedOptions(value) {
  object(value, 'requested UI options');
  const filter = text(value.filter, 'requested filter', 200);
  requireUI(!/[\x00-\x1f\x7f-\x9f]/.test(filter), 'requested filter contains controls');
  return {
    filter,
    limit: integer(value.limit, 'requested limit', 1, 500),
    depth: integer(value.depth, 'requested depth', 0, 40),
  };
}

function projectUI(value, requested, diagnostic = false) {
  object(value, 'ui');
  requireUI(
    typeof value.captureId === 'string' &&
      /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(value.captureId),
    'capture id'
  );
  const captureStartedAt = timestamp(value.captureStartedAt, 'capture start');
  const observedAt = timestamp(value.observedAt, 'capture end');
  requireUI(Date.parse(observedAt) >= Date.parse(captureStartedAt), 'capture timestamps reversed');
  const options = requestedOptions(requested);
  const root = object(value.root, 'root');
  requireUI(['window', 'application'].includes(root.kind), 'root kind');
  const projectedRoot = {
    kind: root.kind,
    before: identity(root.before),
    after: identity(root.after),
    viewIdentityMatched: boolean(root.viewIdentityMatched, 'view identity comparison', true),
  };
  const rawCoverage = object(value.coverage, 'coverage');
  requireUI(
    rawCoverage.complete === false &&
      rawCoverage.selectionMode === (diagnostic ? 'diagnostic-controls' : 'substring') &&
      rawCoverage.limit === options.limit &&
      rawCoverage.maxDepth === options.depth &&
      rawCoverage.filter === options.filter,
    'coverage differs from the requested bounded capture'
  );
  const coverage = {
    complete: false,
    scanComplete: boolean(rawCoverage.scanComplete, 'scan completeness'),
    selectionMode: rawCoverage.selectionMode,
    visitedCount: integer(rawCoverage.visitedCount, 'visited count', 0, 5000),
    matchedCount: integer(rawCoverage.matchedCount, 'matched count', 0, 5000),
    returnedCount: integer(rawCoverage.returnedCount, 'returned count', 0, options.limit),
    redactedCount: integer(rawCoverage.redactedCount, 'redacted count', 0, 5000),
    readCalls: integer(rawCoverage.readCalls, 'AX read count', 0, 12000),
    failedReadCalls: integer(rawCoverage.failedReadCalls, 'failed AX read count', 0, 12000),
    maxReadCalls: integer(rawCoverage.maxReadCalls, 'AX read limit', 12000, 12000),
    budgetMs: integer(
      rawCoverage.budgetMs,
      'capture budget',
      diagnostic ? 2000 : 8000,
      diagnostic ? 2000 : 8000
    ),
    limit: options.limit,
    maxDepth: options.depth,
    filter: options.filter,
    truncated: boolean(rawCoverage.truncated, 'capture truncation'),
    reasons: strings(rawCoverage.reasons, 'coverage reasons', reasons.size, 32),
  };
  if (rawCoverage.repeatedReferences !== undefined)
    coverage.repeatedReferences = integer(
      rawCoverage.repeatedReferences,
      'repeatedReferences',
      0,
      Number.MAX_SAFE_INTEGER
    );
  if (rawCoverage.axErrors !== undefined) {
    requireUI(
      Array.isArray(rawCoverage.axErrors) && rawCoverage.axErrors.length <= 16,
      'AX errors'
    );
    coverage.axErrors = rawCoverage.axErrors.map((entry) => {
      object(entry, 'AX error');
      const code = integer(entry.code, 'AX error code', -2147483648, -1);
      requireUI(
        entry.name === (axErrorNames.get(code) ?? 'unknown'),
        'AX error name disagrees with code'
      );
      return { code, name: entry.name, count: integer(entry.count, 'AX error count', 1, 12000) };
    });
  }
  requireUI(
    coverage.reasons.every((reason) => reasons.has(reason)),
    'unknown coverage reason'
  );
  requireUI(
    Array.isArray(value.nodes) && value.nodes.length === coverage.returnedCount,
    'returned node count'
  );
  const nodes = value.nodes.map((entry) => node(entry, options.depth, coverage.visitedCount));
  const byIndex = new Map();
  let previous = -1;
  for (const entry of nodes) {
    requireUI(entry.index > previous, 'node indices are not in capture order');
    previous = entry.index;
    if (entry.parent === null)
      requireUI(byIndex.size === 0 && entry.index === 0 && entry.depth === 0, 'unrooted hierarchy');
    else {
      const parent = byIndex.get(entry.parent);
      requireUI(parent && entry.depth === parent.depth + 1, 'missing or inconsistent parent');
      requireUI(parent.redacted === null, 'sensitive subtree was traversed');
    }
    byIndex.set(entry.index, entry);
  }
  return {
    captureId: value.captureId,
    captureStartedAt,
    observedAt,
    root: projectedRoot,
    nodes,
    coverage,
  };
}

export function compactUIOutput(receipt, requestedUI) {
  object(receipt, 'receipt');
  requireUI(
    receipt.operation === 'inspect' &&
      receipt.mode === 'ui' &&
      !receipt.error &&
      (receipt.status === undefined || receipt.status === 'ok'),
    'not a successful inspect --ui receipt'
  );
  return {
    schemaVersion: 1,
    operation: 'inspect',
    mode: 'ui',
    pid: integer(receipt.pid, 'iTerm2 process id', 1, 2147483647),
    ui: projectUI(receipt.ui, requestedUI),
  };
}

export function compactUIObservation(observation) {
  object(observation, 'after-error observation');
  requireUI(
    observation.phase === 'after-error' && observation.readOnly === true,
    'observation is not read-only after-error evidence'
  );
  return {
    phase: 'after-error',
    readOnly: true,
    expectedScope: observation.expectedScope ?? null,
    ui: projectUI(observation.ui, { filter: '', limit: 60, depth: 20 }, true),
  };
}

function plain(value) {
  return typeof value === 'string'
    ? value
        .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b[P^_][\s\S]*?\x1b\\/g, '')
        .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
        .replace(/\x1b[@-_]/g, '')
        .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    : '';
}

function short(value, maximum = 120) {
  const characters = Array.from(plain(value));
  return characters.length > maximum
    ? `${characters.slice(0, maximum - 1).join('')}…`
    : characters.join('');
}
const quoted = (value, maximum = 120) => JSON.stringify(short(value, maximum));
const numeric = (value) => String(Math.round(value * 10) / 10);

function identityLine(ui) {
  const after = short(ui.root.after.title),
    title = after || short(ui.root.before.title);
  return `iTerm2 UI${title ? `: ${title}` : ''} (${ui.root.kind} root).`;
}

function renderUI(compact) {
  const { ui } = compact,
    coverage = ui.coverage;
  const lines = [
    identityLine(ui),
    `Captured ${ui.captureStartedAt} to ${ui.observedAt}; capture ${ui.captureId}. References apply only to this capture.`,
    `${coverage.returnedCount} nodes returned; ${coverage.matchedCount} matches among ${coverage.visitedCount} visited nodes. Limit ${coverage.limit}, depth ${coverage.maxDepth}${coverage.filter ? `, filter ${quoted(coverage.filter, 200)}` : ''}.`,
    ui.root.viewIdentityMatched === true
      ? 'View identity matched at capture boundaries; this is not an atomic snapshot.'
      : ui.root.viewIdentityMatched === false
        ? 'View identity changed during capture; inspect again before relying on this snapshot.'
        : 'View identity comparison unavailable.',
  ];
  if (coverage.repeatedReferences > 0)
    lines.push(`Skipped repeated AX references: ${coverage.repeatedReferences}.`);
  if (coverage.reasons.length) lines.push(`Limited: ${coverage.reasons.join(', ')}.`);
  if (coverage.axErrors?.length)
    lines.push(
      `AX read errors: ${coverage.axErrors.map(({ name, code, count }) => `${name} (${code}) ×${count}`).join('; ')}.`
    );
  lines.push(
    'Terminal buffer values are omitted in UI diagnostics; use read for terminal text.'
  );
  for (const entry of ui.nodes) {
    const label = entry.label ? ` ${quoted(entry.label)}` : '';
    const details = [];
    if (entry.subrole) details.push(`subrole=${short(entry.subrole, 64)}`);
    if (entry.id) details.push(`id=${quoted(entry.id, 100)}`);
    if (entry.value !== null && entry.value !== entry.label)
      details.push(`value=${quoted(entry.value, 100)}`);
    for (const state of ['enabled', 'focused', 'selected'])
      if (entry[state] !== null) details.push(`${state}=${entry[state]}`);
    if (entry.actions?.length)
      details.push(
        `actions=${entry.actions
          .slice(0, 4)
          .map((name) => short(name, 40))
          .join(',')}${entry.actions.length > 4 ? ',…' : ''}`
      );
    if (entry.settableAttributeNames?.length)
      details.push(
        `settable=${entry.settableAttributeNames
          .slice(0, 3)
          .map((name) => short(name, 40))
          .join(',')}${entry.settableAttributeNames.length > 3 ? ',…' : ''}`
      );
    if (entry.bounds) {
      const { x, y, width, height } = entry.bounds;
      details.push(`bounds=${numeric(x)},${numeric(y)} ${numeric(width)}×${numeric(height)}`);
    }
    if (entry.redacted) details.push(`redacted=${entry.redacted}`);
    if (entry.contentOmitted) details.push(`omitted=${entry.contentOmitted}`);
    if (!entry.matched) details.push('context');
    const prefix = `${'  '.repeat(Math.min(entry.depth, 8))}[${entry.index}${entry.parent === null ? '' : ` parent=${entry.parent}`}]`;
    lines.push(
      `${prefix} ${short(entry.role, 128) || 'role unknown'}${label}${details.length ? ` · ${details.join(' · ')}` : ''}`
    );
  }
  if (!ui.nodes.length)
    lines.push('No matching node and its complete ancestor chain fit this capture.');
  lines.push(
    'Refine with inspect --ui --filter=TEXT --limit=N --depth=N; use --format=json for capability details.'
  );
  return lines.join('\n');
}

export function formatUIOutput(compact, format = 'text', receipt = undefined) {
  if (format === 'full-json') {
    if (receipt === undefined) throw new Error('Full JSON receipt is unavailable');
    return JSON.stringify(receipt, null, 2);
  }
  requireUI(compact?.mode === 'ui' && compact.operation === 'inspect', 'UI output unavailable');
  const notes = (Array.isArray(receipt?.recovery) ? receipt.recovery : []).filter(
    (step) => typeof step === 'string' && step.startsWith("iTerm2's window ")
  );
  if (format === 'json')
    return JSON.stringify(notes.length ? { ...compact, recovery: notes } : compact, null, 2);
  if (format === 'text')
    return `${renderUI(compact)}${notes.map((note) => `\nNote: ${note}`).join('')}`;
  throw new Error(`Unknown output format ${JSON.stringify(format)}`);
}

export function formatUIObservation(observation) {
  const ui = observation.ui;
  const roles = ['AXDialog', 'AXSheet', 'AXMenu', 'AXWindow', 'AXTabGroup', 'AXTextArea', 'AXButton'];
  const useful = ui.nodes
    .filter((entry) => entry.matched && entry.redacted === null && roles.includes(entry.role))
    .slice(0, 6);
  const controls = useful.map(
    (entry) => `${short(entry.role, 40)}${entry.label ? ` ${quoted(entry.label, 80)}` : ''}`
  );
  return [
    'After-error observation; this does not establish the cause of the failure.',
    identityLine(ui),
    controls.length
      ? `Observed controls: ${controls.join('; ')}.`
      : 'No controls were retained within the diagnostic limits.',
    'Inspect: inspect --ui; add --filter=TEXT or --format=json for detail.',
  ].join('\n');
}
