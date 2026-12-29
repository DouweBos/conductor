/**
 * Unit tests for macOS support: shortcut and argument parsing, the fixed `macos`
 * device ID, the background driver's capture routes, and the guarantee that no
 * simulator-only path runs against the host Mac.
 */
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { TestSuite, assert } from './runner.js';
import { detectPlatform } from '../src/drivers/bootstrap.js';
import {
  MacDriver,
  matchWindow,
  parseLsappinfoPid,
  parseMacKeyCombo,
  parseMacModifiers,
} from '../src/drivers/macos.js';
import { macCpuArgs } from '../src/commands/profile.js';
import { macDefaultsDomain } from '../src/commands/metro.js';
import { macViewportFlagError } from '../src/commands/set-viewport.js';
import { parseWindowArgs } from '../src/commands/window.js';
import { parseTabArgs } from '../src/commands/tab.js';
import { acquireLease, otherLeases, waitForLeases } from '../src/daemon/leases.js';
import {
  listTabsScript,
  navigateScript,
  parseTabs,
  pickScriptWindow,
  pickTab,
  selectTabScript,
  tabSelectRaises,
} from '../src/drivers/mac-browser.js';
import { inspectMacToText, macTextWithin, type MacAXElement } from '../src/drivers/mac-inspect.js';

export const macos = new TestSuite('macOS');

async function rejects(p: Promise<unknown>, pattern: RegExp, label: string): Promise<void> {
  try {
    await p;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    assert(pattern.test(msg), `${label}: unexpected error "${msg}"`);
    return;
  }
  throw new Error(`${label}: expected a rejection`);
}

macos.test('parses shortcuts into a key and modifiers', async () => {
  const cases: Array<[string, string, string[]]> = [
    ['cmd+s', 's', ['command']],
    ['Cmd+Shift+Z', 'z', ['command', 'shift']],
    ['ctrl+tab', 'tab', ['control']],
    ['⌘+,', ',', ['command']],
    ['cmd++', '+', ['command']],
    ['alt+Page Up', 'pageup', ['option']],
    ['Enter', 'enter', []],
    ['F5', 'f5', []],
  ];
  for (const [input, key, modifiers] of cases) {
    const parsed = parseMacKeyCombo(input);
    assert(parsed !== null, `${input} should parse`);
    assert(parsed.key === key, `${input}: key ${parsed.key}, want ${key}`);
    assert(
      parsed.modifiers.join(',') === modifiers.join(','),
      `${input}: modifiers ${parsed.modifiers.join(',')}, want ${modifiers.join(',')}`
    );
  }
});

macos.test('rejects unknown modifiers and keys', async () => {
  for (const input of ['hyper+s', 'cmd+', 'cmd+notakey', 'Remote Dpad Up', '']) {
    assert(parseMacKeyCombo(input) === null, `${JSON.stringify(input)} should not parse`);
  }
});

macos.test('parses --modifiers lists', async () => {
  assert(parseMacModifiers('cmd,shift')?.join(',') === 'command,shift', 'cmd,shift');
  assert(parseMacModifiers('opt+ctrl')?.join(',') === 'option,control', 'opt+ctrl');
  assert(parseMacModifiers('')?.length === 0, 'empty list');
  assert(parseMacModifiers('cmd,bogus') === null, 'unknown name');
});

macos.test('"macos" is the host Mac', async () => {
  assert((await detectPlatform('macos')) === 'macos', 'detectPlatform("macos")');
});

macos.test('simulator-only operations fail cleanly instead of running simctl', async () => {
  const driver = new MacDriver(1);
  await rejects(driver.setLocation(1, 2), /set-location is not supported on macOS/, 'setLocation');
  await rejects(driver.addMedia('/tmp/x.png'), /not supported on macOS/, 'addMedia');
  await rejects(driver.clearAppState('com.example'), /not supported on macOS/, 'clearAppState');
  await rejects(driver.uninstallApp('com.example'), /not supported on macOS/, 'uninstallApp');
  await rejects(driver.clearKeychain(), /not supported on macOS/, 'clearKeychain');
  await rejects(
    driver.launchApp('com.example', undefined, { dylibPath: '/x', inprocPort: 1 }),
    /injection is not supported on macOS/,
    'launchApp --inject'
  );
});

/** A stand-in driver answering each route with a fixed status and body. */
function throwsSync(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

async function fakeDriver(routes: Record<string, [number, unknown]>): Promise<{
  port: number;
  seen: Array<{ path: string; body: unknown; headers: http.IncomingHttpHeaders }>;
  close(): void;
}> {
  const seen: Array<{ path: string; body: unknown; headers: http.IncomingHttpHeaders }> = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const path = (req.url ?? '').replace(/^\//, '');
      seen.push({ path, body: raw ? JSON.parse(raw) : undefined, headers: req.headers });
      const [status, body] = routes[path] ?? [404, { error: 'not found' }];
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as AddressInfo).port, seen, close: () => server.close() };
}

