/**
 * Driver for macOS apps on the host Mac.
 *
 * Talks to the same XCUITest HTTP server as iOS/tvOS (built as a macOS UI test
 * runner), so the view hierarchy, selectors and tap/type paths are shared. What
 * differs is everything around it: there is no simulator, so every simctl path
 * in IOSDriver is blocked here and app lifecycle goes through the host instead.
 *
 * Coordinates are window-relative: (0,0) is the top-left of the frontmost app's
 * front window, which is also what screenshots capture.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { IOSDriver } from './ios.js';
import {
  type BrowserTab,
  type BrowserWindowRef,
  isScriptableBrowser,
  listTabsScript,
  listWindowsScript,
  parseScriptWindows,
  pickScriptWindow,
  navigateScript,
  parseTabs,
  pickTab,
  selectTabScript,
  tabSelectRaises,
} from './mac-browser.js';

/** Fixed device ID for the host Mac — there is only ever one. */
export const MACOS_DEVICE_ID = 'macos';

export interface MacWindow {
  title: string;
  frame: { x: number; y: number; width: number; height: number };
  focused: boolean;
  minimized: boolean;
  /** AX subrole, e.g. AXStandardWindow, AXFloatingWindow, AXDialog. */
  subrole?: string;
  /** On screen over the driven window (child panel, popover, hover card): in its tree and screenshots. */
  overlay?: boolean;
  /** WindowServer window number; what `window focus` pins. */
  id?: number;
  /** The app's key window: the one posted key presses reach. */
  key?: boolean;
  /** Page URL, for browser windows. */
  url?: string;
}

export interface MacWindowFocus {
  title: string;
  frame: MacWindow['frame'];
  /** Whether a window is pinned (false after `--clear`). */
  pinned: boolean;
  id?: number;
  bundleId?: string;
  url?: string;
  key?: boolean;
  /** Nothing of it shows: Chromium pauses such pages. */
  covered?: boolean;
  warning?: string;
}

export type MacModifier = 'command' | 'shift' | 'option' | 'control' | 'function';

export class MacDriver extends IOSDriver {
  /**
   * App and window this CLI process drives, sent with each request: the driver is
   * shared, and its own pin is whatever the last `window focus` set.
   */
  scope?: { bundleId: string; windowId?: number };

  constructor(port: number) {
    super(port, '127.0.0.1', MACOS_DEVICE_ID, 'macos', false);
  }

  protected override requestHeaders(): Record<string, string> {
    if (!this.scope) return {};
    return {
      'X-Conductor-Target': this.scope.bundleId,
      'X-Conductor-Window': String(this.scope.windowId ?? 0),
    };
  }

  /** The window `--window` / `--window-url` names, without pinning it for other clients. */
  async findWindow(by: { title?: string; url?: string }): Promise<MacWindow> {
    const { windows } = await this.getBackground<{ windows: MacWindow[] }>('windows', '--window');
    return matchWindow(windows, by);
  }

  private unsupportedOnMac(operation: string, alternative?: string): never {
    throw new Error(
      `${operation} is not supported on macOS` + (alternative ? ` — ${alternative}` : '') + '.'
    );
  }

  // Nothing on this driver may reach a simulator: any inherited path that still
  // shells out to simctl fails here with a clear message instead.
  protected override async simctl(args: string[]): Promise<void> {
    this.unsupportedOnMac(`simctl ${args[0]}`);
  }

  protected override async simctlCapture(args: string[]): Promise<string> {
    this.unsupportedOnMac(`simctl ${args[0]}`);
  }

  override async tap(
    x: number,
    y: number,
    duration?: number,
    opts: {
      modifiers?: MacModifier[];
      count?: number;
      /** The resolved element, in window points: picks it among overlapping elements. */
      frame?: { x: number; y: number; width: number; height: number };
    } = {}
  ): Promise<void> {
    await this.post('touch', {
      x,
      y,
      ...(opts.frame ? { frame: opts.frame } : {}),
      ...(duration !== undefined ? { duration } : {}),
      ...(opts.modifiers?.length ? { modifiers: opts.modifiers } : {}),
      ...(opts.count ? { count: opts.count } : {}),
    });
    this.invalidateHierarchyCache();
  }

  /** Which driver answered, and (background driver) its permission state. */
  async status(): Promise<{
    mode?: string;
    accessibility?: boolean;
    screenRecording?: boolean;
    executable?: string;
  }> {
    return this.get('status');
  }

