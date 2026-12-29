export const HELP = `  window list                         macOS: list the target app's windows (title, url, frame, which one is driven)
  window focus <title>                macOS: drive this window from now on, without raising it: taps, typing,
                                       screenshots and inspect all go to it. An exact title, or text that
                                       only one window's title contains
    --url <text>                      Pick the browser window whose page URL contains <text> instead (stable
                                       while the page title changes)
    --raise                           Also bring it forward and make it the app's key window, so press-key
                                       reaches it
    --clear                           Follow the app's front window again`;

import { runDirect } from '../runner.js';
import { printSuccess, printError, printData, OutputOptions } from '../output.js';
import { MacDriver } from '../drivers/macos.js';
import { updateSession } from '../session.js';

export type WindowArgs =
  | { sub: 'list' }
  | { sub: 'focus'; title: string; url?: string; raise?: boolean };

/** `list`, `focus <title…>`, `focus --url <text>` or `focus --clear` → args; a string is an error. */
export function parseWindowArgs(
  rest: string[],
  clear = false,
  flags: { url?: string; raise?: boolean } = {}
): WindowArgs | string {
  const [sub, ...words] = rest;
  if (sub === 'list') return { sub: 'list' };
  if (sub === 'focus') {
    const title = words.join(' ').trim();
    if (clear) return { sub: 'focus', title: '' };
    if (flags.url !== undefined) {
      if (!flags.url || typeof flags.url !== 'string')
        return 'window focus --url needs some URL text';
      return { sub: 'focus', title: '', url: flags.url, raise: flags.raise };
    }
    if (!title) return 'window focus requires a window title or --url <text> (see `window list`)';
    return { sub: 'focus', title, raise: flags.raise };
  }
  return 'window expects "list" or "focus <title>"';
}

export async function windowCommand(
  rest: string[],
  flags: { clear?: boolean; raise?: boolean; url?: string },
  opts: OutputOptions = {},
  sessionName = 'default'
): Promise<number> {
  const args = parseWindowArgs(rest, flags.clear, flags);
  if (typeof args === 'string') {
    printError(args, opts);
    return 1;
  }

  let output: unknown;
  const result = await runDirect(async (driver) => {
    if (!(driver instanceof MacDriver)) {
      throw new Error(
        `window targets a Mac app's windows, but this session drives a ${'platform' in driver ? String(driver.platform) : 'non-Mac'} device. ` +
          'Use --device macos (or --platform macos).'
      );
    }
    if (args.sub === 'list') {
      output = await driver.listWindows();
      return;
    }
    const focused = await driver.setWindow({
      title: args.title,
      ...(args.url !== undefined ? { url: args.url } : {}),
      ...(args.raise ? { raise: true } : {}),
    });
    output = focused;
    // Kept in the session so the next command (or a restarted driver) drives the same window.
    await updateSession(
      {
        macWindowId: focused.pinned ? focused.id : undefined,
        ...(focused.pinned && focused.bundleId ? { appId: focused.bundleId } : {}),
      },
      sessionName
    );
  }, sessionName);

  const label =
    args.sub === 'list'
      ? 'window list'
      : args.url
        ? `window focus --url "${args.url}"`
        : `window focus "${args.title}"`;
  if (!result.success) {
    printError(`${label} — failed\n${result.stderr}`, opts);
    return 1;
  }
  if (opts.json) {
    printData(output, opts);
  } else if (args.sub === 'list') {
    const windows = output as MacWindowList;
    if (windows.length === 0) printSuccess('window list — no windows', opts);
    for (const w of windows) console.log(formatWindow(w));
  } else {
    const f = output as Awaited<ReturnType<MacDriver['setWindow']>>;
    if (!f.pinned) {
      printSuccess('window focus — following the front window', opts);
    } else {
      printSuccess(`${label} — driving "${f.title}"${f.url ? ` (${f.url})` : ''}`, opts);
      if (f.warning) process.stderr.write(`warning: ${f.warning}\n`);
      if (!f.key && !f.warning) {
        process.stderr.write(
          "note: not the app's key window, so press-key is refused here; input-text and taps work. " +
            'Add --raise to make it the key window.\n'
        );
      }
    }
  }
  return 0;
}

type MacWindowList = Awaited<ReturnType<MacDriver['listWindows']>>;

export function formatWindow(w: MacWindowList[number]): string {
  const f = w.frame;
  const state = [
    w.focused && 'driven',
    w.key && 'key',
    w.overlay && 'overlay',
    w.minimized && 'minimized',
  ].filter(Boolean);
  return (
    `"${w.title}"  ${f.width}x${f.height} at ${f.x},${f.y}` +
    (state.length ? ` (${state.join(', ')})` : '') +
    (w.url ? `  ${w.url}` : '')
  );
}
