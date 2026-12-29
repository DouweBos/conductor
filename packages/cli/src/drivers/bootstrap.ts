/**
 * Driver lifecycle manager.
 *
 * Manages the underlying device driver processes:
 *   iOS:     xcodebuild test-without-building → XCTest HTTP server on port 1075
 *   macOS:   the same XCTest server built as a macOS UI test runner, on port 6075
 *   Android: adb forward + adb shell am instrument → gRPC server on port 3763
 *
 * Driver binaries are bundled inside the npm package under drivers/android/ and
 * drivers/ios/ — no separate Conductor/JVM installation required.
 */
import { execFileSync, spawn, spawnSync } from 'child_process';
import crypto from 'crypto';
import http from 'http';
import https from 'https';
import net from 'net';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { log } from '../verbose.js';
import { sleep } from '../utils.js';
import { resolveAndroidTool } from '../android/sdk.js';
import { pruneXctestAttachmentsInBackground } from './xctest-attachments.js';
import {
  findPhysicalDevice,
  resolveDeviceHost,
  terminateApp as terminateDeviceApp,
} from './devicectl.js';

// ── Platform detection ────────────────────────────────────────────────────────

export type Platform = 'ios' | 'android' | 'tvos' | 'watchos' | 'web' | 'vega' | 'roku' | 'macos';

/** Cache: deviceId → platform */
const _platformCache = new Map<string, Platform>();

export async function detectPlatform(deviceId: string): Promise<Platform> {
  if (_platformCache.has(deviceId)) return _platformCache.get(deviceId)!;

  // Web browser: "web", "web:chromium", "web:firefox", "web:webkit"
  if (deviceId === 'web' || deviceId.startsWith('web:')) {
    _platformCache.set(deviceId, 'web');
    return 'web';
  }

  // Vega (Amazon Fire TV): "vega:<serial>" (e.g. "vega:VirtualDevice")
  if (deviceId === 'vega' || deviceId.startsWith('vega:')) {
    _platformCache.set(deviceId, 'vega');
    return 'vega';
  }

  // The host Mac itself — there is only one, so it has a fixed ID.
  if (deviceId === 'macos') {
    _platformCache.set(deviceId, 'macos');
    return 'macos';
  }

  // Roku: "roku:<host>" (e.g. "roku:192.168.1.100")
  if (deviceId === 'roku' || deviceId.startsWith('roku:')) {
    _platformCache.set(deviceId, 'roku');
    return 'roku';
  }

  // Simulator UDIDs and CoreDevice identifiers share the 8-4-4-4-12 UUID shape;
  // physical devices additionally answer to their 40-hex hardware UDID.
  const appleUuidRe = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
  const appleUdidRe = /^[0-9a-f]{40}$/i;
  if (appleUuidRe.test(deviceId) || appleUdidRe.test(deviceId)) {
    // Query simctl to determine whether this UUID belongs to a tvOS/watchOS runtime
    try {
      const out = await spawnCapture('xcrun', ['simctl', 'list', 'devices', '--json']);
      const parsed = JSON.parse(out) as { devices: Record<string, Array<{ udid: string }>> };
      for (const [runtime, sims] of Object.entries(parsed.devices)) {
        if (sims.some((s) => s.udid === deviceId)) {
          const platform = simRuntimePlatform(runtime);
          _platformCache.set(deviceId, platform);
          _kindCache.set(deviceId, 'simulator');
          return platform;
        }
      }
    } catch {
      /* fall through to devicectl */
    }

    // Not a simulator — ask CoreDevice whether it's a paired physical device.
    const physical = await findPhysicalDevice(deviceId);
    if (physical) {
      _platformCache.set(deviceId, physical.platform);
      _kindCache.set(deviceId, 'physical');
      return physical.platform;
    }

    _platformCache.set(deviceId, 'ios');
    return 'ios';
  }

  // Otherwise assume Android (serial like emulator-5554 or real device)
  _platformCache.set(deviceId, 'android');
  return 'android';
}

/** Map a simctl runtime identifier to the Apple platform it runs. */
export function simRuntimePlatform(runtime: string): 'ios' | 'tvos' | 'watchos' {
  if (runtime.includes('tvOS')) return 'tvos';
  if (runtime.includes('watchOS')) return 'watchos';
  return 'ios';
}

export type DeviceKind = 'simulator' | 'physical';

/** Cache: deviceId → simulator vs physical. Populated as a side effect of detectPlatform. */
const _kindCache = new Map<string, DeviceKind>();

/**
 * Whether the device is a real one rather than a simulator. Only meaningful for
 * iOS/tvOS; everything else reports 'simulator' since the distinction is either
 * absent (web) or already encoded in the driver (Android adb, Vega).
 */
export async function detectDeviceKind(deviceId: string): Promise<DeviceKind> {
  if (_kindCache.has(deviceId)) return _kindCache.get(deviceId)!;
  const platform = await detectPlatform(deviceId);
  if (platform !== 'ios' && platform !== 'tvos') {
    _kindCache.set(deviceId, 'simulator');
    return 'simulator';
  }
  // detectPlatform records the kind for Apple devices it recognised; anything
  // still unset never matched simctl or devicectl, so treat it as a simulator.
  const kind = _kindCache.get(deviceId) ?? 'simulator';
  _kindCache.set(deviceId, kind);
  return kind;
}

/**
 * Host the XCTest driver for this device is reachable on. Simulators share the
 * host's loopback; physical devices run the driver on their own loopback, so we
 * reach them over the LAN instead.
 */
export async function resolveDriverHost(deviceId: string): Promise<string> {
  if ((await detectDeviceKind(deviceId)) !== 'physical') return '127.0.0.1';
  const device = await findPhysicalDevice(deviceId);
  if (!device) throw new Error(`Physical device ${deviceId} is no longer paired`);
  return resolveDeviceHost(device);
}

// ── Port management ───────────────────────────────────────────────────────────

const IOS_BASE_PORT = 1075;
const TVOS_BASE_PORT = 2075;
const ANDROID_BASE_PORT = 3763;
const WEB_BASE_PORT = 4075;
const VEGA_BASE_PORT = 5075;
const WATCHOS_BASE_PORT = 9075;
const MACOS_BASE_PORT = 6075;
const INPUT_BASE_PORT = 7075;
const STREAM_BASE_PORT = 8075;

const PORT_FILE = path.join(os.homedir(), '.conductor', 'ports.json');
const PORT_LOCK = PORT_FILE + '.lock';
const PORT_LOCK_TIMEOUT_MS = 5000;

interface PortState {
  assignments: Record<string, number>;
  nextIosPort: number;
  nextTvosPort: number;
  nextAndroidPort: number;
  nextWebPort: number;
  nextVegaPort: number;
  nextMacosPort?: number;
  nextWatchosPort?: number;
  /** Streaming-input WebSocket ports, keyed by deviceId — separate namespace from driver ports. */
  inputAssignments?: Record<string, number>;
  nextInputPort?: number;
  /** Streaming-video WebSocket ports, keyed by deviceId — separate namespace again. */
  streamAssignments?: Record<string, number>;
  nextStreamPort?: number;
}

function readPortState(): PortState {
  try {
    return JSON.parse(fs.readFileSync(PORT_FILE, 'utf-8')) as PortState;
  } catch {
    return {
      assignments: {},
      nextIosPort: IOS_BASE_PORT,
      nextTvosPort: TVOS_BASE_PORT,
      nextAndroidPort: ANDROID_BASE_PORT,
      nextWebPort: WEB_BASE_PORT,
      nextVegaPort: VEGA_BASE_PORT,
    };
  }
}

function writePortState(state: PortState): void {
  fs.mkdirSync(path.dirname(PORT_FILE), { recursive: true });
  fs.writeFileSync(PORT_FILE, JSON.stringify(state, null, 2));
}

async function withPortLock<T>(fn: () => T): Promise<T> {
  fs.mkdirSync(path.dirname(PORT_LOCK), { recursive: true });
  const deadline = Date.now() + PORT_LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(PORT_LOCK, 'wx');
      fs.closeSync(fd);
      try {
        return fn();
      } finally {
        try {
          fs.unlinkSync(PORT_LOCK);
        } catch {
          /* ok */
        }
      }
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw new Error('Could not acquire port registry lock');
}

/**
 * Assign and persist a driver port for a device.
 * Safe to call concurrently from multiple processes — uses a file lock.
 * iOS devices get unique ports starting from 1075; Android from 3763.
 */