  /**
   * Point the driver at the app under test instead of whatever is frontmost, and
   * (background driver) at the window `window focus` pinned; 0 unpins.
   */
  async setTarget(bundleId: string, windowId?: number): Promise<void> {
    await this.post('target', { bundleId, ...(windowId !== undefined ? { windowId } : {}) });
    this.invalidateHierarchyCache();
  }

  async rightClick(x: number, y: number, modifiers: MacModifier[] = []): Promise<void> {
    await this.post('rightClick', { x, y, modifiers });
    this.invalidateHierarchyCache();
  }

  /** Replace the focused field's whole contents with `text`. */
  async replaceText(text: string): Promise<void> {
    await this.postBackground('replaceText', { text });
    this.invalidateHierarchyCache();
  }

  async hover(x: number, y: number): Promise<void> {
    await this.post('hover', { x, y });
    this.invalidateHierarchyCache();
  }

  /** Scroll-wheel at (x, y). Negative deltaY reveals content further down. */
  async scroll(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    await this.post('scroll', { x, y, deltaX, deltaY });
    this.invalidateHierarchyCache();
  }

  /** Press at start, drag to end, release. `swipe` scrolls on macOS; this moves things. */
  async drag(
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    duration?: number
  ): Promise<void> {
    await this.post('drag', {
      startX,
      startY,
      endX,
      endY,
      ...(duration !== undefined ? { duration } : {}),
    });
    this.invalidateHierarchyCache();
  }

  /** Click through the menu bar, e.g. ['File', 'Export', 'PDF…']. */
  async menu(path: string[]): Promise<void> {
    await this.post('menu', { path });
    this.invalidateHierarchyCache();
  }

  /** Press a key with modifiers held, e.g. ('s', ['command']) for ⌘S. */
  async pressKeyCombo(key: string, modifiers: MacModifier[] = []): Promise<void> {
    await this.post('pressKey', { key, modifiers });
    this.invalidateHierarchyCache();
  }

