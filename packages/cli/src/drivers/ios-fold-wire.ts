/**
 * Byte encoding for a foldable simulator's vendor-defined HID events — the
 * records Device Hub's hinge slider and orientation picker send to the guest's
 * dtuhidd. Pure; `drivers/ios-fold/conductor-fold` only transports them.
 *
 * A record is a little-endian serialized dictionary: an 8-byte header, then
 * `source`, `provider`, `type` and `value` key/value elements. Key element =
 * `[len incl. NUL, 0, 0, 0x08] + utf8 + NUL`, string element =
 * `[len, 0, 0, 0x09] + utf8`, both zero-padded to 4 bytes; `0x80` on the type
 * byte marks the last element. A number is `3f 00 00 84` + an 8-byte double.
 */

export const VENDOR_USAGE_PAGE = 0xff61;
export const VENDOR_USAGE = 91;

const HEADER = [0xd3, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x81];
const NUMBER_HEADER = [0x3f, 0x00, 0x00, 0x84];
const PROVIDER = 'com.apple.Virtualization.VirtualMachines';

function element(text: string, key: boolean, last = false): number[] {
  const utf8 = [...Buffer.from(text, 'utf8')];
  const bytes = [
    key ? utf8.length + 1 : utf8.length,
    0,
    0,
    (key ? 0x08 : 0x09) | (last ? 0x80 : 0),
  ];
  bytes.push(...utf8);
  if (key) bytes.push(0);
  while (bytes.length % 4 !== 0) bytes.push(0);
  return bytes;
}

function record(source: string, type: string): number[] {
  return [
    ...HEADER,
    ...element('source', true),
    ...element(source, false),
    ...element('provider', true),
    ...element(PROVIDER, false),
    ...element('type', true),
    ...element(type, false),
    ...element('value', true),
  ];
}

/** The hinge slider at `angle` degrees (0 shut, 180 flat). Always 152 bytes. */
export function hingeRecord(angle: number): Buffer {
  const value = Buffer.alloc(8);
  value.writeDoubleLE(angle);
  return Buffer.from([...record('hinge-slider-control', 'range'), ...NUMBER_HEADER, ...value]);
}

/**
 * The orientation picker's own vocabulary, keyed by devicectl's spelling.
 * Foldables ignore `devicectl device orientation set`, so they need this path.
 */
export const PICKER_ORIENTATIONS: Record<string, string> = {
  portrait: 'portrait',
  portraitUpsideDown: 'pud',
  landscapeLeft: 'landscape-left',
  landscapeRight: 'landscape-right',
  faceUp: 'faceup',
  faceDown: 'facedown',
};

/** The orientation picker set to `token`; the value is a string flagged last. */
export function orientationRecord(token: string): Buffer {
  return Buffer.from([
    ...record('orientation-picker-control', 'enum'),
    ...element(token, false, true),
  ]);
}

export interface SweepStep {
  /** Send time, relative to the first step. */
  atMs: number;
  angle: number;
}

/** One hinge update per display frame at 30 Hz, like dragging the slider. */
export const SWEEP_STEP_MS = 33;

/**
 * Smoothstep from `from` to `to` over `ms`, so SpringBoard sees the hinge move
 * rather than jump. Always ends exactly on `to`; a zero-length sweep is one step.
 */
export function sweepSteps(from: number, to: number, ms: number): SweepStep[] {
  const count = Math.max(1, Math.round(ms / SWEEP_STEP_MS));
  const steps: SweepStep[] = [];
  for (let i = 1; i <= count; i++) {
    const t = i / count;
    const eased = t * t * (3 - 2 * t);
    steps.push({
      atMs: Math.round((ms * i) / count),
      angle: i === count ? to : Math.round((from + (to - from) * eased) * 10) / 10,
    });
  }
  return steps;
}