export async function getDriverPort(platform: Platform, deviceId: string): Promise<number> {
  return withPortLock(() => {
    const state = readPortState();
    if (state.assignments[deviceId] !== undefined) {
      return state.assignments[deviceId];
    }
    // Ensure counters are initialised for port files created before new platform support
    if (state.nextTvosPort === undefined) state.nextTvosPort = TVOS_BASE_PORT;
    if (state.nextWebPort === undefined) state.nextWebPort = WEB_BASE_PORT;
    if (state.nextVegaPort === undefined) state.nextVegaPort = VEGA_BASE_PORT;
    if (state.nextMacosPort === undefined) state.nextMacosPort = MACOS_BASE_PORT;
    if (state.nextWatchosPort === undefined) state.nextWatchosPort = WATCHOS_BASE_PORT;
    let port: number;
    if (platform === 'ios') {
      port = state.nextIosPort++;
    } else if (platform === 'tvos') {
      port = state.nextTvosPort++;
    } else if (platform === 'watchos') {
      port = state.nextWatchosPort++;
    } else if (platform === 'web') {
      port = state.nextWebPort++;
    } else if (platform === 'vega') {
      port = state.nextVegaPort++;
    } else if (platform === 'macos') {
      port = state.nextMacosPort++;
    } else if (platform === 'roku') {
      // Roku is driven entirely over the network (ECP on the device's own port
      // 8060) — there is no host-side driver process, so no port to reserve.
      return 0;
    } else {
      port = state.nextAndroidPort++;
    }
    state.assignments[deviceId] = port;
    writePortState(state);
    return port;
  });
}

/**
 * Assign and persist a streaming-input WebSocket port for a device. Kept in a
 * separate namespace from the driver port (a device has both): the driver port
 * serves the XCUITest/gRPC HTTP surface, this one the persistent input socket.
 */
export async function getInputPort(deviceId: string): Promise<number> {
  return withPortLock(() => {
    const state = readPortState();
    if (!state.inputAssignments) state.inputAssignments = {};
    if (state.nextInputPort === undefined) state.nextInputPort = INPUT_BASE_PORT;
    if (state.inputAssignments[deviceId] !== undefined) {
      return state.inputAssignments[deviceId];
    }
    const port = state.nextInputPort++;
    state.inputAssignments[deviceId] = port;
    writePortState(state);
    return port;
  });
}

/**
 * Assign and persist a streaming-video WebSocket port for a device. Its own
 * namespace: a device has a driver port (control), an input port (pointer/key
 * frames), and this stream port (H.264 video fan-out).
 */
export async function getStreamPort(deviceId: string): Promise<number> {
  return withPortLock(() => {
    const state = readPortState();
    if (!state.streamAssignments) state.streamAssignments = {};
    if (state.nextStreamPort === undefined) state.nextStreamPort = STREAM_BASE_PORT;
    if (state.streamAssignments[deviceId] !== undefined) {
      return state.streamAssignments[deviceId];
    }
    const port = state.nextStreamPort++;
    state.streamAssignments[deviceId] = port;
    writePortState(state);
    return port;
  });
}

// ── Driver paths (bundled dev fallback + runtime download cache) ──────────────

/**
 * Walk up from __dirname to find the package root (the directory containing
 * package.json). Handles both the normal build (dist/drivers/bootstrap.js)
 * and the test build (dist-tests/src/drivers/bootstrap.js) where __dirname
 * has an extra src/ level.
 */
function findPackageRoot(): string {
  let dir = __dirname;
  while (true) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(__dirname, '..', '..');
}

const DRIVERS_CACHE_ROOT = path.join(os.homedir(), '.conductor', 'drivers');
const DRIVERS_DOWNLOAD_BASE = 'https://github.com/DouweBos/conductor/releases/download';
// Must match the tag `.github/workflows/release.yml` pushes — the two are only
// ever in sync because a release builds this file and cuts its tag from one
// commit. Releases up to v0.27.2 predate the prefix and keep their `v<version>`
// tags, which is fine — each published version only ever fetches its own tag.
const DRIVERS_TAG_PREFIX = 'cli-v';
const DRIVERS_LOCK_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes (download can be slow)
const DRIVERS_LOCK_POLL_MS = 500;

let _driversDirPromise: Promise<string> | null = null;

/**
 * Resolve the directory containing the platform driver artifacts
 * (`<dir>/{android,ios,tvos,watchos}/...`).
 *
 * Lookup order:
 *   1. Legacy bundled drivers at `<pkg-root>/drivers/` — populated by
 *      `make build` for local development.
 *   2. Runtime cache at `~/.conductor/drivers/<version>/` — downloaded
 *      on first use from the matching GitHub Release.
 */
async function getDriversDir(): Promise<string> {
  if (_driversDirPromise) return _driversDirPromise;
  _driversDirPromise = (async () => {
    const pkgRoot = findPackageRoot();
    const legacyDir = path.join(pkgRoot, 'drivers');
    if (fs.existsSync(legacyDir)) return legacyDir;
    return await ensureDriversCache(pkgRoot);
  })().catch((err) => {
    _driversDirPromise = null;
    throw err;
  });
  return _driversDirPromise;
}

/**
 * Absolute path to the injectable in-process control library
 * (`<platform>-inproc/Conductor.framework/Conductor`), built by
 * `packages/ios-inproc/tools/build-inproc-dylib.sh`. Passed to the target app
 * via SIMCTL_CHILD_DYLD_INSERT_LIBRARIES at launch. iOS and tvOS ship separate
 * builds (different simulator SDK).
 */
export async function getInprocDylibPath(platform: 'ios' | 'tvos' = 'ios'): Promise<string> {
  const dir = await getDriversDir();
  return path.join(dir, `${platform}-inproc`, 'Conductor.framework', 'Conductor');
}

/**
 * Absolute path to the host-side CoreSimulator HID injector (`ios-hid/conductor-hid`),
 * built by `packages/ios-hid/tools/build-hid.sh`. Optional: only used for live
 * held-touch drags when CONDUCTOR_IOS_HID=1 and the binary is present. Returns
 * null if it hasn't been built.
 */
export async function getHidBinaryPath(): Promise<string | null> {
  const dir = await getDriversDir().catch(() => null);
  if (!dir) return null;
  const p = path.join(dir, 'ios-hid', 'conductor-hid');
  return fs.existsSync(p) ? p : null;
}

/**
 * Absolute path to the host-side fold helper (`ios-fold/conductor-fold`), built
 * by `packages/ios-fold/tools/build-fold.sh`. Sends a foldable simulator's hinge
 * and orientation events over remote HID. Returns null if it hasn't been built.
 */
export async function getFoldHelperPath(): Promise<string | null> {
  const dir = await getDriversDir().catch(() => null);
  if (!dir) return null;
  const p = path.join(dir, 'ios-fold', 'conductor-fold');
  return fs.existsSync(p) ? p : null;
}

/**
 * Absolute path to the host-side Simulator video capture binary
 * (`ios-capture/conductor-capture`), built by
 * `packages/ios-capture/tools/build-capture.sh`. Captures the framebuffer via
 * SimulatorKit and serves a VideoToolbox H.264 Annex B stream. Returns null if
 * it hasn't been built (streaming falls back to unavailable).
 */
export async function getCaptureBinaryPath(): Promise<string | null> {
  const dir = await getDriversDir().catch(() => null);
  if (!dir) return null;
  const p = path.join(dir, 'ios-capture', 'conductor-capture');
  return fs.existsSync(p) ? p : null;
}

async function ensureDriversCache(pkgRoot: string): Promise<string> {
  const pkgJsonPath = path.join(pkgRoot, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8')) as { version: string };
  const version = pkg.version;

  const cacheDir = path.join(DRIVERS_CACHE_ROOT, version);
  const completeMarker = path.join(cacheDir, '.complete');
  if (fs.existsSync(completeMarker)) return cacheDir;

  fs.mkdirSync(DRIVERS_CACHE_ROOT, { recursive: true });

  const lockFile = path.join(DRIVERS_CACHE_ROOT, `${version}.lock`);
  await acquireDriversLock(lockFile);
  try {
    // Re-check after acquiring lock — another process may have finished.
    if (fs.existsSync(completeMarker)) return cacheDir;

    const tmpDir = path.join(DRIVERS_CACHE_ROOT, `.tmp-${version}-${process.pid}-${Date.now()}`);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    const tarball = path.join(tmpDir, 'drivers.tar.gz');
    const url = `${DRIVERS_DOWNLOAD_BASE}/${DRIVERS_TAG_PREFIX}${version}/drivers.tar.gz`;
    log(`Downloading conductor drivers v${version} from ${url}...`);
    try {
      await downloadToFile(url, tarball);
      execFileSync('tar', ['-xzf', tarball, '-C', tmpDir], { stdio: 'ignore' });
      fs.unlinkSync(tarball);

      if (fs.existsSync(cacheDir)) {
        fs.rmSync(cacheDir, { recursive: true, force: true });
      }
      fs.renameSync(tmpDir, cacheDir);
      fs.writeFileSync(completeMarker, version);
      log(`Conductor drivers v${version} ready at ${cacheDir}`);
      pruneOldDriverCaches(version);
      return cacheDir;
    } catch (err) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw new Error(
        `Failed to download conductor drivers v${version} from ${url}: ${(err as Error).message}`
      );
    }
  } finally {
    try {
      fs.unlinkSync(lockFile);
    } catch {
      /* ok */
    }
  }
}