  override async launchApp(
    bundleId: string,
    args?: Record<string, string>,
    inject?: { dylibPath: string; inprocPort: number }
  ): Promise<void> {
    if (inject) {
      this.unsupportedOnMac('In-process injection', 'launch without --inject');
    }
    const argPairs: string[] = [];
    for (const [key, value] of Object.entries(args ?? {})) {
      // A key with no value is a bare flag, e.g. Chromium's --force-renderer-accessibility.
      if (value === undefined) argPairs.push(`--${key}`);
      else argPairs.push(`-${key}`, value);
    }
    if (argPairs.length > 0) {
      // Launch arguments only reach a fresh process, so quit any running copy
      // first — and wait, or `open` just reactivates the one still quitting.
      await this.terminateApp(bundleId).catch(() => {});
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && (await isRunning(bundleId))) {
        await new Promise((r) => setTimeout(r, 250));
      }
      await run('open', ['-g', '-b', bundleId, '--args', ...argPairs]);
      await this.setTarget(bundleId);
    } else {
      await this.post('launchApp', { bundleId });
    }
    this.invalidateHierarchyCache();
  }

  override async clearAppState(_bundleId: string): Promise<void> {
    this.unsupportedOnMac(
      'clear-state',
      'Mac apps keep state in the user account; reset it with `defaults delete <bundle-id>` if you mean to'
    );
  }

  override async uninstallApp(_bundleId: string): Promise<void> {
    this.unsupportedOnMac('uninstall-app', 'remove the .app from /Applications yourself');
  }

  override async clearKeychain(): Promise<void> {
    this.unsupportedOnMac('clear-keychain', 'it would wipe your own login keychain');
  }

  /**
   * In a scriptable browser, load the URL in the driven window's current tab:
   * `open` would hand it to the default browser, which may pop a new or mini window.
   * Without a pinned window (or `inTab`), anything goes through `open`.
   */
  override async openLink(url: string, opts: { inTab?: boolean } = {}): Promise<void> {
    // Only a window `window focus` pinned by default: the front one may be a tab the user is reading.
    const w = await this.browserWindow('open-link', !opts.inTab).catch((err: Error) => {
      if (opts.inTab) throw err;
      return undefined;
    });
    if (w) await this.osascript(navigateScript(w.bundleId, w.id, url), w.bundleId);
    else await run('open', [url]);
    this.invalidateHierarchyCache();
  }

  /** Tabs of the driven browser window, in tab-strip order. */
  async listTabs(): Promise<BrowserTab[]> {
    const w = await this.browserWindow('tab list', true);
    return parseTabs(await this.osascript(listTabsScript(w.bundleId, w.id), w.bundleId));
  }

  /** Make the matching tab current in the driven window; resolves to it. */
  async focusTab(by: { url?: string; title?: string }, raise = false): Promise<BrowserTab> {
    const w = await this.browserWindow('tab focus', true);
    const tab = pickTab(
      parseTabs(await this.osascript(listTabsScript(w.bundleId, w.id), w.bundleId)),
      by
    );
    if (tab.active) return tab;
    if (tabSelectRaises(w.bundleId) && !raise) {
      throw new Error(
        `${w.bundleId} can only switch tabs by bringing the window forward, which would take the key window ` +
          `from whoever is using the browser. Pass --raise to allow that, or load the page in the current tab ` +
          `with \`conductor open-link "${tab.url}"\` instead (that stays in the background).`
      );
    }
    await this.osascript(selectTabScript(w.bundleId, w.id, tab.index), w.bundleId);
    this.invalidateHierarchyCache();
    return { ...tab, active: true };
  }

  /**
   * The driven window of a scriptable browser, as its AppleScript window id. Only
   * a pinned window (`window focus` / --window) by default: the front one may be
   * the user's.
   */
  private async browserWindow(
    what: string,
    pinnedOnly: boolean
  ): Promise<{ bundleId: string; id: string }> {
    const running = await this.get<{ runningAppBundleId?: string }>('runningApp').catch(
      (): { runningAppBundleId?: string } => ({})
    );
    const bundleId = running.runningAppBundleId;
    if (!bundleId || !isScriptableBrowser(bundleId)) {
      throw new Error(
        `${what} works in a browser (Dia, Chrome, Arc, Brave, Edge, Vivaldi, Safari); conductor is driving ` +
          `${bundleId ?? 'no app'}. Run \`conductor launch-app <browser bundle id>\` or \`window focus\` a browser window.`
      );
    }
    const r = await this.getBackground<{ windows: MacWindow[]; pinned?: boolean }>('windows', what);
    const window = r.windows.find((w) => w.focused);
    if (!window || (pinnedOnly && !r.pinned)) {
      throw new Error(
        `${what} needs the window to work in: run \`conductor window focus <title> | --url <text>\` ` +
          'first, or pass --window / --window-url (it never falls back to the front window)'
      );
    }
    const ref: BrowserWindowRef = { bundleId, url: window.url, title: window.title };
    const all = parseScriptWindows(await this.osascript(listWindowsScript(bundleId), bundleId));
    return { bundleId, id: pickScriptWindow(all, ref).id };
  }

  private async osascript(script: string, bundleId: string): Promise<string> {
    return run('osascript', ['-e', script]).catch((err: Error) => {
      // -1743: not authorized to send Apple events.
      if (!/-1743|not allowed|not authori[sz]ed/i.test(err.message)) throw err;
      throw new Error(
        `${err.message}\nconductor reaches browser tabs through AppleScript: allow the app running conductor ` +
          `to control ${bundleId} in System Settings ▸ Privacy & Security ▸ Automation ` +
          `(open 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation').`
      );
    });
  }

  /** The host's real clipboard — there is no separate device pasteboard. */
  override async clipboardRead(): Promise<string> {
    return run('pbpaste', []);
  }

  override async clipboardWrite(text: string): Promise<void> {
    await run('pbcopy', [], text);
  }

  override async setLocation(_latitude: number, _longitude: number): Promise<void> {
    this.unsupportedOnMac('set-location');
  }

  override async setOrientation(_orientation: string): Promise<void> {
    this.unsupportedOnMac('set-orientation');
  }

  override async setPermissions(
    _appId: string,
    _permissions: Record<string, string>
  ): Promise<void> {
    this.unsupportedOnMac(
      'set-permissions',
      'grant access in System Settings ▸ Privacy & Security instead'
    );
  }

  override async addMedia(_filePath: string): Promise<void> {
    this.unsupportedOnMac('add-media');
  }

  /** POST to a route only the background driver (ConductorAX) serves, returning its JSON. */
  protected async postBackground<T>(route: string, body: unknown = {}): Promise<T> {
    const { status, data } = await this.request('POST', `/${route}`, body);
    const text = data.toString('utf-8');
    if (status === 404) throw new Error(foregroundCant(route));
    if (status < 200 || status >= 300) {
      let message = text.slice(0, 200);
      try {
        message = (JSON.parse(text) as { errorMessage?: string }).errorMessage ?? message;
      } catch {
        /* not JSON */
      }
      throw new Error(`macOS driver ${route} failed: ${message}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** The target app's windows; `focused` marks the one conductor drives. */
  async listWindows(): Promise<MacWindow[]> {
    return (await this.getBackground<{ windows: MacWindow[] }>('windows', 'window list')).windows;
  }

  /**
   * Drive a window by title or page URL (empty title: follow the front window again)
   * and/or move and resize the target window, in points.
   */
  async setWindow(change: {
    title?: string;
    url?: string;
    raise?: boolean;
    width?: number;
    height?: number;
    x?: number;
    y?: number;
  }): Promise<MacWindowFocus> {
    const result = await this.postBackground<MacWindowFocus>('window', change);
    this.invalidateHierarchyCache();
    return result;
  }

  /** GET a route only ConductorAX serves; the foreground driver can't target windows. */
  private async getBackground<T>(route: string, what: string): Promise<T> {
    const { status, data } = await this.request('GET', `/${route}`);
    if (status === 404) throw new Error(foregroundCant(what));
    if (status < 200 || status >= 300) {
      throw new Error(
        `macOS driver GET ${route} failed (HTTP ${status}): ${data.toString('utf-8').slice(0, 200)}`
      );
    }
    return JSON.parse(data.toString('utf-8')) as T;
  }

  /** Record the target window to an H.264 .mp4 until stopRecording(). */
  override async startRecording(outputPath: string): Promise<void> {
    await this.postBackground('recording/start', { path: path.resolve(outputPath) });
  }

  /** Finish the recording; resolves to the written file. */
  override async stopRecording(): Promise<void> {
    await this.finishRecording();
  }

  async finishRecording(): Promise<string> {
    return (await this.postBackground<{ path: string }>('recording/stop')).path;
  }

  /** Start the live H.264 stream of the target window; resolves to its loopback TCP port. */
  async startStream(): Promise<number> {
    return (await this.postBackground<{ port: number }>('stream/start')).port;
  }

  async stopStream(): Promise<void> {
    await this.postBackground('stream/stop');
  }
}

/**
 * The window a title or URL names: an exact title, else the one window whose
 * title (or page URL) contains the text. Never a guess: none or several throw.
 */
export function matchWindow(windows: MacWindow[], by: { title?: string; url?: string }): MacWindow {
  const real = windows.filter((w) => w.id);
  const what =
    by.url !== undefined ? `a URL containing "${by.url}"` : `a title containing "${by.title}"`;
  let matches: MacWindow[];
  if (by.url !== undefined) {
    const needle = by.url.toLowerCase();
    matches = real.filter((w) => w.url?.toLowerCase().includes(needle));
  } else {
    const needle = (by.title ?? '').toLowerCase();
    const exact = real.filter((w) => w.title.toLowerCase() === needle);
    matches = exact.length ? exact : real.filter((w) => w.title.toLowerCase().includes(needle));
  }
  const list = (ws: MacWindow[]) =>
    ws.map((w) => `  "${w.title}"${w.url ? `  ${w.url}` : ''}`).join('\n');
  if (matches.length === 0) throw new Error(`no window has ${what}. Windows:\n${list(real)}`);
  if (matches.length > 1)
    throw new Error(
      `${matches.length} windows have ${what}, so be more specific:\n${list(matches)}`
    );
  return matches[0];
}

function foregroundCant(what: string): string {
  return (
    `The foreground macOS driver (CONDUCTOR_MACOS_FOREGROUND=1) can't do ${what}: it only drives the ` +
    "app's front window with the real pointer. Unset CONDUCTOR_MACOS_FOREGROUND to use the background driver."
  );
}

async function isRunning(bundleId: string): Promise<boolean> {
  return (await macAppPid(bundleId)) !== undefined;
}

/** The pid in `lsappinfo info -only pid` output (`"pid"=1234`), if any. */
export function parseLsappinfoPid(out: string): number | undefined {
  const m = out.match(/"pid"\s*=\s*(\d+)/);
  return m ? Number(m[1]) : undefined;
}

/** Pid of a running Mac app — ordinary host processes, found via LaunchServices. */
export async function macAppPid(bundleId: string): Promise<number | undefined> {
  const out = await run('lsappinfo', ['info', '-only', 'pid', '-app', bundleId]).catch(() => '');
  return parseLsappinfoPid(out);
}

function run(cmd: string, args: string[], stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    proc.stdout?.on('data', (c: Buffer) => {
      out += c.toString();
    });
    proc.stderr?.on('data', (c: Buffer) => {
      err += c.toString();
    });
    proc.on('close', (code) =>
      code === 0
        ? resolve(out)
        : reject(new Error(`${cmd} failed: ${err.trim() || `exit ${code}`}`))
    );
    proc.on('error', reject);
    proc.stdin?.end(stdin ?? '');
  });
}

