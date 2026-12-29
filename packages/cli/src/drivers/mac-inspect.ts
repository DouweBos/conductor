/**
 * `inspect` output for the macOS background driver: one line per control or piece
 * of text, each with an `@eN` ref that `tap-on` accepts, its role and its state.
 * Web pages come through as AX trees with the raw AX role attached by ConductorAX.
 */
import type { AXElement } from './ios.js';
import type { A11ySnapshotEntry } from './a11y.js';
import type { SnapshotRefEntry, StoredSnapshot } from '../snapshot-store.js';

export interface MacAXElement extends AXElement {
  role?: string;
  subrole?: string;
  expanded?: boolean;
  children?: MacAXElement[];
}

const INTERACTIVE = new Set([
  'button',
  'link',
  'switch',
  'checkbox',
  'radio',
  'textfield',
  'password',
  'search',
  'textarea',
  'combobox',
  'select',
  'menuitem',
  'tab',
  'slider',
  'disclosure',
  'option',
  'listbox',
]);

const FIELDS = new Set([
  'textfield',
  'password',
  'search',
  'textarea',
  'combobox',
  'select',
  'slider',
]);

/** Readable role for an AX role/subrole pair; '' for roles not worth a line of their own. */
export function macRoleName(role = '', subrole = ''): string {
  switch (subrole) {
    case 'AXSwitch':
      return 'switch';
    case 'AXSecureTextField':
      return 'password';
    case 'AXSearchField':
      return 'search';
    case 'AXTabButton':
      return 'tab';
  }
  if (role === 'AXList' && !subrole) return 'listbox';
  const byRole: Record<string, string> = {
    AXButton: 'button',
    AXMenuButton: 'button',
    AXLink: 'link',
    AXCheckBox: 'checkbox',
    AXRadioButton: 'radio',
    AXTextField: 'textfield',
    AXTextArea: 'textarea',
    AXComboBox: 'combobox',
    AXPopUpButton: 'select',
    AXMenuItem: 'menuitem',
    AXSlider: 'slider',
    AXDisclosureTriangle: 'disclosure',
    AXStaticText: 'text',
    AXHeading: 'heading',
    AXImage: 'image',
    AXRow: 'row',
    AXTable: 'table',
    AXWebArea: 'page',
    AXWindow: 'window',
  };
  return byRole[role] ?? '';
}

function textOf(n: MacAXElement): string {
  return (n.label || n.title || '').trim();
}

const EXPANDABLE = new Set(['select', 'combobox', 'disclosure']);

/** On/off, checked, expanded, … — what a control's state reads as. */
export function macStateOf(n: MacAXElement, role: string): string[] {
  const out: string[] = [];
  if (role === 'switch') out.push(n.value === '1' ? 'on' : 'off');
  else if (role === 'checkbox' || role === 'radio') {
    out.push(n.value === '1' ? 'checked' : n.value === '2' ? 'mixed' : 'unchecked');
  }
  if (n.selected && role !== 'text') out.push('selected');
  // Chromium reports AXExpanded=false on nearly every control; "collapsed" only means something on these.
  if (n.expanded === true && INTERACTIVE.has(role)) out.push('expanded');
  else if (n.expanded === false && EXPANDABLE.has(role)) out.push('collapsed');
  if (!n.enabled) out.push('disabled');
  if (n.hasFocus && role !== 'page' && role !== 'window') out.push('focused');
  return out;
}

export interface MacInspectResult {
  text: string;
  refs: Record<string, SnapshotRefEntry>;
  /** The same elements and refs in capture-ui's a11y snapshot shape. */
  entries: A11ySnapshotEntry[];
}

/**
 * Lines for every visible control, heading and text, indented under the rows that
 * hold them (so a row's action link is found by the row's text), with `@eN` refs.
 */
