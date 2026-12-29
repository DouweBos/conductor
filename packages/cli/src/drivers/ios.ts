/**
 * Direct HTTP client for the Conductor iOS XCTest driver.
 * The driver runs inside the simulator at http://127.0.0.1:1075 (or custom port).
 *
 * Protocol: plain HTTP REST with JSON bodies.
 * Endpoints map directly to XCUITest actions — no JVM required.
 */
import http from 'http';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { spawn, ChildProcess } from 'child_process';
import * as devicectl from './devicectl.js';

export interface AXFrame {
  X: number;
  Y: number;
  Width: number;
  Height: number;
}

export interface AXElement {
  identifier: string;
  frame: AXFrame;
  value?: string;
  title?: string;
  label: string;
  elementType: number;
  enabled: boolean;
  selected: boolean;
  hasFocus: boolean;
  placeholderValue?: string;
  /** Accessibility hint — populated by the driver when available. */
  hint?: string;
  children?: AXElement[];
}

export interface IOSViewHierarchy {
  axElement: AXElement;
  depth: number;
  /** macOS background driver: why the tree may be stale (e.g. the window is covered). */
  warning?: string;
  /** macOS background driver: the driven window's title and page URL, and its pixels per point. */
  windowTitle?: string;
  url?: string;
  scale?: number;
}

export interface IOSDeviceInfo {
  widthPoints: number;
  heightPoints: number;
  widthPixels: number;
  heightPixels: number;
}

/**
 * Buttons the XCTest driver's /pressButton accepts. Everything past `playPause`
 * is tvOS-only and needs a newer OS than the base remote buttons — the driver
 * reports a precondition error when the device is too old.
 */
export type IOSButton =
  | 'home'
  | 'lock'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'select'
  | 'menu'
  | 'playPause'
  | 'pageUp'
  | 'pageDown'
  | 'guide'
  | 'tvProvider'
  | 'oneTwoThree'
  | 'fourColors'
  // watchOS: Digital Crown rotation, Action Button (Ultra), double-tap hand gesture.
  | 'crownUp'
  | 'crownDown'
  | 'action'
  | 'doubleTap'
  | 'back';

/** Result of a direct single-element query against the XCTest runner. */
export interface IOSQueryElementResult {
  found: boolean;
  /** 0 = none, 1 = exactly one, 2 = two-or-more (ambiguous). */
  matchCount: number;
  node?: AXElement;
}

/**
 * How long a captured view hierarchy may be reused. Bounds the staleness of a
 * cached snapshot when the screen changes without a driver-issued command
 * (timer-driven UI, async animation). Mirrors the equivalent cache TTL in the
 * agent-device runner.
 */
const HIERARCHY_CACHE_TTL_MS = 750;

export class IOSDriver {
  private _recordingProcess: ChildProcess | null = null;
  /**
   * Short-lived cache of the most recent view hierarchy, keyed by request
   * params. Only served when the caller explicitly opts in (e.g. the first
   * probe of a wait loop) and dropped by any UI-mutating command, so polling
   * loops and post-action reads always see a fresh tree.
   */
  private hierarchyCache: { key: string; value: IOSViewHierarchy; at: number } | null = null;

  constructor(
    private readonly port = 1075,
    private readonly host = '127.0.0.1',
    readonly deviceId?: string,
    readonly platform: 'ios' | 'tvos' | 'watchos' | 'macos' = 'ios',
    /**
     * Physical devices route app lifecycle through devicectl instead of simctl,
     * and can't offer the simulator-only conveniences (clipboard, location,
     * TCC pre-approval, video capture).
     */
    readonly isPhysical = false
  ) {}

  /** Platform name for error messages: MacDriver and tvOS share this client. */
  protected get driverLabel(): string {
    return { ios: 'iOS', tvos: 'tvOS', watchos: 'watchOS', macos: 'macOS' }[this.platform];
  }