const MODIFIER_ALIASES: Record<string, MacModifier> = {
  cmd: 'command',
  command: 'command',
  '⌘': 'command',
  meta: 'command',
  shift: 'shift',
  '⇧': 'shift',
  alt: 'option',
  opt: 'option',
  option: 'option',
  '⌥': 'option',
  ctrl: 'control',
  control: 'control',
  '⌃': 'control',
  fn: 'function',
};

/** Named keys the macOS driver's /pressKey understands, besides single characters. */
const MAC_NAMED_KEYS = new Set([
  'return',
  'enter',
  'tab',
  'space',
  'escape',
  'esc',
  'delete',
  'backspace',
  'forwarddelete',
  'up',
  'down',
  'left',
  'right',
  'home',
  'end',
  'pageup',
  'pagedown',
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
]);

/**
 * Parse a shortcut like `cmd+s`, `Cmd+Shift+Z` or `ctrl+tab` into a key and its
 * modifiers. Returns null when any part isn't a known modifier or key.
 */
export function parseMacKeyCombo(combo: string): { key: string; modifiers: MacModifier[] } | null {
  const parts = combo.split('+');
  // A literal plus, as in `cmd++`, leaves an empty final part.
  if (parts.length > 1 && parts[parts.length - 1] === '' && parts[parts.length - 2] === '') {
    parts.splice(-2, 2, '+');
  }
  const base = parts.pop()?.trim();
  if (!base) return null;
  const modifiers: MacModifier[] = [];
  for (const raw of parts) {
    const mod = MODIFIER_ALIASES[raw.trim().toLowerCase()];
    if (!mod) return null;
    if (!modifiers.includes(mod)) modifiers.push(mod);
  }
  const key = base.length === 1 ? base.toLowerCase() : base.toLowerCase().replace(/[\s_-]/g, '');
  if (key.length !== 1 && !MAC_NAMED_KEYS.has(key)) return null;
  return { key, modifiers };
}