/**
 * Remove cached driver versions other than the current one. Old CLI builds
 * would just re-download on demand, so there's no reason to keep them.
 * Errors are swallowed — pruning is best-effort and must never block startup.
 */
function pruneOldDriverCaches(currentVersion: string): void {
  try {
    for (const entry of fs.readdirSync(DRIVERS_CACHE_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === currentVersion) continue;
      if (entry.name.startsWith('.tmp-')) continue; // active concurrent extraction
      const stale = path.join(DRIVERS_CACHE_ROOT, entry.name);
      try {
        fs.rmSync(stale, { recursive: true, force: true });
        log(`Pruned stale driver cache ${stale}`);
      } catch {
        /* ok — another process may be using it */
      }
    }
  } catch {
    /* ok */
  }
}

async function acquireDriversLock(lockFile: string): Promise<void> {
  const deadline = Date.now() + DRIVERS_LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.closeSync(fd);
      return;
    } catch {
      await sleep(DRIVERS_LOCK_POLL_MS);
    }
  }
  throw new Error(`Could not acquire drivers cache lock (${lockFile})`);
}

function downloadToFile(url: string, dest: string, maxRedirects = 5): Promise<void> {
  return new Promise((resolve, reject) => {
    const fetch = (u: string, remaining: number) => {
      const req = https.get(u, (res) => {
        const status = res.statusCode ?? 0;
        if (
          (status === 301 ||
            status === 302 ||
            status === 303 ||
            status === 307 ||
            status === 308) &&
          res.headers.location
        ) {
          res.resume();
          if (remaining <= 0) {
            reject(new Error(`Too many redirects fetching ${url}`));
            return;
          }
          const next = new URL(res.headers.location, u).toString();
          fetch(next, remaining - 1);
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`HTTP ${status} for ${u}`));
          return;
        }
        const file = fs.createWriteStream(dest);
        res.pipe(file);
        file.on('finish', () => file.close((err) => (err ? reject(err) : resolve())));
        file.on('error', (err) => {
          fs.rmSync(dest, { force: true });
          reject(err);
        });
      });
      req.on('error', reject);
    };
    fetch(url, maxRedirects);
  });
}

/**
 * Install the Conductor Android driver APKs on the device.
 * Reads pre-built APKs directly from the bundled drivers directory.
 */
export async function installDriver(deviceId: string): Promise<void> {
  log(`installDriver: installing Android driver on ${deviceId}`);

  const driversDir = await getDriversDir();
  const appApk = path.join(driversDir, 'android', 'conductor-app.apk');
  const serverApk = path.join(driversDir, 'android', 'conductor-server.apk');

  if (!fs.existsSync(appApk) || !fs.existsSync(serverApk)) {
    throw new Error(
      `Conductor driver APKs not found at ${path.join(driversDir, 'android')}.\n` +
        `Run 'make package-cli' from the repo root to build and bundle the drivers.`
    );
  }

  await spawnAndWait(resolveAndroidTool('adb'), [
    '-s',
    deviceId,
    'install',
    '-r',
    '-t',
    '-g',
    appApk,
  ]);
  await spawnAndWait(resolveAndroidTool('adb'), [
    '-s',
    deviceId,
    'install',
    '-r',
    '-t',
    '-g',
    serverApk,
  ]);
  log(`installDriver: done`);
}

// ── iOS bootstrap ─────────────────────────────────────────────────────────────

const IOS_RUNNER_BUNDLE_ID = 'dev.houwert.conductor-driver-iosUITests.xctrunner';
const IOS_STARTUP_TIMEOUT_MS = 120000;
const IOS_STARTUP_POLL_MS = 500;

// Persistent cache for extracted iOS driver files (~/.conductor/ios-driver/).
// __TESTROOT__ in the xctestrun resolves to this directory, so both the xctestrun
// and the Debug-iphonesimulator/ folder must live here.
const IOS_DRIVER_CACHE = path.join(os.homedir(), '.conductor', 'ios-driver');

/**
 * Ensure the iOS driver files are extracted from the bundled zips into the cache
 * dir. Re-extracts only when the bundled xctestrun has changed (tracked by mtime).
 */
async function setupIOSDriverCache(): Promise<void> {
  const driversDir = await getDriversDir();
  const bundledXctestrun = path.join(driversDir, 'ios', 'conductor-driver-ios-config.xctestrun');
  const bundledDriverZip = path.join(driversDir, 'ios', 'conductor-driver-ios.zip');
  const bundledRunnerZip = path.join(driversDir, 'ios', 'conductor-driver-iosUITests-Runner.zip');

  if (
    !fs.existsSync(bundledXctestrun) ||
    !fs.existsSync(bundledDriverZip) ||
    !fs.existsSync(bundledRunnerZip)
  ) {
    throw new Error(
      `Conductor iOS driver files not found at ${path.join(driversDir, 'ios')}.\n` +
        `Run 'make package-cli' from the repo root to build and bundle the drivers.`
    );
  }

  const versionFile = path.join(IOS_DRIVER_CACHE, '.version');
  const xctestrunMtime = String(fs.statSync(bundledXctestrun).mtimeMs);

  let cachedMtime = '';
  try {
    cachedMtime = fs.readFileSync(versionFile, 'utf-8').trim();
  } catch {
    /* first run */
  }

  const runnerApp = path.join(
    IOS_DRIVER_CACHE,
    'Debug-iphonesimulator',
    'conductor-driver-iosUITests-Runner.app'
  );
  if (cachedMtime === xctestrunMtime && fs.existsSync(runnerApp)) return;

  log('Extracting iOS driver files to cache...');
  fs.rmSync(IOS_DRIVER_CACHE, { recursive: true, force: true });
  fs.mkdirSync(IOS_DRIVER_CACHE, { recursive: true });

  // Copy xctestrun directly
  fs.copyFileSync(
    bundledXctestrun,
    path.join(IOS_DRIVER_CACHE, 'conductor-driver-ios-config.xctestrun')
  );

  // Unzip the two .app bundles
  const appsDir = path.join(IOS_DRIVER_CACHE, 'Debug-iphonesimulator');
  await spawnAndWait('unzip', ['-q', '-o', bundledDriverZip, '-d', appsDir]);
  await spawnAndWait('unzip', ['-q', '-o', bundledRunnerZip, '-d', appsDir]);

  fs.writeFileSync(versionFile, xctestrunMtime);
  log('iOS driver cache ready');
}

/** Returns true if the iOS simulator with the given UDID is in the Booted state. */
export async function isSimulatorBooted(deviceId: string): Promise<boolean> {
  try {
    const out = await spawnCapture('xcrun', ['simctl', 'list', 'devices', 'booted', '--json']);
    const parsed = JSON.parse(out) as { devices: Record<string, Array<{ udid: string }>> };
    return Object.values(parsed.devices).some((sims) => sims.some((s) => s.udid === deviceId));
  } catch {
    return false;
  }
}

/**
 * Turn off XCTest's automatic screen capture. The driver's "test" never ends, so
 * a screen recording grows unbounded on disk (tens of GB on a long-lived session).
 */
export async function disableXctestrunScreenCapture(
  xctestrun: string,
  testTarget: string
): Promise<void> {
  const settings: Array<[string, string]> = [
    ['PreferredScreenCaptureFormat', 'screenshots'],
    ['SystemAttachmentLifetime', 'keepNever'],
    ['UserAttachmentLifetime', 'keepNever'],
  ];
  for (const [key, value] of settings) {
    await spawnAndWait('plutil', ['-replace', `${testTarget}.${key}`, '-string', value, xctestrun]);
  }
}

/** Check if something is listening on the given TCP port. */
export function isPortOpen(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    sock.setTimeout(500);
    sock.on('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => resolve(false));
    sock.on('timeout', () => {
      sock.destroy();
      resolve(false);
    });
  });
}

/**
 * Start the iOS XCTest driver via `xcodebuild test-without-building`.
 *
 * Unlike `xcrun simctl launch`, xcodebuild runs the XCTest runner as a
 * background test process — no app appears in the simulator foreground.
 * It also installs both driver apps silently via DependentProductPaths.
 *
 * The port is injected into the xctestrun EnvironmentVariables with plutil.
 */
export async function startIOSDriver(deviceId: string, port = IOS_BASE_PORT): Promise<void> {
  if (await isPortOpen(port)) {
    log(`iOS driver already running on port ${port}`);
    return;
  }

  log(`Starting iOS XCTest driver for device ${deviceId} on port ${port}`);
  await setupIOSDriverCache();
  pruneXctestAttachmentsInBackground();

  const xctestrun = path.join(IOS_DRIVER_CACHE, 'conductor-driver-ios-config.xctestrun');

  // Inject PORT into the xctestrun EnvironmentVariables so the XCTest runner
  // picks it up. Env vars on the spawn call don't reach the test process —
  // xcodebuild only passes what's declared in the xctestrun plist.
  await spawnAndWait('plutil', [
    '-replace',
    'conductor-driver-iosUITests.EnvironmentVariables.PORT',
    '-string',
    String(port),
    xctestrun,
  ]);
  await disableXctestrunScreenCapture(xctestrun, 'conductor-driver-iosUITests');

  const proc = spawn(
    'xcodebuild',
    ['test-without-building', '-xctestrun', xctestrun, '-destination', `id=${deviceId}`],
    {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    }
  );
  proc.unref();

  const deadline = Date.now() + IOS_STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(IOS_STARTUP_POLL_MS);
    if (await isPortOpen(port)) {
      log(`iOS driver ready on port ${port}`);
      return;
    }
  }

  throw new Error(
    `iOS XCTest driver did not start within ${IOS_STARTUP_TIMEOUT_MS / 1000}s on port ${port}.`
  );
}