macos.test('recording and streaming go through the background driver routes', async () => {
  const fake = await fakeDriver({
    'recording/start': [200, {}],
    'recording/stop': [200, { path: '/tmp/out.mp4' }],
    'stream/start': [200, { port: 4242 }],
  });
  try {
    const driver = new MacDriver(fake.port);
    await driver.startRecording('/tmp/out.mp4');
    assert(
      (fake.seen[0].body as { path: string }).path === '/tmp/out.mp4',
      'recording/start carries the absolute path'
    );
    assert((await driver.finishRecording()) === '/tmp/out.mp4', 'recording/stop returns the file');
    assert((await driver.startStream()) === 4242, 'stream/start returns the TCP port');
  } finally {
    fake.close();
  }
});

macos.test('capture routes explain the foreground driver lacks them', async () => {
  const fake = await fakeDriver({
    'recording/stop': [400, { errorMessage: 'no recording is running' }],
  });
  try {
    const driver = new MacDriver(fake.port);
    await rejects(
      driver.startStream(),
      /foreground macOS driver .* can't do stream\/start/,
      'foreground 404'
    );
    await rejects(driver.finishRecording(), /no recording is running/, 'driver error message');
  } finally {
    fake.close();
  }
});

macos.test('set-viewport rejects web-only flags on macOS', async () => {
  assert(macViewportFlagError({ width: 800, height: 600 }) === null, 'plain size is fine');
  assert(macViewportFlagError({ preset: 'desktop' }) === null, 'a preset only sets the size');
  const one = macViewportFlagError({ width: 800, height: 600, scale: 2 });
  assert(one !== null && /--scale is web-only/.test(one), `single flag: ${one}`);
  const many = macViewportFlagError({ mobile: true, userAgent: 'x', colorScheme: 'dark' });
  assert(
    many !== null && /--mobile, --user-agent, --color-scheme are web-only/.test(many),
    `several flags: ${many}`
  );
});

macos.test('driver errors name macOS, not iOS', async () => {
  const fake = await fakeDriver({ touch: [400, { errorMessage: 'nothing to click' }] });
  try {
    await rejects(new MacDriver(fake.port).tap(10, 10), /^macOS driver touch failed/, 'tap error');
  } finally {
    fake.close();
  }
});

macos.test('parses window arguments', async () => {
  const eq = (a: unknown, b: unknown, label: string) =>
    assert(JSON.stringify(a) === JSON.stringify(b), `${label}: ${JSON.stringify(a)}`);
  eq(parseWindowArgs(['list']), { sub: 'list' }, 'list');
  eq(parseWindowArgs(['focus', 'Untitled', '2']), { sub: 'focus', title: 'Untitled 2' }, 'focus');
  eq(parseWindowArgs(['focus'], true), { sub: 'focus', title: '' }, 'focus --clear');
  assert(typeof parseWindowArgs(['focus']) === 'string', 'focus without a title');
  assert(typeof parseWindowArgs([]) === 'string', 'no subcommand');
  assert(typeof parseWindowArgs(['close']) === 'string', 'unknown subcommand');
  eq(
    parseWindowArgs(['focus'], false, { url: 'clerk.com', raise: true }),
    { sub: 'focus', title: '', url: 'clerk.com', raise: true },
    'focus --url --raise'
  );
});

macos.test('--window matches one window and never guesses', async () => {
  const w = (title: string, id: number, url?: string) => ({
    title,
    id,
    url,
    frame: { x: 0, y: 0, width: 1, height: 1 },
    focused: false,
    minimized: false,
  });
  const all = [
    w('Personal: Configure | Cl…', 1, 'https://dashboard.clerk.com/x'),
    w('Personal: DNS | Cloudflare', 2, 'https://dash.cloudflare.com/y'),
    w('Personal: YouTube', 3, 'https://www.youtube.com/'),
    w('helper', 0),
  ];
  assert(matchWindow(all, { title: 'cloudflare' }).id === 2, 'title substring');
  assert(matchWindow(all, { url: 'clerk.com' }).id === 1, 'url substring');
  assert(matchWindow(all, { title: 'personal: youtube' }).id === 3, 'exact title');
  await rejects(
    Promise.resolve().then(() => matchWindow(all, { title: 'Personal' })),
    /3 windows/,
    'ambiguous'
  );
  await rejects(
    Promise.resolve().then(() => matchWindow(all, { title: 'gmail' })),
    /no window/,
    'none'
  );
  await rejects(
    Promise.resolve().then(() => matchWindow(all, { title: 'helper' })),
    /no window/,
    'unpinnable'
  );
});