/** Parse `cmd,shift` (or `cmd+shift`) into modifiers; null when any name is unknown. */
export function parseMacModifiers(list: string): MacModifier[] | null {
  const modifiers: MacModifier[] = [];
  for (const raw of list.split(/[,+]/)) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    const mod = MODIFIER_ALIASES[name];
    if (!mod) return null;
    if (!modifiers.includes(mod)) modifiers.push(mod);
  }
  return modifiers;
}

const APP_DIRS = [
  '/Applications',
  '/Applications/Utilities',
  '/System/Applications',
  '/System/Applications/Utilities',
  path.join(os.homedir(), 'Applications'),
];

/** Apps in the standard Applications folders, with their bundle IDs from Spotlight. */
export async function listMacApps(): Promise<Array<{ id: string; name: string; path: string }>> {
  const paths = APP_DIRS.flatMap((dir) => {
    try {
      return fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.app'))
        .map((f) => path.join(dir, f));
    } catch {
      return [];
    }
  });
  if (paths.length === 0) return [];
  const attr = async (name: string) =>
    (await run('mdls', ['-raw', '-name', name, ...paths])).split('\0');
  const [ids, names] = await Promise.all([
    attr('kMDItemCFBundleIdentifier'),
    attr('kMDItemDisplayName'),
  ]);
  const apps: Array<{ id: string; name: string; path: string }> = [];
  paths.forEach((p, i) => {
    const id = ids[i]?.trim();
    if (!id || id === '(null)') return;
    const name = names[i]?.trim().replace(/\.app$/, '') || path.basename(p, '.app');
    apps.push({ id, name, path: p });
  });
  return apps.sort((a, b) => a.id.localeCompare(b.id));
}

const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

/**
 * Install a .app into ~/Applications, replacing any previous copy, and register
 * it with LaunchServices so it can be launched by bundle ID straight away.
 */
export async function installMacApp(appPath: string): Promise<string> {
  const src = path.resolve(appPath);
  if (!src.endsWith('.app') || !fs.existsSync(path.join(src, 'Contents', 'Info.plist'))) {
    throw new Error(`${appPath} is not a macOS .app bundle`);
  }
  const destDir = path.join(os.homedir(), 'Applications');
  const dest = path.join(destDir, path.basename(src));
  if (dest !== src) {
    fs.mkdirSync(destDir, { recursive: true });
    fs.rmSync(dest, { recursive: true, force: true });
    await run('ditto', [src, dest]);
  }
  await run(LSREGISTER, ['-f', dest]).catch(() => {});
  return dest;
}