/**
 * Stop the iOS XCTest driver by terminating the runner app.
 */
export async function stopIOSDriver(deviceId: string): Promise<void> {
  await spawnAndWait('xcrun', ['simctl', 'terminate', deviceId, IOS_RUNNER_BUNDLE_ID]);
}

// ── tvOS bootstrap ────────────────────────────────────────────────────────────

const TVOS_RUNNER_BUNDLE_ID = 'dev.houwert.conductor-driver-tvosUITests.xctrunner';
const TVOS_STARTUP_TIMEOUT_MS = 120000;
const TVOS_STARTUP_POLL_MS = 500;

// Persistent cache for extracted tvOS driver files (~/.conductor/tvos-driver/).
// __TESTROOT__ in the xctestrun resolves to this directory, so both the xctestrun
// and the Debug-appletvsimulator/ folder must live here.
const TVOS_DRIVER_CACHE = path.join(os.homedir(), '.conductor', 'tvos-driver');

/**
 * Ensure the tvOS driver files are extracted from the bundled zips into the cache
 * dir. Re-extracts only when the bundled xctestrun has changed (tracked by mtime).
 */
export async function setupTvOSDriverCache(): Promise<void> {
  const driversDir = await getDriversDir();
  const bundledXctestrun = path.join(driversDir, 'tvos', 'conductor-driver-tvos-config.xctestrun');
  const bundledDriverZip = path.join(driversDir, 'tvos', 'conductor-driver-tvos.zip');
  const bundledRunnerZip = path.join(driversDir, 'tvos', 'conductor-driver-tvosUITests-Runner.zip');

  if (
    !fs.existsSync(bundledXctestrun) ||
    !fs.existsSync(bundledDriverZip) ||
    !fs.existsSync(bundledRunnerZip)
  ) {
    throw new Error(
      `Conductor tvOS driver files not found at ${path.join(driversDir, 'tvos')}.\n` +
        `Run 'make package-cli' from the repo root to build and bundle the drivers.`
    );
  }

  const versionFile = path.join(TVOS_DRIVER_CACHE, '.version');
  const xctestrunMtime = String(fs.statSync(bundledXctestrun).mtimeMs);

  let cachedMtime = '';
  try {
    cachedMtime = fs.readFileSync(versionFile, 'utf-8').trim();
  } catch {
    /* first run */
  }

  const runnerApp = path.join(
    TVOS_DRIVER_CACHE,
    'Debug-appletvsimulator',
    'conductor-driver-tvosUITests-Runner.app'
  );
  if (cachedMtime === xctestrunMtime && fs.existsSync(runnerApp)) return;

  log('Extracting tvOS driver files to cache...');
  fs.rmSync(TVOS_DRIVER_CACHE, { recursive: true, force: true });
  fs.mkdirSync(TVOS_DRIVER_CACHE, { recursive: true });

  // Copy xctestrun directly
  fs.copyFileSync(
    bundledXctestrun,
    path.join(TVOS_DRIVER_CACHE, 'conductor-driver-tvos-config.xctestrun')
  );

  // Unzip the two .app bundles
  const appsDir = path.join(TVOS_DRIVER_CACHE, 'Debug-appletvsimulator');
  await spawnAndWait('unzip', ['-q', '-o', bundledDriverZip, '-d', appsDir]);
  await spawnAndWait('unzip', ['-q', '-o', bundledRunnerZip, '-d', appsDir]);

  fs.writeFileSync(versionFile, xctestrunMtime);
  log('tvOS driver cache ready');
}

/**
 * Start the tvOS XCTest driver via `xcodebuild test-without-building`.
 * Mirrors startIOSDriver but targets the tvOS xctestrun.
 *
 * On first launch the runner app appears in the foreground, displacing whatever
 * app the user had open. When `restoreFocusAfterLaunch` is set we ask the driver
 * to re-activate that app once the server is up; otherwise the runner stays in
 * front and commands like `inspect` run against the wrong target. The driver
 * falls back to pressing home when no candidate app is found.
 *
 * Subsequent restarts (e.g. health-check recovery) skip the restore to avoid
 * disrupting whatever the user is doing.
 */
export async function startTvOSDriver(
  deviceId: string,
  port = TVOS_BASE_PORT,
  restoreFocusAfterLaunch = false
): Promise<void> {
  if (await isPortOpen(port)) {
    log(`tvOS driver already running on port ${port}`);
    return;
  }

  log(`Starting tvOS XCTest driver for device ${deviceId} on port ${port}`);
  await setupTvOSDriverCache();
  pruneXctestAttachmentsInBackground();

  const xctestrun = path.join(TVOS_DRIVER_CACHE, 'conductor-driver-tvos-config.xctestrun');

  // Inject PORT into the xctestrun EnvironmentVariables so the XCTest runner
  // picks it up. Env vars on the spawn call don't reach the test process —
  // xcodebuild only passes what's declared in the xctestrun plist.
  await spawnAndWait('plutil', [
    '-replace',
    'conductor-driver-tvosUITests.EnvironmentVariables.PORT',
    '-string',
    String(port),
    xctestrun,
  ]);
  await disableXctestrunScreenCapture(xctestrun, 'conductor-driver-tvosUITests');

  const proc = spawn(
    'xcodebuild',
    ['test-without-building', '-xctestrun', xctestrun, '-destination', `id=${deviceId}`],
    {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    }
  );
  proc.unref();

  const deadline = Date.now() + TVOS_STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(TVOS_STARTUP_POLL_MS);
    if (await isPortOpen(port)) {
      log(`tvOS driver ready on port ${port}`);
      if (restoreFocusAfterLaunch) {
        try {
          const restored = await restoreFocusViaDriver(port);
          if (restored) {
            log(`Restored tvOS focus to ${restored}`);
          } else {
            log('Dismissed tvOS driver app (no previous app to restore)');
          }
        } catch {
          log('Could not restore tvOS focus (non-fatal)');
        }
      }
      return;
    }
  }

  throw new Error(
    `tvOS XCTest driver did not start within ${TVOS_STARTUP_TIMEOUT_MS / 1000}s on port ${port}.`
  );
}

/**
 * Stop the tvOS XCTest driver by terminating the runner app.
 */
export async function stopTvOSDriver(deviceId: string): Promise<void> {
  await spawnAndWait('xcrun', ['simctl', 'terminate', deviceId, TVOS_RUNNER_BUNDLE_ID]);
}

// ── watchOS bootstrap ─────────────────────────────────────────────────────────

const WATCHOS_RUNNER_BUNDLE_ID = 'dev.houwert.conductor-driver-watchosUITests.xctrunner';
const WATCHOS_STARTUP_TIMEOUT_MS = 180000;
const WATCHOS_STARTUP_POLL_MS = 500;

// __TESTROOT__ in the xctestrun resolves here, so the xctestrun and the
// Debug-watchsimulator/ folder must live side by side.
const WATCHOS_DRIVER_CACHE = path.join(os.homedir(), '.conductor', 'watchos-driver');

/**
 * Ensure the watchOS driver files are extracted from the bundled zips into the
 * cache dir. Re-extracts only when the bundled xctestrun has changed.
 */
export async function setupWatchOSDriverCache(): Promise<void> {
  const driversDir = await getDriversDir();
  const dir = path.join(driversDir, 'watchos');
  const bundledXctestrun = path.join(dir, 'conductor-driver-watchos-config.xctestrun');
  const bundledDriverZip = path.join(dir, 'conductor-driver-watchos.zip');
  const bundledRunnerZip = path.join(dir, 'conductor-driver-watchosUITests-Runner.zip');

  if (
    !fs.existsSync(bundledXctestrun) ||
    !fs.existsSync(bundledDriverZip) ||
    !fs.existsSync(bundledRunnerZip)
  ) {
    throw new Error(
      `Conductor watchOS driver files not found at ${dir}.\n` +
        `Run 'make package-cli' from the repo root to build and bundle the drivers.`
    );
  }

  const versionFile = path.join(WATCHOS_DRIVER_CACHE, '.version');
  const xctestrunMtime = String(fs.statSync(bundledXctestrun).mtimeMs);
  let cachedMtime = '';
  try {
    cachedMtime = fs.readFileSync(versionFile, 'utf-8').trim();
  } catch {
    /* first run */
  }

  const appsDir = path.join(WATCHOS_DRIVER_CACHE, 'Debug-watchsimulator');
  const runnerApp = path.join(appsDir, 'conductor-driver-watchosUITests-Runner.app');
  if (cachedMtime === xctestrunMtime && fs.existsSync(runnerApp)) return;

  log('Extracting watchOS driver files to cache...');
  fs.rmSync(WATCHOS_DRIVER_CACHE, { recursive: true, force: true });
  fs.mkdirSync(WATCHOS_DRIVER_CACHE, { recursive: true });
  fs.copyFileSync(
    bundledXctestrun,
    path.join(WATCHOS_DRIVER_CACHE, 'conductor-driver-watchos-config.xctestrun')
  );
  await spawnAndWait('unzip', ['-q', '-o', bundledDriverZip, '-d', appsDir]);
  await spawnAndWait('unzip', ['-q', '-o', bundledRunnerZip, '-d', appsDir]);

  fs.writeFileSync(versionFile, xctestrunMtime);
  log('watchOS driver cache ready');
}

