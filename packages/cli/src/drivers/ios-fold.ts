/**
 * Fold (hinge) control for foldable simulators, e.g. the iPhone Duo.
 *
 * Apple exposes no setter: `simctl` has nothing, and `devicectl` only *reads*
 * the angle (Xcode 27.1). The fold is a vendor-defined HID event that Device
 * Hub sends over CoreDevice's remote-HID channel to the guest's dtuhidd, which
 * hands it to locationd's CoreMotion relay. `drivers/ios-fold/conductor-fold`
 * opens that channel from the host the same way; the records it carries are
 * built in ios-fold-wire.ts. See packages/ios-fold for the details.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { getFoldHelperPath } from './bootstrap.js';
import { listDisplays, type DeviceDisplay } from './devicectl.js';
import {
  PICKER_ORIENTATIONS,
  VENDOR_USAGE,
  VENDOR_USAGE_PAGE,
  hingeRecord,
  orientationRecord,
  sweepSteps,
} from './ios-fold-wire.js';

const exec = promisify(execFile);

/** Named poses, mirroring Device Hub's three hinge buttons. */
export const FOLD_POSES: Record<string, number> = {
  closed: 0,
  book: 130,
  open: 180,
};

/** Default hinge travel time, about as long as a hand on Device Hub's slider. */
export const FOLD_SWEEP_MS = 600;

/**
 * Where an angle came from, most to least exact: locationd's log of hinge
 * input, the last angle conductor set, or which panel is lit.
 */
export type FoldSource = 'log' | 'set' | 'panel';

export interface FoldState {
  angle: number;
  /** Nearest named pose, or 'partial' for angles that aren't close to one. */
  pose: string;
  source: FoldSource;
}

/**
 * Resolve a CLI value — a pose name or an angle in degrees — to an angle.
 * Returns null for anything else, including an empty value: `Number('')` is 0,
 * which would otherwise turn a bare `set-fold` into "fold the device shut".
 */
export function resolveFoldAngle(value: string): number | null {
  const key = value.trim().toLowerCase();
  if (!key) return null;
  if (key in FOLD_POSES) return FOLD_POSES[key];
  const angle = Number(key);
  if (!Number.isFinite(angle) || angle < 0 || angle > 180) return null;
  return angle;
}

/**
 * Name the pose when the angle is close to one, else call it partial. Which
 * panel is lit is deliberately not derived from the angle: the system swaps
 * displays on its own transition logic, so a hinge parked mid-way can still be
 * driving the cover display.
 */
export function poseForAngle(angle: number): string {
  for (const [name, value] of Object.entries(FOLD_POSES)) {
    if (Math.abs(value - angle) <= 10) return name;
  }
  return 'partial';
}

/**
 * Coarse angle from which panel is lit, for when nothing better is known.
 * Can't tell book from open, so an unfolded device reads as open.
 */
export function angleFromDisplays(displays: DeviceDisplay[]): number | null {
  const integrated = displays.filter((d) => d.integrated);
  if (integrated.length < 2) return null;
  const live = integrated.find((d) => d.active);
  if (!live) return null;
  return live.primary ? FOLD_POSES.closed : FOLD_POSES.open;
}

/** locationd logs this for every hinge input it receives, whoever sent it. */
const INTERPOLATION_PREFIX = '[Interpolation] Starting interpolation to';

/** The last hinge target in a `log show` dump; null when there is none. */
export function parseLoggedAngle(log: string): number | null {
  let angle: number | null = null;
  for (const match of log.matchAll(/Starting interpolation to (-?[0-9.]+)/g)) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value >= 0 && value <= 180) angle = value;
  }
  return angle === null ? null : Math.round(angle * 10) / 10;
}

/** `log show --start` takes local wall-clock time, which the guest shares. */
export function logTimestamp(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ` +
    `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
  );
}

