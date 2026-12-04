/**
 * Unit tests for the fold helpers. Sending events needs a booted foldable, so
 * what's covered here is the pure logic: the HID record bytes, the sweep, how
 * an angle maps to a pose name, and reading the angle back from the guest log.
 */
import { TestSuite, assert } from './runner.js';
import {
  FOLD_POSES,
  angleFromDisplays,
  logTimestamp,
  parseLoggedAngle,
  poseForAngle,
  resolveFoldAngle,
} from '../src/drivers/ios-fold.js';
import {
  PICKER_ORIENTATIONS,
  SWEEP_STEP_MS,
  hingeRecord,
  orientationRecord,
  sweepSteps,
} from '../src/drivers/ios-fold-wire.js';

export const foldSuite = new TestSuite('fold helpers');

foldSuite.test('named poses map to the angles Device Hub uses', async () => {
  assert(FOLD_POSES.closed === 0, `closed: ${FOLD_POSES.closed}`);
  assert(FOLD_POSES.book === 130, `book: ${FOLD_POSES.book}`);
  assert(FOLD_POSES.open === 180, `open: ${FOLD_POSES.open}`);
});

foldSuite.test('angles at or near a pose report that pose', async () => {
  assert(poseForAngle(0) === 'closed', `0: ${poseForAngle(0)}`);
  assert(poseForAngle(8) === 'closed', `8: ${poseForAngle(8)}`);
  assert(poseForAngle(130) === 'book', `130: ${poseForAngle(130)}`);
  assert(poseForAngle(175) === 'open', `175: ${poseForAngle(175)}`);
  assert(poseForAngle(180) === 'open', `180: ${poseForAngle(180)}`);
});

foldSuite.test('angles between poses are partial, not rounded to a pose', async () => {
  // 45 is nearest to closed, but calling it "closed" would misdescribe a hinge
  // that is visibly open, so anything outside the tolerance is partial.
  assert(poseForAngle(45) === 'partial', `45: ${poseForAngle(45)}`);
  assert(poseForAngle(90) === 'partial', `90: ${poseForAngle(90)}`);
  assert(poseForAngle(155) === 'partial', `155: ${poseForAngle(155)}`);
});

foldSuite.test("picker orientation tokens use the picker's spelling, not devicectl's", async () => {
  // The picker has its own vocabulary; sending devicectl's spelling is a no-op.
  assert(PICKER_ORIENTATIONS.portraitUpsideDown === 'pud', PICKER_ORIENTATIONS.portraitUpsideDown);
  assert(PICKER_ORIENTATIONS.landscapeLeft === 'landscape-left', PICKER_ORIENTATIONS.landscapeLeft);
  assert(PICKER_ORIENTATIONS.faceDown === 'facedown', PICKER_ORIENTATIONS.faceDown);
});

foldSuite.test('fold values resolve to angles, and bad ones are rejected', async () => {
  assert(resolveFoldAngle('closed') === 0, 'closed');
  assert(resolveFoldAngle('OPEN') === 180, 'case-insensitive pose');
  assert(resolveFoldAngle('45') === 45, 'numeric angle');
  assert(resolveFoldAngle(' 130 ') === 130, 'surrounding whitespace');
  assert(resolveFoldAngle('200') === null, 'above the hinge range');
  assert(resolveFoldAngle('banana') === null, 'not a pose or a number');
  // Number('') is 0, so an empty value would otherwise fold the device shut.
  assert(resolveFoldAngle('') === null, 'empty value');
});

foldSuite.test('the guest log gives the last hinge target locationd received', async () => {
  const log = [
    'Timestamp               Ty Process[PID:TID]',
    '2026-12-04 16:35:04.707 Df locationd[63306:970cfb5] [com.apple.locationd.Motion:DeviceState] [Interpolation] Starting interpolation to 156.074081 with duration 0.300000s',
    '2026-12-04 16:35:04.759 Df locationd[63306:970cfb5] [com.apple.locationd.Motion:DeviceState] [Interpolation] Starting interpolation to 157.000000 with duration 0.300000s',
  ].join('\n');
  assert(parseLoggedAngle(log) === 157, `last line wins: ${parseLoggedAngle(log)}`);
  assert(
    parseLoggedAngle('... Starting interpolation to 0.000000 with duration 0.300000s') === 0,
    'closed is a real angle, not missing'
  );
  assert(parseLoggedAngle('Timestamp  Ty Process[PID:TID]\n') === null, 'no hinge input yet');
  assert(parseLoggedAngle('Starting interpolation to 270.0 with') === null, 'out of range');
});