/**
 * Start the watchOS XCTest driver via `xcodebuild test-without-building`.
 * Simulator only: a physical watch is reachable only through its paired iPhone.
 *
 * Like tvOS, the runner's host app comes to the foreground on launch, so
 * `restoreFocusAfterLaunch` re-activates the previous app (or presses the
 * Digital Crown back to the watch face).
 */
export async function startWatchOSDriver(
  deviceId: string,
  port = WATCHOS_BASE_PORT,
  restoreFocusAfterLaunch = false
): Promise<void> {
  if (await isPortOpen(port)) {
    log(`watchOS driver already running on port ${port}`);
    return;
  }

  log(`Starting watchOS XCTest driver for device ${deviceId} on port ${port}`);
  await setupWatchOSDriverCache();
  pruneXctestAttachmentsInBackground();

  const xctestrun = path.join(WATCHOS_DRIVER_CACHE, 'conductor-driver-watchos-config.xctestrun');
  await spawnAndWait('plutil', [
    '-replace',
    'conductor-driver-watchosUITests.EnvironmentVariables.PORT',
    '-string',
    String(port),
    xctestrun,
  ]);
  await disableXctestrunScreenCapture(xctestrun, 'conductor-driver-watchosUITests');

  const proc = spawn(
    'xcodebuild',
    ['test-without-building', '-xctestrun', xctestrun, '-destination', `id=${deviceId}`],
    {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    }
  );
  proc.unref();

  const deadline = Date.now() + WATCHOS_STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(WATCHOS_STARTUP_POLL_MS);
    if (await isPortOpen(port)) {
      log(`watchOS driver ready on port ${port}`);
      if (restoreFocusAfterLaunch) {
        try {
          const restored = await restoreFocusViaDriver(port);
          log(restored ? `Restored watchOS focus to ${restored}` : 'Dismissed watchOS driver app');
        } catch {
          log('Could not restore watchOS focus (non-fatal)');
        }
      }
      return;
    }
  }

  throw new Error(
    `watchOS XCTest driver did not start within ${WATCHOS_STARTUP_TIMEOUT_MS / 1000}s on port ${port}.`
  );
}

/** Stop the watchOS XCTest driver by terminating the runner app. */
export async function stopWatchOSDriver(deviceId: string): Promise<void> {
  await spawnAndWait('xcrun', ['simctl', 'terminate', deviceId, WATCHOS_RUNNER_BUNDLE_ID]);
}

// ── macOS bootstrap ───────────────────────────────────────────────────────────

const MACOS_RUNNER_APP = 'conductor-driver-macosUITests-Runner.app';
const MACOS_STARTUP_TIMEOUT_MS = 120000;
const MACOS_STARTUP_POLL_MS = 500;

// __TESTROOT__ in the xctestrun resolves to this directory, so the xctestrun and
// the Debug/ products folder both live here.
const MACOS_DRIVER_CACHE = path.join(os.homedir(), '.conductor', 'macos-driver');

/**
 * Ensure the macOS driver files are extracted from the bundled zips into the
 * cache dir. Re-extracts only when the bundled xctestrun has changed.
 */
export async function setupMacOSDriverCache(): Promise<void> {
  const driversDir = await getDriversDir();
  const bundledXctestrun = path.join(
    driversDir,
    'macos',
    'conductor-driver-macos-config.xctestrun'
  );
  const bundledDriverZip = path.join(driversDir, 'macos', 'conductor-driver-macos.zip');
  const bundledRunnerZip = path.join(
    driversDir,
    'macos',
    'conductor-driver-macosUITests-Runner.zip'
  );

  if (
    !fs.existsSync(bundledXctestrun) ||
    !fs.existsSync(bundledDriverZip) ||
    !fs.existsSync(bundledRunnerZip)
  ) {
    throw new Error(
      `Conductor macOS driver files not found at ${path.join(driversDir, 'macos')}.\n` +
        `Run 'make package-cli' from the repo root to build and bundle the drivers.`
    );
  }

  const versionFile = path.join(MACOS_DRIVER_CACHE, '.version');
  const xctestrunMtime = String(fs.statSync(bundledXctestrun).mtimeMs);

  let cachedMtime = '';
  try {
    cachedMtime = fs.readFileSync(versionFile, 'utf-8').trim();
  } catch {
    /* first run */
  }

  const runnerApp = path.join(MACOS_DRIVER_CACHE, 'Debug', MACOS_RUNNER_APP);
  if (cachedMtime === xctestrunMtime && fs.existsSync(runnerApp)) return;

  log('Extracting macOS driver files to cache...');
  fs.rmSync(MACOS_DRIVER_CACHE, { recursive: true, force: true });
  fs.mkdirSync(MACOS_DRIVER_CACHE, { recursive: true });

  fs.copyFileSync(
    bundledXctestrun,
    path.join(MACOS_DRIVER_CACHE, 'conductor-driver-macos-config.xctestrun')
  );

  const appsDir = path.join(MACOS_DRIVER_CACHE, 'Debug');
  await spawnAndWait('unzip', ['-q', '-o', bundledDriverZip, '-d', appsDir]);
  await spawnAndWait('unzip', ['-q', '-o', bundledRunnerZip, '-d', appsDir]);
  // Gatekeeper refuses to launch a quarantined ad-hoc signed runner.
  await spawnAndWait('xattr', ['-dr', 'com.apple.quarantine', appsDir]).catch(() => {});

  fs.writeFileSync(versionFile, xctestrunMtime);
  log('macOS driver cache ready');
}

/**
 * Whether macOS will ask for an admin password before UI automation can start.
 * Returns null when `automationmodetool` is unavailable (older macOS).
 */
export async function macAutomationNeedsAuth(): Promise<boolean | null> {
  try {
    const out = await spawnCapture('automationmodetool', []);
    // "This device requires user authentication…" / "…does not require…"
    return /\brequires user authentication/i.test(out) && !/does not require/i.test(out);
  } catch {
    return null;
  }
}

/**
 * The XCUITest driver takes over the real pointer and keyboard, so it's opt-in.
 * The default drives the app through Accessibility in the background.
 */
export function macosForeground(): boolean {
  return process.env.CONDUCTOR_MACOS_FOREGROUND === '1';
}

/**
 * Where ConductorAX runs from. One path for every conductor version: macOS keys the
 * Screen Recording grant to it, so a new path per version meant granting again on
 * every update. Upgrades replace the app here in place.
 */
export const MACOS_AX_HOME = path.join(os.homedir(), '.conductor', 'macos-ax', 'ConductorAX.app');

export const PRIVACY_PANES = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  screenRecording: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
} as const;

/** Exact steps to grant one permission to the running macOS driver. */
export function macosPermissionHint(
  permission: keyof typeof PRIVACY_PANES,
  appPath = macosForeground()
    ? path.join(MACOS_DRIVER_CACHE, 'Debug', MACOS_RUNNER_APP)
    : MACOS_AX_HOME
): string {
  const name = permission === 'accessibility' ? 'Accessibility' : 'Screen & System Audio Recording';
  return (
    `Allow ${appPath}\n` +
    `in System Settings ▸ Privacy & Security ▸ ${name}. If it is listed and already on, remove it\n` +
    `with "−" and add it again. Open the pane with:\n` +
    `  open '${PRIVACY_PANES[permission]}'\n` +
    'Then restart the driver: `conductor --device macos daemon-stop`.'
  );
}

/** One-time setup steps the active macOS driver needs, for error messages and docs. */
export function macosSetupHint(): string {
  if (!macosForeground()) {
    return (
      `The macOS driver needs two one-time approvals for ConductorAX (${MACOS_AX_HOME})\n` +
      'in System Settings ▸ Privacy & Security: Accessibility, and Screen & System Audio Recording\n' +
      `(for screenshots). Open them with:\n  open '${PRIVACY_PANES.accessibility}'\n` +
      `  open '${PRIVACY_PANES.screenRecording}'\n` +
      'Restart the driver after granting (`conductor --device macos daemon-stop`).'
    );
  }
  return (
    'macOS UI automation needs two one-time approvals:\n' +
    '  1. Automation Mode: run `automationmodetool enable-automationmode-without-authentication`\n' +
    '     (asks for an admin password once), or approve the password prompt when the driver starts.\n' +
    '  2. Accessibility: allow conductor-driver-macosUITests-Runner in System Settings ▸\n' +
    '     Privacy & Security ▸ Accessibility. The approval can reset after a conductor upgrade.'
  );
}