export function inspectMacToText(root: MacAXElement): MacInspectResult {
  const lines: string[] = [];
  const refs: Record<string, SnapshotRefEntry> = {};
  const entries: A11ySnapshotEntry[] = [];
  let n = 0;
  // Chromium exposes a table's header row twice (as a row and as the table's header).
  const emitted = new Set<string>();

  function visit(
    node: MacAXElement,
    path: string,
    depth: number,
    parentText: string,
    parentRole = ''
  ): void {
    // Chromium mirrors every table cell under AXColumn too; the rows already show them.
    if (node.role === 'AXColumn') return;
    const { X, Y, Width, Height } = node.frame;
    const visible = Width > 1 && Height > 1;
    // Chromium exposes a listbox's role=option items as static text in an AXList.
    const role =
      node.role === 'AXStaticText' && parentRole === 'AXList'
        ? 'option'
        : macRoleName(node.role, node.subrole);
    let text = textOf(node);
    if ((role === 'text' || role === 'option') && !text) text = (node.value ?? '').trim();
    if (role === 'row') text = rowText(node);

    const isControl = INTERACTIVE.has(role);
    const isText = (role === 'text' || role === 'heading') && !!text && text !== parentText;
    const key = `${role}|${text}|${Math.round(X)},${Math.round(Y)},${Math.round(Width)},${Math.round(Height)}`;
    const show =
      visible &&
      !emitted.has(key) &&
      (isControl || isText || role === 'row' || (role === 'image' && !!text));
    if (show) emitted.add(key);
    let childDepth = depth;
    let childParentText = parentText;
    if (show) {
      const ref = `@e${++n}`;
      const parts = [ref, role];
      if (text) parts.push(JSON.stringify(text));
      if (FIELDS.has(role) && node.value !== undefined && node.value !== text) {
        parts.push(`value=${JSON.stringify(node.value)}`);
      }
      if (role === 'textfield' && !node.value && node.placeholderValue) {
        parts.push(`placeholder=${JSON.stringify(node.placeholderValue)}`);
      }
      if (node.identifier) parts.push(`id="${node.identifier}"`);
      parts.push(...macStateOf(node, role));
      parts.push(`[${Math.round(X)},${Math.round(Y)} ${Math.round(Width)}x${Math.round(Height)}]`);
      lines.push(`${'  '.repeat(depth)}${parts.join(' ')}`);
      const frame = { x: X, y: Y, w: Width, h: Height };
      refs[ref] = {
        ref,
        centerX: X + Width / 2,
        centerY: Y + Height / 2,
        frame,
        label: text,
        nodeId: path,
      };
      const state = macStateOf(node, role);
      entries.push({
        nodeId: path,
        ref,
        order: n - 1,
        frame,
        label: text,
        hint: '',
        role,
        traits: [role, ...state],
        announcement: [text, role, ...state].filter(Boolean).join(', '),
        value: node.value ?? '',
        state: { enabled: node.enabled, selected: node.selected, focused: node.hasFocus },
      });
      if (role === 'row') childDepth = depth + 1;
      if (isControl || role === 'heading') childParentText = text;
    }
    (node.children ?? []).forEach((c, i) =>
      visit(c, path === '' ? String(i) : `${path}.${i}`, childDepth, childParentText, node.role)
    );
  }

  visit(root, '', 0, '');
  return { text: lines.join('\n'), refs, entries };
}

/** A table row's cell texts, joined: "A | api | 192.0.2.10 | Configure". */
function rowText(row: MacAXElement): string {
  const cells: string[] = [];
  for (const cell of row.children ?? []) {
    const texts: string[] = [];
    const walk = (n: MacAXElement) => {
      const t = textOf(n) || (n.role === 'AXStaticText' ? (n.value ?? '').trim() : '');
      if (t && !texts.includes(t)) texts.push(t);
      else (n.children ?? []).forEach(walk);
    };
    walk(cell);
    if (texts.length) cells.push(texts.join(' '));
  }
  return cells.join(' | ');
}

export function macSnapshot(
  refs: Record<string, SnapshotRefEntry>,
  deviceId: string
): StoredSnapshot {
  return {
    version: 1,
    capturedAt: new Date().toISOString(),
    deviceId,
    platform: 'macos',
    refs,
  };
}

/**
 * The text inside the element at `bounds`: a web <div> or table cell holds its
 * words in child text nodes, not in its own label.
 */
export function macTextWithin(
  root: MacAXElement,
  bounds: { x: number; y: number; width: number; height: number }
): string {
  const near = (n: MacAXElement) =>
    Math.abs(n.frame.X - bounds.x) < 1.5 &&
    Math.abs(n.frame.Y - bounds.y) < 1.5 &&
    Math.abs(n.frame.Width - bounds.width) < 1.5 &&
    Math.abs(n.frame.Height - bounds.height) < 1.5;
  const find = (n: MacAXElement): MacAXElement | undefined => {
    if (near(n)) return n;
    for (const c of n.children ?? []) {
      const f = find(c);
      if (f) return f;
    }
    return undefined;
  };
  const el = find(root);
  if (!el) return '';
  const texts: string[] = [];
  const walk = (n: MacAXElement) => {
    if (n.role === 'AXStaticText') {
      const t = (n.value ?? n.label ?? '').trim();
      if (t) texts.push(t);
      return;
    }
    (n.children ?? []).forEach(walk);
  };
  walk(el);
  return texts.join('\n');
}