macos.test('browser tabs: scripts, parsing and picking', async () => {
  const sep = '\u001f';
  const tabs = parseTabs(
    `1${sep}false${sep}Clerk${sep}https://dashboard.clerk.com/a\n2${sep}true${sep}DNS | Cloudflare${sep}https://dash.cloudflare.com/b\n`
  );
  assert(
    tabs.length === 2 && tabs[1].active && tabs[1].url === 'https://dash.cloudflare.com/b',
    'parsed'
  );
  assert(pickTab(tabs, { url: 'clerk' }).index === 1, 'by url');
  assert(pickTab(tabs, { title: 'dns' }).index === 2, 'by title');
  await rejects(
    Promise.resolve().then(() => pickTab(tabs, { url: 'https' })),
    /2 tabs/,
    'ambiguous'
  );
  await rejects(
    Promise.resolve().then(() => pickTab(tabs, { url: 'gmail' })),
    /no tab/,
    'none'
  );

  assert(
    /window id "AB-12"/.test(listTabsScript('company.thebrowser.dia', 'AB-12')),
    'Dia id is text'
  );
  assert(
    /window id 42/.test(navigateScript('com.google.Chrome', '42', 'https://x')),
    'Chrome id is a number'
  );
  assert(
    /set URL of active tab of w to "https:\/\/x\\"y"/.test(
      navigateScript('com.google.Chrome', '1', 'https://x"y')
    ),
    'quotes escaped'
  );
  assert(
    /current tab/.test(navigateScript('com.apple.Safari', '1', 'https://x')),
    'Safari current tab'
  );
  assert(
    /set active tab index of w to 3/.test(selectTabScript('com.google.Chrome', '1', 3)),
    'Chrome select'
  );
  assert(/focus tab 3 of w/.test(selectTabScript('company.thebrowser.dia', '1', 3)), 'Dia select');
  assert(
    tabSelectRaises('company.thebrowser.dia') && !tabSelectRaises('com.google.Chrome'),
    'raise needed'
  );
  assert(
    throwsSync(() => listTabsScript('com.apple.TextEdit', '1')),
    'not a browser'
  );
  assert(
    parseTabArgs(['focus'], { url: 'x' }) !== null &&
      typeof parseTabArgs(['focus'], {}) === 'string',
    'focus needs one'
  );
  assert(typeof parseTabArgs(['focus'], { url: 'x', title: 'y' }) === 'string', 'not both');

  const win = [
    { id: 'A', name: 'YouTube', url: 'https://youtube.com' },
    { id: 'B', name: 'Configure | Clerk.com', url: 'https://dashboard.clerk.com/x' },
  ];
  const dia = 'company.thebrowser.dia';
  assert(
    pickScriptWindow(win, { bundleId: dia, url: 'https://dashboard.clerk.com/x' }).id === 'B',
    'by url'
  );
  assert(
    pickScriptWindow(win, {
      bundleId: dia,
      url: 'https://www.youtube.com/watch?v=1',
      title: 'Personal: YouTube',
    }).id === 'A',
    'profile prefix stripped'
  );
  assert(
    pickScriptWindow(win, { bundleId: dia, title: 'Personal: Configure | Cl…' }).id === 'B',
    'truncated title'
  );
  assert(
    throwsSync(() => pickScriptWindow(win, { bundleId: dia, title: 'Gmail' })),
    'no guess'
  );
});