  /** Reject a simulator-only operation with a message that names the alternative. */
  private unsupportedOnDevice(operation: string, alternative?: string): never {
    throw new Error(
      `${operation} is not supported on physical ${this.platform === 'tvos' ? 'tvOS' : 'iOS'} devices` +
        (alternative ? ` — ${alternative}` : '') +
        '.'
    );
  }

  /** Extra headers on every driver request. */
  protected requestHeaders(): Record<string, string> {
    return {};
  }

  protected request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown
  ): Promise<{ status: number; data: Buffer }> {
    return new Promise((resolve, reject) => {
      const bodyBuf = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf-8') : undefined;
      const options: http.RequestOptions = {
        hostname: this.host,
        port: this.port,
        path,
        method,
        headers: {
          ...this.requestHeaders(),
          ...(bodyBuf
            ? { 'Content-Type': 'application/json', 'Content-Length': bodyBuf.length }
            : {}),
        },
      };

      const req = http.request(options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, data: Buffer.concat(chunks) }));
        res.on('error', reject);
      });

      req.setTimeout(30000, () => {
        req.destroy(new Error(`${this.driverLabel} driver request timed out: ${method} ${path}`));
      });
      req.on('error', reject);

      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  protected async post(path: string, body: unknown): Promise<void> {
    const { status, data } = await this.request('POST', `/${path}`, body);
    if (status < 200 || status >= 300) {
      throw new Error(
        `${this.driverLabel} driver ${path} failed (HTTP ${status}): ${data.toString('utf-8').slice(0, 200)}`
      );
    }
  }

  protected async get<T>(path: string): Promise<T> {
    const { status, data } = await this.request('GET', `/${path}`);
    if (status < 200 || status >= 300) {
      throw new Error(
        `${this.driverLabel} driver GET ${path} failed (HTTP ${status}): ${data.toString('utf-8').slice(0, 200)}`
      );
    }
    return JSON.parse(data.toString('utf-8')) as T;
  }

  private requireDeviceId(): string {
    if (!this.deviceId) throw new Error('IOSDriver: deviceId is required for this operation');
    return this.deviceId;
  }

  /** Drop the cached view hierarchy — call after any command that mutates the UI. */
  protected invalidateHierarchyCache(): void {
    this.hierarchyCache = null;
  }

  protected simctl(args: string[], childEnv?: Record<string, string>): Promise<void> {
    const _id = this.requireDeviceId();
    return new Promise((resolve, reject) => {
      const proc = spawn('xcrun', ['simctl', ...args], {
        stdio: 'ignore',
        env: childEnv ? this.launchEnv(childEnv) : undefined,
      });
      proc.on('close', (code) =>
        code === 0 ? resolve() : reject(new Error(`xcrun simctl ${args[0]} failed (exit ${code})`))
      );
      proc.on('error', reject);
    });
  }

  /**
   * Build the env for a `simctl launch` that must forward vars into the target
   * app. `simctl` copies `SIMCTL_CHILD_*` vars into the app's real environment at
   * exec() — the only path dyld honours for restricted vars like
   * DYLD_INSERT_LIBRARIES. Inherited SIMCTL_CHILD_* are stripped first so stale
   * values (from a parent shell) can't override ours and silently break injection.
   */
  private launchEnv(childEnv: Record<string, string>): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('SIMCTL_CHILD_')) delete env[key];
    }
    for (const [key, value] of Object.entries(childEnv)) {
      env[`SIMCTL_CHILD_${key}`] = value;
    }
    return env;
  }

  protected simctlCapture(args: string[]): Promise<string> {
    this.requireDeviceId();
    return new Promise((resolve, reject) => {
      const proc = spawn('xcrun', ['simctl', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      proc.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString();
      });
      proc.stderr?.on('data', (chunk: Buffer) => {
        err += chunk.toString();
      });
      proc.on('close', (code) =>
        code === 0
          ? resolve(out.trim())
          : reject(new Error(`xcrun simctl ${args[0]} failed: ${err.trim()}`))
      );
      proc.on('error', reject);
    });
  }

  async isAlive(): Promise<boolean> {
    try {
      const { status } = await this.request('GET', '/status');
      return status >= 200 && status < 300;
    } catch {
      return false;
    }
  }

  async deviceInfo(): Promise<IOSDeviceInfo> {
    return this.get<IOSDeviceInfo>('deviceInfo');
  }

  async tap(x: number, y: number, duration?: number): Promise<void> {
    await this.post('touch', { x, y, ...(duration !== undefined ? { duration } : {}) });
    this.invalidateHierarchyCache();
  }

  async swipe(
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    duration: number,
    appIds?: string[]
  ): Promise<void> {
    await this.post('swipe', {
      startX,
      startY,
      endX,
      endY,
      duration,
      ...(appIds ? { appIds } : {}),
    });
    this.invalidateHierarchyCache();
  }

  /**
   * Multi-finger gesture playback. `paths` is one entry per finger; each entry's
   * `steps` are the (x, y, dt) frames making up that finger's path. The driver
   * synthesizes a multi-finger XCSynthesizedEventRecord when paths.length > 1.
   * `dt` is the delay in seconds since the previous step (or the initial offset
   * for the first step).
   */
  async gesturePath(
    paths: Array<{ steps: Array<{ x: number; y: number; dt: number }> }>
  ): Promise<void> {
    await this.post('gesturePath', { paths });
  }

  async inputText(text: string, appIds: string[] = []): Promise<void> {
    await this.post('inputText', { text, appIds });
    this.invalidateHierarchyCache();
  }

  async pressKey(key: 'delete' | 'return' | 'enter' | 'tab' | 'space'): Promise<void> {
    await this.post('pressKey', { key });
    this.invalidateHierarchyCache();
  }

  async pressButton(button: IOSButton, duration?: number): Promise<void> {
    await this.post('pressButton', {
      button,
      ...(duration !== undefined ? { duration } : {}),
    });
    this.invalidateHierarchyCache();
  }

  /**
   * Turn the watchOS Digital Crown. `rotations` is in full turns (half a turn
   * scrolls about one screen); 'up' moves content toward its top.
   */
  async rotateCrown(direction: 'up' | 'down', rotations = 0.5): Promise<void> {
    await this.post('pressButton', {
      button: direction === 'up' ? 'crownUp' : 'crownDown',
      rotations,
    });
    this.invalidateHierarchyCache();
  }

  async launchApp(
    bundleId: string,
    args?: Record<string, string>,
    inject?: { dylibPath: string; inprocPort: number }
  ): Promise<void> {
    const argPairs: string[] = [];
    for (const [key, value] of Object.entries(args ?? {})) {
      argPairs.push(`-${key}`, value);
    }

    if (this.isPhysical && (inject || argPairs.length > 0)) {
      // devicectl is the device-side equivalent of `simctl launch`: it takes
      // both launch arguments and an environment dictionary.
      const deviceId = this.requireDeviceId();
      await devicectl.launchApp(
        deviceId,
        bundleId,
        argPairs,
        inject
          ? {
              DYLD_INSERT_LIBRARIES: inject.dylibPath,
              CONDUCTOR_INPROC_PORT: String(inject.inprocPort),
            }
          : undefined
      );
    } else if (inject) {
      // Injection requires simctl launch with SIMCTL_CHILD_ env — the XCTest
      // /launchApp path only activates and can't set environment.
      const deviceId = this.requireDeviceId();
      await this.simctl(['terminate', deviceId, bundleId]).catch(() => {});
      await this.simctl(
        ['launch', '--terminate-running-process', deviceId, bundleId, ...argPairs],
        {
          DYLD_INSERT_LIBRARIES: inject.dylibPath,
          CONDUCTOR_INPROC_PORT: String(inject.inprocPort),
        }
      );
    } else if (argPairs.length > 0) {
      const deviceId = this.requireDeviceId();
      // xctest /launchApp doesn't support launch args — use simctl
      await this.simctl(['terminate', deviceId, bundleId]).catch(() => {});
      await this.simctl(['launch', '--terminate-running-process', deviceId, bundleId, ...argPairs]);
    } else {
      await this.post('launchApp', { bundleId });
    }
    this.invalidateHierarchyCache();
  }

  async terminateApp(appId: string): Promise<void> {
    await this.post('terminateApp', { appId });
    this.invalidateHierarchyCache();
  }

  async clearAppState(bundleId: string): Promise<void> {
    const deviceId = this.requireDeviceId();
    if (this.isPhysical) {
      // No get_app_container on device, so there's no bundle to reinstall from;
      // the caller has to supply the .app again via install-app.
      await devicectl.uninstallApp(deviceId, bundleId);
      this.invalidateHierarchyCache();
      return;
    }
    // Terminate first to prevent app from saving state after clear
    await this.simctl(['terminate', deviceId, bundleId]).catch(() => {});
    // Capture the .app bundle path before uninstalling — uninstall deletes the UUID directory
    // so the path is invalid by the time we need to reinstall from it.
    const appPath = await this.simctlCapture(['get_app_container', deviceId, bundleId, 'app']);

    // Copy the .app bundle to a temp dir so it survives the uninstall
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'conductor-clear-state-'));
    const tmpAppPath = path.join(tmpDir, path.basename(appPath));
    try {
      await fs.cp(appPath, tmpAppPath, { recursive: true });
      await this.simctl(['uninstall', deviceId, bundleId]);
      await this.simctl(['install', deviceId, tmpAppPath]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
    this.invalidateHierarchyCache();
  }

  async uninstallApp(bundleId: string): Promise<void> {
    const deviceId = this.requireDeviceId();
    if (this.isPhysical) {
      await devicectl.uninstallApp(deviceId, bundleId);
    } else {
      await this.simctl(['terminate', deviceId, bundleId]).catch(() => {});
      await this.simctl(['uninstall', deviceId, bundleId]);
    }
    this.invalidateHierarchyCache();
  }

  async clearKeychain(): Promise<void> {
    if (this.isPhysical) this.unsupportedOnDevice('clear-keychain');
    const deviceId = this.requireDeviceId();
    await this.simctl(['keychain', deviceId, 'reset']);
  }

  async openLink(url: string): Promise<void> {
    if (this.isPhysical) {
      this.unsupportedOnDevice('open-link', 'devicectl has no openurl equivalent');
    }
    const deviceId = this.requireDeviceId();
    await this.simctl(['openurl', deviceId, url]);
    this.invalidateHierarchyCache();
  }

  /** Read the simulator's clipboard. Uses `xcrun simctl pbpaste <udid>`. */
  async clipboardRead(): Promise<string> {
    if (this.isPhysical) this.unsupportedOnDevice('Reading the clipboard');
    const deviceId = this.requireDeviceId();
    return this.simctlCapture(['pbpaste', deviceId]);
  }

  /** Write to the simulator's clipboard. Uses `xcrun simctl pbcopy <udid>` over stdin. */
  async clipboardWrite(text: string): Promise<void> {
    if (this.isPhysical) this.unsupportedOnDevice('Writing the clipboard');
    const deviceId = this.requireDeviceId();
    await new Promise<void>((resolve, reject) => {
      const proc = spawn('xcrun', ['simctl', 'pbcopy', deviceId], {
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      let stderr = '';
      proc.stderr?.on('data', (c: Buffer) => {
        stderr += c.toString();
      });
      proc.on('close', (code) =>
        code === 0 ? resolve() : reject(new Error(`xcrun simctl pbcopy failed: ${stderr.trim()}`))
      );
      proc.on('error', reject);
      proc.stdin?.end(text);
    });
  }

  async setLocation(latitude: number, longitude: number): Promise<void> {
    if (this.isPhysical) this.unsupportedOnDevice('set-location');
    const deviceId = this.requireDeviceId();
    await this.simctl(['location', deviceId, 'set', `${latitude},${longitude}`]);
  }

  async setOrientation(orientation: string): Promise<void> {
    await this.post('setOrientation', { orientation });
    this.invalidateHierarchyCache();
  }

  async setPermissions(appId: string, permissions: Record<string, string>): Promise<void> {
    // All iOS permissions the XCTest runner's interruption monitor can handle.
    const IOS_ALL_PERMISSIONS = [
      'notifications',
      'camera',
      'microphone',
      'photos',
      'location',
      'contacts',
      'calendar',
      'reminders',
      'bluetooth',
      'health',
      'motion',
      'speech',
      'tracking',
      'faceId',
      'homeKit',
      'mediaLibrary',
      'siri',
      'localNetwork',
    ];

    // Expand 'all' to every known permission
    const expanded: Record<string, string> = { ...permissions };
    const allValue = expanded['all'];
    if (allValue !== undefined) {
      delete expanded['all'];
      for (const perm of IOS_ALL_PERMISSIONS) {
        if (!(perm in expanded)) {
          expanded[perm] = allValue;
        }
      }
    }

    // ── simctl privacy ────────────────────────────────────────────────────────
    // For simulators: use simctl privacy grant/revoke to pre-approve permissions
    // in TCC so no dialog ever appears. This covers ALL permission types including
    // ATT (tracking), local network, etc. that the XCTest runner can't intercept.
    //
    // simctl service names differ from Maestro key names for some entries.
    const SIMCTL_SERVICE: Record<string, string> = {
      notifications: 'notifications',
      camera: 'camera',
      microphone: 'microphone',
      photos: 'photos',
      location: 'location',
      contacts: 'contacts',
      calendar: 'calendar',
      reminders: 'reminders',
      bluetooth: 'bluetooth',
      motion: 'motion',
      speech: 'speech',
      tracking: 'tracking',
      faceId: 'faceid',
      homeKit: 'homekit',
      mediaLibrary: 'media-library',
      siri: 'siri',
    };

    // On device there's no TCC pre-approval path, so the runner's interruption
    // monitor is the only thing that can answer permission dialogs.
    if (this.isPhysical) {
      await this.post('setPermissions', { permissions: expanded });
      return;
    }

    const deviceId = this.requireDeviceId();

    if (allValue !== undefined) {
      // Best-effort bulk grant/revoke. 'all' covers TCC-managed permissions but
      // NOT ATT (tracking), which needs an explicit individual call below.
      const action = allValue === 'allow' ? 'grant' : 'revoke';
      try {
        await this.simctl(['privacy', deviceId, action, 'all', appId]);
      } catch {
        /* not installed yet */
      }
    }

    // Always grant/revoke each permission individually — some services (e.g. tracking/ATT)
    // are not included in 'grant all' and require an explicit call.
    for (const [perm, value] of Object.entries(expanded)) {
      const service = SIMCTL_SERVICE[perm];
      if (!service) continue;
      const action = value === 'allow' ? 'grant' : 'revoke';
      try {
        await this.simctl(['privacy', deviceId, action, service, appId]);
      } catch {
        /* ignore */
      }
    }

    // Also notify the XCTest runner — its interruption monitor handles the
    // notifications dialog and acts as a fallback for any dialog we missed.
    await this.post('setPermissions', { permissions: expanded });
  }

  async addMedia(filePath: string): Promise<void> {
    if (this.isPhysical) this.unsupportedOnDevice('add-media');
    const deviceId = this.requireDeviceId();
    await this.simctl(['addmedia', deviceId, filePath]);
  }

  async setAirplaneMode(_enabled: boolean): Promise<void> {
    throw new Error('setAirplaneMode is not supported on iOS simulators');
  }

  async getAirplaneMode(): Promise<boolean> {
    throw new Error('getAirplaneMode is not supported on iOS simulators');
  }

  async startRecording(outputPath: string): Promise<void> {
    if (this.isPhysical) {
      this.unsupportedOnDevice('Screen recording', 'capture stills with `conductor screenshot`');
    }
    const deviceId = this.requireDeviceId();
    if (this._recordingProcess) await this.stopRecording();
    this._recordingProcess = spawn(
      'xcrun',
      ['simctl', 'io', deviceId, 'recordVideo', '--codec', 'hevc', outputPath],
      { stdio: 'ignore' }
    );
  }

  async stopRecording(): Promise<void> {
    if (this._recordingProcess) {
      this._recordingProcess.kill('SIGINT');
      await new Promise((r) => setTimeout(r, 500));
      this._recordingProcess = null;
    }
  }

  async viewHierarchy(
    excludeKeyboardElements = false,
    appIds: string[] = [],
    opts: { cache?: boolean } = {}
  ): Promise<IOSViewHierarchy> {
    const key = `${excludeKeyboardElements}:${appIds.join(',')}`;
    if (
      opts.cache &&
      this.hierarchyCache &&
      this.hierarchyCache.key === key &&
      Date.now() - this.hierarchyCache.at < HIERARCHY_CACHE_TTL_MS
    ) {
      return this.hierarchyCache.value;
    }
    const { status, data } = await this.request('POST', '/viewHierarchy', {
      appIds,
      excludeKeyboardElements,
    });
    if (status < 200 || status >= 300) {
      throw new Error(
        `${this.driverLabel} driver viewHierarchy failed (HTTP ${status}): ${data.toString('utf-8').slice(0, 200)}`
      );
    }
    const value = JSON.parse(data.toString('utf-8')) as IOSViewHierarchy;
    this.hierarchyCache = { key, value, at: Date.now() };
    return value;
  }

  /**
   * Resolve a single element directly via the runner instead of dumping and
   * matching the whole view hierarchy. Returns `matchCount` so callers can
   * fall back to the snapshot path when the result is ambiguous (>1) or empty.
   */
  async queryElement(
    selectorKey: 'text' | 'id' | 'query',
    selectorValue: string,
    appIds: string[] = []
  ): Promise<IOSQueryElementResult> {
    const { status, data } = await this.request('POST', '/queryElement', {
      selectorKey,
      selectorValue,
      appIds,
    });
    if (status < 200 || status >= 300) {
      throw new Error(
        `${this.driverLabel} driver queryElement failed (HTTP ${status}): ${data.toString('utf-8').slice(0, 200)}`
      );
    }
    return JSON.parse(data.toString('utf-8')) as IOSQueryElementResult;
  }

  async screenshot(_opts: { fullPage?: boolean } = {}): Promise<Buffer> {
    const { status, data } = await this.request('GET', '/screenshot');
    if (status < 200 || status >= 300) {
      throw new Error(`${this.driverLabel} driver screenshot failed (HTTP ${status})`);
    }
    return data;
  }

  async isScreenStatic(): Promise<boolean> {
    const result = await this.get<{ isScreenStatic: boolean }>('isScreenStatic');
    return result.isScreenStatic;
  }

  async runningApp(appIds: string[]): Promise<string> {
    const { status, data } = await this.request('POST', '/runningApp', { appIds });
    if (status < 200 || status >= 300) {
      throw new Error(
        `${this.driverLabel} driver runningApp failed (HTTP ${status}): ${data.toString('utf-8').slice(0, 200)}`
      );
    }
    const parsed = JSON.parse(data.toString('utf-8')) as { runningAppBundleId?: string };
    const id = parsed.runningAppBundleId;
    if (!id) throw new Error('Could not determine foreground app');
    return id;
  }
}
