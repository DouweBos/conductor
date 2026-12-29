/**
 * Tabs and navigation in Mac browsers, through each browser's AppleScript
 * dictionary. The driven window is found by its page URL (its AX title can carry
 * a profile prefix the AppleScript name doesn't), else by title.
 */

type Family = 'chromium' | 'safari';

interface BrowserInfo {
  family: Family;
  /**
   * Selecting a tab raises the window: Dia's `focus` and Arc's `select` bring it
   * forward and make it key, so they only run with --raise.
   */
  selectRaises?: boolean;
}

const BROWSERS: Record<string, BrowserInfo> = {
  'company.thebrowser.dia': { family: 'chromium', selectRaises: true },
  'company.thebrowser.Browser': { family: 'chromium', selectRaises: true }, // Arc
  'com.google.Chrome': { family: 'chromium' },
  'com.google.Chrome.beta': { family: 'chromium' },
  'com.google.Chrome.canary': { family: 'chromium' },
  'com.brave.Browser': { family: 'chromium' },
  'com.microsoft.edgemac': { family: 'chromium' },
  'com.vivaldi.Vivaldi': { family: 'chromium' },
  'com.apple.Safari': { family: 'safari' },
};

export function isScriptableBrowser(bundleId: string | undefined): boolean {
  return !!bundleId && bundleId in BROWSERS;
}

export function tabSelectRaises(bundleId: string): boolean {
  return !!BROWSERS[bundleId]?.selectRaises;
}

export interface BrowserWindowRef {
  bundleId: string;
  /** The window's page URL (AXURL of its web area). */
  url?: string;
  title?: string;
}

export interface BrowserTab {
  index: number;
  title: string;
  url: string;
  active: boolean;
}