macos.test('inspect shows web controls with state, rows and listbox options', async () => {
  const node = (role: string, extra: Partial<MacAXElement> = {}): MacAXElement =>
    ({
      role,
      label: '',
      title: '',
      enabled: true,
      selected: false,
      hasFocus: false,
      frame: { X: 0, Y: 0, Width: 50, Height: 20 },
      children: [],
      ...extra,
    }) as unknown as MacAXElement;
  const root = node('AXWebArea', {
    children: [
      node('AXCheckBox', { subrole: 'AXSwitch', label: 'Proxy', value: '1', identifier: 'proxy' }),
      node('AXComboBox', {
        label: 'TTL',
        value: 'Auto',
        expanded: true,
        frame: { X: 0, Y: 30, Width: 50, Height: 20 },
      }),
      node('AXList', {
        label: 'TTL options',
        frame: { X: 0, Y: 50, Width: 50, Height: 40 },
        children: [
          node('AXStaticText', { value: '5 min', frame: { X: 0, Y: 60, Width: 50, Height: 20 } }),
        ],
      }),
      node('AXButton', {
        label: 'Save',
        expanded: false,
        frame: { X: 0, Y: 100, Width: 50, Height: 20 },
      }),
      node('AXGroup', {
        identifier: 'log',
        frame: { X: 0, Y: 130, Width: 50, Height: 40 },
        children: [
          node('AXStaticText', { value: 'line 1', frame: { X: 0, Y: 130, Width: 50, Height: 20 } }),
          node('AXStaticText', { value: 'line 2', frame: { X: 0, Y: 150, Width: 50, Height: 20 } }),
        ],
      }),
    ],
  });
  const { text, refs } = inspectMacToText(root);
  assert(/@e1 switch "Proxy" id="proxy" on/.test(text), `switch: ${text}`);
  assert(/combobox "TTL" value="Auto" expanded/.test(text), 'combobox expanded');
  assert(/option "5 min"/.test(text), 'listbox item is an option');
  assert(/button "Save" \[/.test(text), 'no "collapsed" on a plain button');
  assert(refs['@e1'].centerX === 25, 'refs carry centers');
  assert(
    macTextWithin(root, { x: 0, y: 130, width: 50, height: 40 }) === 'line 1\nline 2',
    'div text'
  );
});

macos.test('finds an app pid in lsappinfo output', async () => {
  assert(parseLsappinfoPid('"pid"=1234\n') === 1234, 'plain');
  assert(parseLsappinfoPid('"pid" = 98') === 98, 'spaced');
  assert(parseLsappinfoPid('') === undefined, 'not running prints nothing');
  assert(parseLsappinfoPid('"pid"=[ NULL ]') === undefined, 'no number');
});

macos.test('profile cpu attaches xctrace by pid with no --device', async () => {
  const args = macCpuArgs(4321, 5, '/tmp/cpu.trace');
  assert(!args.includes('--device'), 'no --device on the host');
  assert(args[args.indexOf('--attach') + 1] === '4321', 'attaches by pid');
  assert(args[args.indexOf('--time-limit') + 1] === '5s', 'time limit');
  assert(args[args.indexOf('--output') + 1] === '/tmp/cpu.trace', 'output');
});

macos.test("metro use writes a sandboxed app's container defaults", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-home-'));
  try {
    assert(macDefaultsDomain('com.example.plain', home) === 'com.example.plain', 'unsandboxed');
    const prefs = path.join(home, 'Library/Containers/com.example.boxed/Data/Library/Preferences');
    fs.mkdirSync(prefs, { recursive: true });
    assert(
      macDefaultsDomain('com.example.boxed', home) === path.join(prefs, 'com.example.boxed'),
      'sandboxed apps read their container plist'
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

macos.test('each request names the window this CLI process drives', async () => {
  const fake = await fakeDriver({ touch: [200, {}] });
  try {
    const driver = new MacDriver(fake.port);
    await driver.tap(1, 2, undefined, { frame: { x: 0, y: 0, width: 4, height: 4 } });
    assert(fake.seen[0].headers['x-conductor-target'] === undefined, 'no scope, no header');
    driver.scope = { bundleId: 'company.thebrowser.dia', windowId: 105371 };
    await driver.tap(1, 2);
    const h = fake.seen[1].headers;
    assert(h['x-conductor-target'] === 'company.thebrowser.dia', 'app');
    assert(h['x-conductor-window'] === '105371', 'window');
    assert(
      JSON.stringify((fake.seen[0].body as { frame?: unknown }).frame) ===
        '{"x":0,"y":0,"width":4,"height":4}',
      'frame hint'
    );
  } finally {
    fake.close();
  }
});

macos.test("daemon-stop waits for other processes' leases", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-leases-'));
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    const dir = path.join(home, '.conductor', 'leases', 'macos');
    fs.mkdirSync(dir, { recursive: true });
    const write = (pid: number) =>
      fs.writeFileSync(
        path.join(dir, `${pid}.json`),
        JSON.stringify({ pid, command: 'tap-on', started: 'now' })
      );
    write(process.ppid);
    write(2 ** 22 + 7); // no such process
    acquireLease('macos', 'inspect');
    const others = otherLeases('macos');
    assert(
      others.length === 1 && others[0].pid === process.ppid,
      `live others only: ${JSON.stringify(others)}`
    );
    assert(!fs.existsSync(path.join(dir, `${2 ** 22 + 7}.json`)), 'stale lease removed');
    const held = await waitForLeases('macos', 300);
    assert(held.length === 1, 'still held at the timeout');
    fs.unlinkSync(path.join(dir, `${process.ppid}.json`));
    assert((await waitForLeases('macos', 300)).length === 0, 'free');
  } finally {
    process.env.HOME = saved;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
