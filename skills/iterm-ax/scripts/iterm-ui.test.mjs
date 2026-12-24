import { describe, expect, test } from 'bun:test';
import {
  compactUIOutput,
  formatUIOutput,
  compactUIObservation,
  formatUIObservation,
} from './iterm-ui.mjs';

function sampleReceipt(overrides = {}) {
  return {
    operation: 'inspect',
    mode: 'ui',
    pid: 1234,
    ui: {
      captureId: '11111111-2222-4333-8444-555555555555',
      captureStartedAt: '2026-01-31T10:00:00Z',
      observedAt: '2026-01-31T10:00:01Z',
      root: {
        kind: 'window',
        before: { role: 'AXWindow', title: 'zsh (example)', bounds: { x: 0, y: 0, width: 800, height: 600 } },
        after: { role: 'AXWindow', title: 'zsh (example)', bounds: { x: 0, y: 0, width: 800, height: 600 } },
        viewIdentityMatched: true,
      },
      nodes: [
        {
          index: 0,
          parent: null,
          depth: 0,
          matched: true,
          role: 'AXWindow',
          subrole: 'AXStandardWindow',
          id: '',
          label: null,
          value: null,
          actions: ['AXRaise'],
          attributeNames: ['AXTitle', 'AXMain'],
          settableAttributeNames: ['AXMain'],
          unknownSettableAttributeNames: [],
          enabled: null,
          focused: false,
          selected: null,
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          redacted: null,
          contentOmitted: 'aggregate-content',
        },
        {
          index: 1,
          parent: 0,
          depth: 1,
          matched: true,
          role: 'AXTextArea',
          subrole: '',
          id: '',
          label: 'shell',
          value: null,
          actions: [],
          attributeNames: ['AXValue', 'AXFocused'],
          settableAttributeNames: ['AXValue'],
          unknownSettableAttributeNames: [],
          enabled: null,
          focused: true,
          selected: null,
          bounds: { x: 0, y: 30, width: 800, height: 570 },
          redacted: null,
          contentOmitted: 'terminal-content',
        },
      ],
      coverage: {
        complete: false,
        scanComplete: true,
        selectionMode: 'substring',
        visitedCount: 2,
        repeatedReferences: 0,
        matchedCount: 2,
        returnedCount: 2,
        redactedCount: 0,
        limit: 80,
        maxDepth: 20,
        filter: '',
        truncated: false,
        reasons: [],
        readCalls: 25,
        maxReadCalls: 12000,
        failedReadCalls: 0,
        axErrors: [],
        budgetMs: 8000,
      },
      ...overrides,
    },
  };
}

describe('inspect --ui validation and rendering', () => {
  test('validates and renders bounded UI diagnostics with terminal content omitted', () => {
    const receipt = sampleReceipt();
    const compact = compactUIOutput(receipt, { filter: '', limit: 80, depth: 20 });
    expect(compact.ui.nodes).toHaveLength(2);
    expect(compact.ui.nodes[1].contentOmitted).toBe('terminal-content');
    const text = formatUIOutput(compact, 'text', receipt);
    expect(text).toContain('iTerm2 UI: zsh (example) (window root).');
    expect(text).toContain('omitted=terminal-content');
    expect(text).toContain('Terminal buffer values are omitted in UI diagnostics');
  });

  test('rejects terminal-content node that leaks AXValue', () => {
    const receipt = sampleReceipt();
    receipt.ui.nodes[1].value = 'SECRET_TOKEN=leaked';
    expect(() => compactUIOutput(receipt, { filter: '', limit: 80, depth: 20 })).toThrow(
      'omitted content was exposed'
    );
  });

  test('rejects traversed children under a redacted node', () => {
    const receipt = sampleReceipt();
    receipt.ui.nodes[0].redacted = 'secure-content';
    receipt.ui.nodes[0].contentOmitted = null;
    expect(() => compactUIOutput(receipt, { filter: '', limit: 80, depth: 20 })).toThrow(
      'sensitive subtree was traversed'
    );
  });

  test('validates and formats after-error diagnostic observations', () => {
    const receipt = sampleReceipt({
      coverage: {
        ...sampleReceipt().ui.coverage,
        selectionMode: 'diagnostic-controls',
        limit: 60,
        budgetMs: 2000,
      },
    });
    const obs = compactUIObservation({
      phase: 'after-error',
      readOnly: true,
      expectedScope: { operation: 'switch-tab' },
      ui: receipt.ui,
    });
    const rendered = formatUIObservation(obs);
    expect(rendered).toContain('After-error observation');
    expect(rendered).toContain('AXTextArea "shell"');
  });
});