/** ConductorAX at its stable path, installed or replaced from this version's build. */
async function macosAxApp(): Promise<string> {
  const bundled = path.join(await getDriversDir(), 'macos-ax', 'ConductorAX.app');
  if (!fs.existsSync(bundled)) {
    throw new Error(
      `Conductor macOS driver not found at ${bundled}.\n` +
        `Run 'packages/macos-ax/tools/build-ax.sh' (or 'make build-macos-ax') from the repo root.`
    );
  }
  await installMacosAx(bundled, MACOS_AX_HOME);
  return MACOS_AX_HOME;
}

const axExecutable = (app: string) => path.join(app, 'Contents', 'MacOS', 'conductor-ax');

/**
 * Copy `src` over `dest` when they differ, keeping the path (and so the TCC client)
 * the same. A running copy is stopped first; the caller starts the new one.
 */
export async function installMacosAx(src: string, dest: string): Promise<boolean> {
  const realSrc = fs.realpathSync(src);
  if (fs.existsSync(dest) && filesEqual(axExecutable(realSrc), axExecutable(dest))) return false;
  const before = fs.existsSync(dest) ? signingRequirement(dest) : undefined;
  const after = signingRequirement(realSrc);
  if (!after || after.includes('cdhash')) {
    log(
      `ConductorAX at ${realSrc} is ad-hoc signed, so macOS asks for its permissions again after every ` +
        'rebuild. Build it with CONDUCTOR_SIGN_IDENTITY set to a Developer ID identity.'
    );
  } else if (before && before !== after) {
    log(
      'ConductorAX is now signed by a different identity, so macOS asks for its permissions again once.'
    );
  }
  log(`Installing ConductorAX at ${dest}`);
  await killMacosAx({ appPath: dest });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  // ditto into a sibling, then swap: a half-copied app is never at `dest`.
  const tmp = `${dest}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  await spawnAndWait('ditto', [realSrc, tmp]);
  await spawnAndWait('xattr', ['-dr', 'com.apple.quarantine', tmp]).catch(() => {});
  fs.rmSync(dest, { recursive: true, force: true });
  fs.renameSync(tmp, dest);
  return true;
}

function filesEqual(a: string, b: string): boolean {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (sa.size !== sb.size) return false;
    const hash = (f: string) =>
      crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    return hash(a) === hash(b);
  } catch {
    return false;
  }
}

/** The app's designated requirement — what macOS matches a permission grant against. */
export function signingRequirement(app: string): string | undefined {
  const res = spawnSync('codesign', ['-d', '-r-', app], { encoding: 'utf-8' });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  const m = out.match(/designated => (.*)/);
  return m?.[1].trim();
}

/**
 * Start the macOS driver. By default that's ConductorAX, which works on the
 * target app without moving the pointer or needing it in front; with
 * CONDUCTOR_MACOS_FOREGROUND=1 it's the XCUITest runner, which drives the real
 * mouse and keyboard.
 */
export async function startMacOSDriver(port = MACOS_BASE_PORT): Promise<void> {
  if (await isPortOpen(port)) {
    if (macosForeground() || !(await isStaleMacosAx(port, await macosAxApp()))) {
      log(`macOS driver already running on port ${port}`);
      return;
    }
    log(`Replacing the macOS background driver on port ${port} — it runs an older build`);
    await killMacosAx({ port });
    const deadline = Date.now() + 5000;
    while ((await isPortOpen(port)) && Date.now() < deadline) await sleep(100);
  }

  if (!macosForeground()) {
    const app = await macosAxApp();
    log(`Starting macOS background driver on port ${port}`);
    // `open` makes ConductorAX its own responsible process, so the TCC grants
    // attach to it rather than to the terminal that started conductor.
    await spawnAndWait('open', ['-n', '-g', '-a', app, '--args', '--port', String(port)]);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      await sleep(MACOS_STARTUP_POLL_MS);
      if (await isPortOpen(port)) {
        log(`macOS driver ready on port ${port}`);
        return;
      }
    }
    throw new Error(`macOS driver did not start on port ${port}.\n${macosSetupHint()}`);
  }

  log(`Starting macOS XCTest driver on port ${port}`);
  await setupMacOSDriverCache();

  if ((await macAutomationNeedsAuth()) === true) {
    log(
      'macOS will ask for an admin password to enable Automation Mode. Run ' +
        '`automationmodetool enable-automationmode-without-authentication` once to skip it.'
    );
  }

  const xctestrun = path.join(MACOS_DRIVER_CACHE, 'conductor-driver-macos-config.xctestrun');
  await spawnAndWait('plutil', [
    '-replace',
    'conductor-driver-macosUITests.EnvironmentVariables.PORT',
    '-string',
    String(port),
    xctestrun,
  ]);
  await disableXctestrunScreenCapture(xctestrun, 'conductor-driver-macosUITests');

  // The runner is a universal binary; pin the arch so xcodebuild doesn't see
  // the native and Rosetta destinations as ambiguous.
  const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  const proc = spawn(
    'xcodebuild',
    [
      'test-without-building',
      '-xctestrun',
      xctestrun,
      '-destination',
      `platform=macOS,arch=${arch}`,
    ],
    { detached: true, stdio: ['ignore', 'ignore', 'ignore'] }
  );
  proc.unref();

  const deadline = Date.now() + MACOS_STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(MACOS_STARTUP_POLL_MS);
    if (await isPortOpen(port)) {
      log(`macOS driver ready on port ${port}`);
      return;
    }
  }

  throw new Error(
    `macOS XCTest driver did not start within ${MACOS_STARTUP_TIMEOUT_MS / 1000}s on port ${port}.\n` +
      macosSetupHint()
  );
}

/**
 * True when the ConductorAX on `port` isn't the binary in `app` — one left
 * running by an older conductor version or from before a rebuild.
 */
async function isStaleMacosAx(port: number, app: string): Promise<boolean> {
  const status = await new Promise<Record<string, unknown> | null>((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/status', timeout: 2000 }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body) as Record<string, unknown>);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
  if (status?.mode !== 'background') return false;
  // Older helpers don't report their binary.
  if (typeof status.executable !== 'string' || typeof status.built !== 'number') return true;
  try {
    const want = fs.realpathSync(path.join(app, 'Contents', 'MacOS', 'conductor-ax'));
    const builtAt = fs.statSync(want).mtimeMs / 1000;
    return fs.realpathSync(status.executable) !== want || Math.abs(builtAt - status.built) > 1;
  } catch {
    return true;
  }
}

/** True when the background driver on `port` runs an older build than the one installed. */
export async function isStaleMacOSDriver(port: number): Promise<boolean> {
  if (macosForeground()) return false;
  return isStaleMacosAx(port, await macosAxApp());
}

/** Every running ConductorAX, whichever conductor version or path it came from. */
/**
 * Stop the ConductorAX listening on `port`, or every one running from `appPath`.
 * Never all of them: another conductor (Argus's bundled copy, another version)
 * may be driving the Mac through its own.
 */
async function killMacosAx(target: { port: number } | { appPath: string }): Promise<void> {
  if ('appPath' in target) {
    const exe = path.join(target.appPath, 'Contents', 'MacOS', 'conductor-ax');
    await spawnAndWait('pkill', ['-f', `^${exe.replace(/[.[\]()*+?^$|\\]/g, '\\$&')}( |$)`]).catch(
      () => {}
    );
    return;
  }
  const pids = (
    spawnSync('lsof', ['-nP', `-iTCP:${target.port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf-8' })
      .stdout ?? ''
  )
    .split('\n')
    .map(Number)
    .filter((pid) => pid > 0);
  for (const pid of pids) {
    const cmd =
      spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf-8' }).stdout ?? '';
    if (/\/ConductorAX\.app\/Contents\/MacOS\/conductor-ax/.test(cmd)) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
  }
}

/** Stop the macOS driver on `port`; xcodebuild exits with its runner. */
export async function stopMacOSDriver(port = MACOS_BASE_PORT): Promise<void> {
  // Match full executable paths — a bare name would also hit any shell whose
  // command line merely mentions it.
  const runner = path.join(MACOS_DRIVER_CACHE, 'Debug', MACOS_RUNNER_APP, 'Contents', 'MacOS');
  await spawnAndWait('pkill', ['-f', `^${runner}/`]).catch(() => {});
  await killMacosAx({ port });
}

// ── Physical device bootstrap ─────────────────────────────────────────────────

const DEVICE_STARTUP_TIMEOUT_MS = 300000;
const DEVICE_STARTUP_POLL_MS = 1000;