async function locationdPid(udid: string): Promise<number | null> {
  try {
    const { stdout } = await exec('xcrun', [
      'simctl',
      'spawn',
      udid,
      'launchctl',
      'print',
      'system/com.apple.locationd',
    ]);
    const pid = Number(stdout.match(/^\s*pid = (\d+)/m)?.[1]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * The last hinge target this locationd logged. Scoped to its pid because a
 * restarted locationd starts its relay over, so older lines no longer apply.
 */
async function readLoggedAngle(udid: string, pid: number, since?: Date): Promise<number | null> {
  const args = ['simctl', 'spawn', udid, 'log', 'show', '--style', 'compact'];
  if (since) args.push('--start', logTimestamp(since));
  args.push(
    '--predicate',
    `processID == ${pid} AND eventMessage BEGINSWITH "${INTERPOLATION_PREFIX}"`
  );
  try {
    const { stdout } = await exec('xcrun', args, { timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
    return parseLoggedAngle(stdout);
  } catch {
    return null;
  }
}

interface FoldRecord {
  angle: number;
  locationdPid: number;
  /** When it was set (epoch ms); later log lines mean someone else moved the hinge. */
  at: number;
}

const recordPath = (udid: string) => path.join(os.homedir(), '.conductor', 'fold', `${udid}.json`);

/** The last angle conductor set, valid only for the locationd it was sent to. */
function readRecord(udid: string, pid: number | null): FoldRecord | null {
  try {
    const rec = JSON.parse(fs.readFileSync(recordPath(udid), 'utf8')) as FoldRecord;
    const valid = pid !== null && rec.locationdPid === pid;
    return valid && typeof rec.angle === 'number' && typeof rec.at === 'number' ? rec : null;
  } catch {
    return null;
  }
}

function writeRecord(udid: string, rec: FoldRecord): void {
  try {
    fs.mkdirSync(path.dirname(recordPath(udid)), { recursive: true });
    fs.writeFileSync(recordPath(udid), JSON.stringify(rec));
  } catch {
    // Only a sweep start point; a missing record costs a jump, not a failure.
  }
}

/** Send records through the host helper, `atMs` apart from the first. */
async function sendVendorEvents(
  udid: string,
  events: Array<{ atMs: number; data: Buffer }>
): Promise<void> {
  const helper = await getFoldHelperPath();
  if (!helper) {
    throw new Error(
      'fold control requires drivers/ios-fold/conductor-fold — build it with packages/ios-fold/tools/build-fold.sh'
    );
  }
  const plan = JSON.stringify({
    usagePage: VENDOR_USAGE_PAGE,
    usage: VENDOR_USAGE,
    events: events.map((e) => ({ atMs: e.atMs, data: e.data.toString('hex') })),
  });
  const out = await new Promise<string>((resolve, reject) => {
    const proc = spawn(helper, [udid], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => proc.kill('SIGKILL'), 60000);
    proc.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    proc.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', () => {
      clearTimeout(timer);
      resolve(stdout.trim() || stderr.trim());
    });
    proc.stdin.end(plan);
  });
  let reply: { ok?: boolean; error?: string };
  try {
    reply = JSON.parse(out.split('\n').pop() ?? '');
  } catch {
    throw new Error(`conductor-fold failed: ${out || 'no output'}`);
  }
  if (!reply.ok) throw new Error(reply.error ?? 'conductor-fold failed');
}

/**
 * Apply a hinge angle in degrees (0 = closed, 180 = open flat), sweeping from
 * the current angle over `ms` so SpringBoard sees a fold rather than a jump.
 */
export async function setFoldAngle(udid: string, angle: number, ms = FOLD_SWEEP_MS): Promise<void> {
  if (!Number.isFinite(angle) || angle < 0 || angle > 180) {
    throw new Error(`fold angle must be between 0 and 180 (got ${angle})`);
  }
  const pid = await locationdPid(udid);
  if (pid === null) throw new Error('locationd is not running — is the simulator booted?');
  // locationd ignores (and doesn't log) a target equal to where it already
  // is, so start from the real angle and skip a move that isn't one.
  const current = await readFoldState(udid, pid).catch(() => null);
  const from = current?.angle ?? angle;
  const noop = Math.abs(from - angle) < 0.05;
  if (noop && current?.source !== 'panel') {
    writeRecord(udid, { angle, locationdPid: pid, at: Date.now() });
    return;
  }

  // The log's --start has one-second resolution, so back off one.
  const started = new Date(Date.now() - 1000);
  await sendVendorEvents(
    udid,
    sweepSteps(from, angle, ms).map((s) => ({ atMs: s.atMs, data: hingeRecord(s.angle) }))
  );

  // The guest log lags its writer, so give the last step a moment to land. A
  // panel guess that matched the target may really be a no-op: accept silence.
  const deadline = Date.now() + (noop ? 0 : 15000);
  let reached: number | null = null;
  do {
    reached = await readLoggedAngle(udid, pid, started);
    if (reached !== null && Math.abs(reached - angle) < 0.5) break;
    if (Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
  } while (Date.now() < deadline);
  const ok = reached === null ? noop : Math.abs(reached - angle) < 0.5;
  if (!ok) {
    throw new Error(
      `hinge did not reach ${angle}°` +
        (reached === null ? ' (locationd saw no hinge input)' : ` (at ${reached}°)`)
    );
  }
  writeRecord(udid, { angle, locationdPid: pid, at: Date.now() });
}

/**
 * Rotate through Device Hub's orientation picker. Only needed where devicectl's
 * setter is ignored, i.e. on foldables.
 */
export async function setOrientationViaPicker(udid: string, orientation: string): Promise<void> {
  const token = PICKER_ORIENTATIONS[orientation];
  if (!token) throw new Error(`no orientation picker value for '${orientation}'`);
  await sendVendorEvents(udid, [{ atMs: 0, data: orientationRecord(token) }]);
}

/**
 * Read the current fold state. locationd logs every hinge input, Device Hub's
 * included, so its log is authoritative. Only the stretch since conductor last
 * set the angle is read when there is one (cheaper); with no newer input, that
 * angle stands. The lit panel is the last resort.
 */
export async function getFoldState(udid: string): Promise<FoldState> {
  return readFoldState(udid, await locationdPid(udid));
}

async function readFoldState(udid: string, pid: number | null): Promise<FoldState> {
  const state = (angle: number, source: FoldSource): FoldState => ({
    angle,
    pose: poseForAngle(angle),
    source,
  });
  if (pid !== null) {
    const recorded = readRecord(udid, pid);
    const since = recorded ? new Date(recorded.at - 1000) : undefined;
    const logged = await readLoggedAngle(udid, pid, since);
    if (logged !== null) return state(logged, 'log');
    if (recorded) return state(recorded.angle, 'set');
  }
  const displays = await listDisplays(udid).catch(() => []);
  const panel = angleFromDisplays(displays);
  if (panel !== null) return state(panel, 'panel');
  throw new Error('could not read hinge angle — is this a foldable device?');
}