function q(v: string): string {
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

const SEP = '\u001f';

function info(bundleId: string): BrowserInfo {
  const b = BROWSERS[bundleId];
  if (!b) {
    throw new Error(
      `${bundleId} isn't a browser conductor can script (Dia, Chrome, Arc, Brave, Edge, Vivaldi, Safari)`
    );
  }
  return b;
}

const currentTab = (f: Family) => (f === 'safari' ? 'current tab' : 'active tab');

function tell(bundleId: string, body: string[]): string {
  return [`tell application id ${q(bundleId)}`, ...body.filter(Boolean), 'end tell'].join('\n');
}

/** Script printing each window's AppleScript id, name and current-tab URL. */
export function listWindowsScript(bundleId: string): string {
  const { family } = info(bundleId);
  return tell(bundleId, [
    '  set out to ""',
    '  repeat with w in windows',
    `    set out to out & (id of w) & "${SEP}" & (name of w) & "${SEP}" & (URL of ${currentTab(family)} of w) & linefeed`,
    '  end repeat',
    '  return out',
  ]);
}

export interface ScriptWindow {
  id: string;
  name: string;
  url: string;
}

export function parseScriptWindows(out: string): ScriptWindow[] {
  return out
    .split('\n')
    .filter((l) => l.includes(SEP))
    .map((l) => {
      const [id, name, url] = l.split(SEP);
      return { id: id ?? '', name: name ?? '', url: (url ?? '').trim() };
    });
}

/**
 * The AppleScript window that is the driven AX window. AX titles can carry a
 * profile prefix ("Personal: ") and end truncated ("…"), and Dia reports a
 * pinned tab's home URL, so try the URL first, then the title.
 */
export function pickScriptWindow(windows: ScriptWindow[], ref: BrowserWindowRef): ScriptWindow {
  const unique = (ws: ScriptWindow[]) => (ws.length === 1 ? ws[0] : undefined);
  const title = (ref.title ?? '').replace(/…$/, '');
  const titles = [title, title.replace(/^[^:]{1,40}: /, '')].filter((t) => t.length >= 3);
  const found =
    (ref.url && unique(windows.filter((w) => w.url === ref.url))) ||
    unique(windows.filter((w) => titles.includes(w.name))) ||
    unique(windows.filter((w) => titles.some((t) => w.name.startsWith(t))));
  if (found) return found;
  throw new Error(
    `can't tell which ${ref.bundleId} AppleScript window is the driven window "${ref.title ?? ''}"` +
      (ref.url ? ` (${ref.url})` : '') +
      `. AppleScript sees: ${windows.map((w) => `"${w.name}"`).join(', ')}`
  );
}

const windowById = (id: string) => `  set w to window id ${/^\d+$/.test(id) ? id : q(id)}`;

/** Script printing one line per tab of the driven window: index, active, title, URL. */
export function listTabsScript(bundleId: string, windowId: string): string {
  const { family } = info(bundleId);
  const isActive =
    family === 'safari'
      ? '(index of tb) = (index of current tab of w)'
      : '((id of tb) as text) = cur';
  return tell(bundleId, [
    windowById(windowId),
    family === 'safari' ? '' : '  set cur to (id of active tab of w) as text',
    '  set out to ""',
    '  set i to 0',
    '  repeat with tb in tabs of w',
    '    set i to i + 1',
    `    set out to out & i & "${SEP}" & (${isActive}) & "${SEP}" & (${family === 'safari' ? 'name' : 'title'} of tb) & "${SEP}" & (URL of tb) & linefeed`,
    '  end repeat',
    '  return out',
  ]);
}

export function parseTabs(out: string): BrowserTab[] {
  return out
    .split('\n')
    .filter((l) => l.includes(SEP))
    .map((l) => {
      const [index, active, title, url] = l.split(SEP);
      return {
        index: Number(index),
        active: active === 'true',
        title: title ?? '',
        url: (url ?? '').trim(),
      };
    });
}

/** Script making tab `index` (1-based) the driven window's current tab. */
export function selectTabScript(bundleId: string, windowId: string, index: number): string {
  const { family } = info(bundleId);
  const select =
    family === 'safari'
      ? `  set current tab of w to tab ${index} of w`
      : bundleId === 'company.thebrowser.dia'
        ? `  focus tab ${index} of w`
        : bundleId === 'company.thebrowser.Browser'
          ? `  tell tab ${index} of w to select`
          : `  set active tab index of w to ${index}`;
  return tell(bundleId, [windowById(windowId), select]);
}

/** Script loading `url` in the driven window's current tab. Doesn't raise the window. */
export function navigateScript(bundleId: string, windowId: string, url: string): string {
  const { family } = info(bundleId);
  return tell(bundleId, [
    windowById(windowId),
    `  set URL of ${currentTab(family)} of w to ${q(url)}`,
  ]);
}

/** The one tab whose URL / title contains the text (case-insensitive; exact match wins). */
export function pickTab(tabs: BrowserTab[], by: { url?: string; title?: string }): BrowserTab {
  const byUrl = by.url !== undefined;
  const needle = (by.url ?? by.title ?? '').toLowerCase();
  const field = (t: BrowserTab) => (byUrl ? t.url : t.title).toLowerCase();
  const exact = tabs.filter((t) => field(t) === needle);
  const matches = exact.length ? exact : tabs.filter((t) => field(t).includes(needle));
  const what = byUrl ? `URL containing "${by.url}"` : `title containing "${by.title}"`;
  const list = (ts: BrowserTab[]) =>
    ts.map((t) => `  ${t.index}. ${t.title} — ${t.url}`).join('\n');
  if (matches.length === 0) throw new Error(`no tab with a ${what}. Tabs:\n${list(tabs)}`);
  if (matches.length > 1) {
    throw new Error(
      `${matches.length} tabs have a ${what}, so be more specific:\n${list(matches)}`
    );
  }
  return matches[0];
}

export function formatTab(t: BrowserTab): string {
  return `${t.active ? '*' : ' '} ${t.index}. ${t.title}\n     ${t.url}`;
}