/**
 * Resolve the Apple Developer team to sign the driver with.
 *
 * Unlike simulators, a real device only runs code signed for a team it's
 * provisioned against, and we can't ship a signed driver — it has to be built
 * on the user's machine with their credentials.
 */
export async function resolveTeamId(): Promise<string> {
  const fromEnv = process.env.CONDUCTOR_TEAM_ID?.trim();
  if (fromEnv) return fromEnv;

  // Fall back to the keychain when there's exactly one development team, which
  // is the common single-account setup.
  let identities: string;
  try {
    identities = await spawnCapture('security', ['find-identity', '-v', '-p', 'codesigning']);
  } catch {
    identities = '';
  }
  const teams = new Set(
    [...identities.matchAll(/"Apple Development:[^"]*\(([A-Z0-9]{10})\)"/g)].map((m) => m[1])
  );
  if (teams.size === 1) return [...teams][0];

  throw new Error(
    teams.size === 0
      ? 'No "Apple Development" signing identity found. Running on a physical device needs one — ' +
          'sign in to Xcode ▸ Settings ▸ Accounts, then set CONDUCTOR_TEAM_ID=<team> if you have several teams.'
      : `Multiple development teams found (${[...teams].join(', ')}). ` +
          'Set CONDUCTOR_TEAM_ID=<team> to pick one.'
  );
}

/** Where the signed device driver for a given platform + team is cached. */
function deviceDriverCache(platform: 'ios' | 'tvos', teamId: string): string {
  return path.join(os.homedir(), '.conductor', `${platform}-driver-device`, teamId);
}

/**
 * Build and sign the XCTest driver for a physical device.
 *
 * The bundled simulator builds are unsigned and the wrong slice, so the driver
 * is compiled from the sources shipped alongside them. Building against the
 * device (rather than a generic destination) lets Xcode register it with the
 * team's provisioning profile on first run.
 */
async function setupDeviceDriver(
  deviceId: string,
  platform: 'ios' | 'tvos',
  teamId: string
): Promise<string> {
  const driversDir = await getDriversDir();
  const projectDir = path.join(driversDir, 'ios-driver-src');
  const project = path.join(projectDir, 'conductor-driver-ios.xcodeproj');
  if (!fs.existsSync(project)) {
    throw new Error(
      `Conductor driver sources not found at ${projectDir}.\n` +
        `Physical devices need a locally signed driver build. Run 'make package-drivers-tarball' ` +
        `from the repo root, or reinstall conductor to fetch a driver bundle that includes sources.`
    );
  }

  const cache = deviceDriverCache(platform, teamId);
  const scheme = platform === 'tvos' ? 'conductor-driver-tvos' : 'conductor-driver-ios';

  // Rebuild when the sources or the signing team change; the xctestrun naming
  // is derived from the SDK so glob for it rather than hardcoding a version.
  const stamp = path.join(cache, '.version');
  const sourceMtime = String(fs.statSync(path.join(project, 'project.pbxproj')).mtimeMs);
  let cached = '';
  try {
    cached = fs.readFileSync(stamp, 'utf-8').trim();
  } catch {
    /* first run */
  }
  if (cached === sourceMtime && findDeviceXctestrun(cache)) return findDeviceXctestrun(cache)!;

  log(`Building signed ${platform} driver for team ${teamId} (first run takes a few minutes)...`);
  const args = [
    'build-for-testing',
    '-project',
    project,
    '-scheme',
    scheme,
    '-destination',
    `id=${deviceId}`,
    '-derivedDataPath',
    cache,
    '-allowProvisioningUpdates',
    `DEVELOPMENT_TEAM=${teamId}`,
  ];

  // The first build for a team creates provisioning profiles as a side effect,
  // and Xcode regularly references one before it lands on disk ("Build input
  // file cannot be found: ….mobileprovision"). The profile exists by the retry.
  try {
    await spawnCaptureAll('xcodebuild', args);
  } catch (first) {
    log(`Driver build failed, retrying once: ${first instanceof Error ? first.message : first}`);
    try {
      await spawnCaptureAll('xcodebuild', args);
    } catch (retry) {
      throw new Error(
        `Could not build the ${platform} driver for team ${teamId}.\n` +
          `${retry instanceof Error ? retry.message : String(retry)}\n` +
          `Check that the device is registered to the team and that Xcode has an account for it.`
      );
    }
  }

  const xctestrun = findDeviceXctestrun(cache);
  if (!xctestrun) {
    throw new Error(`Driver build for ${platform} produced no xctestrun under ${cache}`);
  }
  fs.writeFileSync(stamp, sourceMtime);
  log(`${platform} device driver ready`);
  return xctestrun;
}

/** Locate the xctestrun a device build produced — its name embeds the SDK version. */
function findDeviceXctestrun(cache: string): string | null {
  const products = path.join(cache, 'Build', 'Products');
  try {
    const match = fs.readdirSync(products).find((f) => f.endsWith('.xctestrun'));
    return match ? path.join(products, match) : null;
  } catch {
    return null;
  }
}

/**
 * Start the XCTest driver on a physical iOS/tvOS device.
 *
 * Mirrors startIOSDriver, with two differences forced by real hardware: the
 * driver is built and signed locally, and it binds every interface because the
 * device's loopback isn't shared with the host.
 */
export async function startDeviceDriver(
  deviceId: string,
  platform: 'ios' | 'tvos',
  port: number
): Promise<void> {
  const host = await resolveDriverHost(deviceId);
  if (await isPortOpen(port, host)) {
    log(`${platform} device driver already running on ${host}:${port}`);
    return;
  }

  const device = await findPhysicalDevice(deviceId);
  if (device && !device.developerModeEnabled) {
    throw new Error(
      `Developer Mode is disabled on "${device.name}". ` +
        `Enable it in Settings ▸ Privacy & Security ▸ Developer Mode and re-pair the device.`
    );
  }

  const teamId = await resolveTeamId();
  const xctestrun = await setupDeviceDriver(deviceId, platform, teamId);

  const testTarget =
    platform === 'tvos' ? 'conductor-driver-tvosUITests' : 'conductor-driver-iosUITests';
  await spawnAndWait('plutil', [
    '-replace',
    `${testTarget}.EnvironmentVariables.PORT`,
    '-string',
    String(port),
    xctestrun,
  ]);
  // The host reaches the driver over the network, so it can't bind loopback-only.
  await spawnAndWait('plutil', [
    '-replace',
    `${testTarget}.EnvironmentVariables.BIND_ALL`,
    '-string',
    '1',
    xctestrun,
  ]);
  await disableXctestrunScreenCapture(xctestrun, testTarget);

  log(`Starting ${platform} driver on ${device?.name ?? deviceId} (${host}:${port})`);
  const proc = spawn(
    'xcodebuild',
    ['test-without-building', '-xctestrun', xctestrun, '-destination', `id=${deviceId}`],
    { detached: true, stdio: ['ignore', 'ignore', 'ignore'] }
  );
  proc.unref();

  const deadline = Date.now() + DEVICE_STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(DEVICE_STARTUP_POLL_MS);
    if (await isPortOpen(port, host)) {
      log(`${platform} device driver ready on ${host}:${port}`);
      return;
    }
  }

  throw new Error(
    `${platform} XCTest driver did not start within ${DEVICE_STARTUP_TIMEOUT_MS / 1000}s ` +
      `on ${host}:${port}. Check that the device is awake and on the same network.`
  );
}

/** Stop the driver on a physical device by killing the runner process. */
export async function stopDeviceDriver(deviceId: string, platform: 'ios' | 'tvos'): Promise<void> {
  const bundleId = platform === 'tvos' ? TVOS_RUNNER_BUNDLE_ID : IOS_RUNNER_BUNDLE_ID;
  await terminateDeviceApp(deviceId, bundleId).catch(() => {});
}

// ── Android bootstrap ─────────────────────────────────────────────────────────

const ANDROID_STARTUP_TIMEOUT_MS = 30000;
const ANDROID_STARTUP_POLL_MS = 500;
const CONDUCTOR_INSTRUMENTATION_CLASS = 'dev.houwert.conductor.ConductorDriverService#grpcServer';
const CONDUCTOR_TEST_RUNNER = 'dev.houwert.conductor.test/androidx.test.runner.AndroidJUnitRunner';

/**
 * Start the Android gRPC driver for the given device.
 * Runs: adb -s <id> forward tcp:3763 tcp:3763 + adb shell am instrument
 */