foldSuite.test('log timestamps are local wall-clock time to the second', async () => {
  assert(
    logTimestamp(new Date(2026, 0, 2, 3, 4, 5, 678)) === '2026-01-02 03:04:05',
    logTimestamp(new Date(2026, 0, 2, 3, 4, 5, 678))
  );
});

/** Device Hub's hinge slider as the guest dtuhidd logged it, value 0x3E52A09800000000. */
const CAPTURED_HINGE =
  'd30000000400008107000008736f7572636500001400000968696e67652d736c696465722d636f6e74726f6c' +
  '0900000870726f76696465720000000028000009636f6d2e6170706c652e5669727475616c697a6174696f6e' +
  '2e5669727475616c4d616368696e65730500000874797065000000000500000972616e67650000000600000876' +
  '616c75650000003f0000840000000098a0523e';

foldSuite.test('the hinge record matches a captured Device Hub event byte for byte', async () => {
  const angle = Buffer.from('0000000098a0523e', 'hex').readDoubleLE();
  const bytes = hingeRecord(angle);
  assert(bytes.length === 152, `length ${bytes.length}`);
  assert(bytes.toString('hex') === CAPTURED_HINGE, bytes.toString('hex'));
});

foldSuite.test('a hinge angle only changes the trailing little-endian double', async () => {
  const base = hingeRecord(0);
  for (const [angle, hex] of [
    [0, '0000000000000000'],
    [90, '0000000000805640'],
    [180, '0000000000806640'],
  ] as const) {
    const bytes = hingeRecord(angle);
    assert(bytes.subarray(0, 144).equals(base.subarray(0, 144)), `prefix differs at ${angle}`);
    assert(
      bytes.subarray(144).toString('hex') === hex,
      `${angle}: ${bytes.subarray(144).toString('hex')}`
    );
  }
});

foldSuite.test('the orientation record carries the picker value as the last string', async () => {
  const bytes = orientationRecord('landscape-left');
  const hinge = hingeRecord(0);
  assert(bytes.subarray(0, 8).equals(hinge.subarray(0, 8)), 'same header as the hinge');
  assert(bytes.length % 4 === 0, `padded to 4: ${bytes.length}`);
  assert(bytes.includes(Buffer.from('orientation-picker-control')), 'source');
  assert(bytes.includes(Buffer.from('\x04\x00\x00\x09enum', 'latin1')), 'type enum');
  // `value` key, then a 14-byte string element flagged last (0x09 | 0x80).
  const tail = bytes.subarray(bytes.length - 20);
  assert(tail.subarray(0, 4).toString('hex') === '0e000089', tail.subarray(0, 4).toString('hex'));
  assert(tail.subarray(4, 18).toString() === 'landscape-left', tail.subarray(4, 18).toString());
  assert(tail.subarray(18).toString('hex') === '0000', 'zero padding');
});

foldSuite.test('a sweep eases from the start to exactly the target', async () => {
  const steps = sweepSteps(0, 180, 600);
  assert(steps.length === Math.round(600 / SWEEP_STEP_MS), `count ${steps.length}`);
  assert(
    steps[steps.length - 1].angle === 180 && steps[steps.length - 1].atMs === 600,
    'ends on target'
  );
  for (let i = 1; i < steps.length; i++) {
    assert(steps[i].angle >= steps[i - 1].angle, `monotonic at ${i}`);
    assert(steps[i].atMs > steps[i - 1].atMs, `spaced at ${i}`);
  }
  // Smoothstep: slow at the ends, fast in the middle.
  const first = steps[0].angle;
  const mid = steps[9].angle - steps[8].angle;
  assert(first < mid, `ease-in: first ${first}, middle ${mid}`);
  const closing = sweepSteps(180, 0, 600);
  assert(closing[closing.length - 1].angle === 0, 'closing ends shut');
  const instant = sweepSteps(40, 90, 0);
  assert(
    instant.length === 1 && instant[0].angle === 90 && instant[0].atMs === 0,
    'zero-length sweep'
  );
});

foldSuite.test('the live panel gives a coarse angle when nothing can read the hinge', async () => {
  const panel = (displayId: number, primary: boolean, active: boolean) => ({
    displayId,
    name: primary ? 'LCD' : 'LCD-1',
    active,
    primary,
    kind: 'integrated',
    integrated: true,
    pointScale: 3,
  });
  assert(angleFromDisplays([panel(1, true, true), panel(3, false, false)]) === 0, 'cover lit');
  assert(angleFromDisplays([panel(1, true, false), panel(3, false, true)]) === 180, 'inner lit');
  assert(angleFromDisplays([panel(1, true, false), panel(3, false, false)]) === null, 'none lit');
  assert(angleFromDisplays([panel(1, true, true)]) === null, 'not a foldable');
});