export async function startAndroidDriver(
  deviceId: string,
  port = ANDROID_BASE_PORT
): Promise<void> {
  if (await isPortOpen(port)) {
    log(`Android driver already running on port ${port}`);
    return;
  }

  log(`Starting Android driver for device ${deviceId} on port ${port}`);

  // Step 1: ADB port forward
  await spawnAndWait(resolveAndroidTool('adb'), [
    '-s',
    deviceId,
    'forward',
    `tcp:${port}`,
    `tcp:${port}`,
  ]);

  // Step 2: Get device API level to decide instrumentation flags
  const apiResult = await spawnCapture(resolveAndroidTool('adb'), [
    '-s',
    deviceId,
    'shell',
    'getprop ro.build.version.sdk',
  ]);
  const apiLevel = parseInt(apiResult.trim(), 10);
  const mFlag = apiLevel >= 26 ? ['-m'] : [];

  // Step 3: Start instrumentation in background (it blocks the shell, so detach)
  const instrArgs = [
    '-s',
    deviceId,
    'shell',
    'am',
    'instrument',
    '-w',
    ...mFlag,
    '-e',
    'debug',
    'false',
    '-e',
    'class',
    CONDUCTOR_INSTRUMENTATION_CLASS,
    '-e',
    'port',
    String(port),
    CONDUCTOR_TEST_RUNNER,
  ];

  const proc = spawn(resolveAndroidTool('adb'), instrArgs, {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  proc.unref();

  // Wait for gRPC port to open
  const deadline = Date.now() + ANDROID_STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(ANDROID_STARTUP_POLL_MS);
    if (await isPortOpen(port)) {
      log(`Android driver ready on port ${port}`);
      return;
    }
  }

  throw new Error(
    `Android driver did not start within ${ANDROID_STARTUP_TIMEOUT_MS / 1000}s on port ${port}.\n` +
      `Make sure the Conductor driver APK is installed on device ${deviceId}.\n` +
      `Try running: conductor install --device ${deviceId}`
  );
}

export async function stopAndroidDriver(deviceId: string, port = ANDROID_BASE_PORT): Promise<void> {
  await spawnAndWait(resolveAndroidTool('adb'), [
    '-s',
    deviceId,
    'shell',
    'am',
    'force-stop',
    'dev.houwert.conductor',
  ]).catch(() => {});
  await spawnAndWait(resolveAndroidTool('adb'), [
    '-s',
    deviceId,
    'forward',
    '--remove',
    `tcp:${port}`,
  ]).catch(() => {});
}

// ── Web bootstrap ────────────────────────────────────────────────────────────

/**
 * Extract the browser name from a web device ID.
 * "web" → "chromium", "web:firefox" → "firefox", "web:webkit" → "webkit"
 *
 * Also handles instance-qualified IDs:
 * "web:chromium:abc1" → "chromium", "web:firefox:abc1" → "firefox"
 */
export function webBrowserName(deviceId: string): 'chromium' | 'firefox' | 'webkit' {
  if (deviceId.startsWith('web:')) {
    const browser = deviceId.slice(4).split(':')[0];
    if (browser === 'firefox' || browser === 'webkit') return browser;
  }
  return 'chromium';
}

/**
 * Generate a unique web session ID for parallel browser instances.
 * Format: "web:<browser>:<8-hex-char-id>"
 */
export function generateWebSessionId(
  browserName: 'chromium' | 'firefox' | 'webkit' = 'chromium'
): string {
  const id = crypto.randomBytes(4).toString('hex');
  return `web:${browserName}:${id}`;
}

/**
 * True when the device ID refers to a web browser but does NOT include
 * an instance qualifier — i.e. "web" or "web:<browser>" but not "web:<browser>:<id>".
 */
export function isUnqualifiedWebId(deviceId: string): boolean {
  if (deviceId === 'web') return true;
  if (!deviceId.startsWith('web:')) return false;
  return deviceId.split(':').length === 2;
}

/**
 * Check whether a Playwright browser is installed for the current playwright-core version.
 * Returns true if the executable exists, false otherwise.
 */
export function isPlaywrightBrowserInstalled(
  browserName: 'chromium' | 'firefox' | 'webkit'
): boolean {
  try {
    // Dynamic import to avoid pulling playwright-core into every code path
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pw = require('playwright-core') as typeof import('playwright-core');
    const execPath = pw[browserName].executablePath();
    return fs.existsSync(execPath);
  } catch {
    return false;
  }
}

/**
 * Install a Playwright browser if not already present.
 * Shells out to `npx playwright-core install <browser>` which downloads the
 * version-matched browser binary to the default cache (~/.cache/ms-playwright).
 */
export async function ensurePlaywrightBrowser(
  browserName: 'chromium' | 'firefox' | 'webkit',
  logger: (msg: string) => void = log
): Promise<void> {
  if (isPlaywrightBrowserInstalled(browserName)) {
    logger(`Playwright ${browserName} is already installed`);
    return;
  }

  logger(`Installing Playwright ${browserName} browser...`);

  // Use the playwright-core CLI to install the browser.
  // Resolve the playwright-core binary from node_modules.
  const pwCoreBin = path.join(
    path.dirname(require.resolve('playwright-core/package.json')),
    'cli.js'
  );

  await new Promise<void>((resolve, reject) => {
    const proc = spawn(process.execPath, [pwCoreBin, 'install', browserName], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    proc.stdout?.on('data', (chunk: Buffer) => {
      const line = chunk.toString().trim();
      if (line) logger(line);
    });
    proc.on('close', (code) => {
      if (code === 0) {
        logger(`Playwright ${browserName} installed successfully`);
        resolve();
      } else {
        reject(
          new Error(
            `Failed to install Playwright ${browserName} (exit ${code}).\n${stderr.trim()}\n` +
              `You can install manually: npx playwright-core install ${browserName}`
          )
        );
      }
    });
    proc.on('error', (err) => {
      reject(
        new Error(
          `Failed to run Playwright installer: ${err.message}\n` +
            `You can install manually: npx playwright-core install ${browserName}`
        )
      );
    });
  });
}

/**
 * Stop the web driver by sending a shutdown request to its HTTP server.
 */
export async function stopWebDriver(port: number): Promise<void> {
  return new Promise((resolve) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: '/shutdown', method: 'POST' },
      () => resolve()
    );
    req.on('error', () => resolve());
    req.end();
  });
}

/**
 * Uninstall the Conductor driver app(s) from the device.
 */
export async function uninstallDriver(deviceId: string, platform: Platform): Promise<void> {
  log(`uninstallDriver: removing ${platform} driver from ${deviceId}`);
  if (platform === 'web' || platform === 'macos') {
    // Web has no persistent driver to uninstall — the browser is managed by the daemon.
    // Stopping the web server is handled by the daemon cleanup. The macOS runner
    // runs straight out of the driver cache, so there's nothing installed either.
    return;
  } else if (platform === 'ios') {
    await spawnAndWait('xcrun', [
      'simctl',
      'uninstall',
      deviceId,
      'dev.houwert.conductor-driver-iosUITests.xctrunner',
    ]).catch(() => {});
  } else if (platform === 'tvos') {
    await spawnAndWait('xcrun', ['simctl', 'uninstall', deviceId, TVOS_RUNNER_BUNDLE_ID]).catch(
      () => {}
    );
  } else if (platform === 'watchos') {
    await spawnAndWait('xcrun', ['simctl', 'uninstall', deviceId, WATCHOS_RUNNER_BUNDLE_ID]).catch(
      () => {}
    );
  } else {
    await spawnAndWait(resolveAndroidTool('adb'), [
      '-s',
      deviceId,
      'uninstall',
      'dev.houwert.conductor',
    ]).catch(() => {});
    await spawnAndWait(resolveAndroidTool('adb'), [
      '-s',
      deviceId,
      'uninstall',
      'dev.houwert.conductor.test',
    ]).catch(() => {});
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Ask the driver to restore foreground focus to whatever app was active before
 * the runner launched. Returns the bundle ID that was activated, or null when
 * the driver fell back to pressing home because no previous app was found.
 */
function restoreFocusViaDriver(port: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: '127.0.0.1',
      port,
      path: '/restoreFocus',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': 0 },
    };
    const req = http.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        if (!res.statusCode || res.statusCode >= 300) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        try {
          const body = Buffer.concat(chunks).toString('utf-8');
          const parsed = JSON.parse(body) as { restoredBundleId?: string };
          resolve(parsed.restoredBundleId ? parsed.restoredBundleId : null);
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function spawnAndWait(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: 'ignore' });
    proc.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(' ')} exited ${code}`))
    );
    proc.on('error', reject);
  });
}

/**
 * Run a command, and on failure reject with the tail of its output. Used for
 * xcodebuild, where the exit code alone tells the user nothing actionable.
 */
function spawnCaptureAll(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const append = (chunk: Buffer) => {
      out += chunk.toString();
    };
    proc.stdout?.on('data', append);
    proc.stderr?.on('data', append);
    proc.on('close', (code) => {
      if (code === 0) return resolve(out);
      const errors = out
        .split('\n')
        .filter((l) => l.includes('error:'))
        .slice(0, 5)
        .join('\n');
      reject(new Error(`${cmd} exited ${code}${errors ? `:\n${errors}` : ''}`));
    });
    proc.on('error', reject);
  });
}

function spawnCapture(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    proc.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    proc.on('close', (code) =>
      code === 0 ? resolve(out) : reject(new Error(`${cmd} failed (${code})`))
    );
    proc.on('error', reject);
  });
}
