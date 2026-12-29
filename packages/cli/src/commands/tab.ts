export const HELP = `  tab list                            macOS browser: the driven window's tabs (title and full URL; * = current)
  tab focus --url <text>|--title <text>
                                      Make the matching tab current (case-insensitive substring; an exact
                                       match wins). Chrome, Brave, Edge, Vivaldi and Safari switch in the
                                       background; Dia and Arc can only switch by raising the window, so they
                                       need --raise (or load the page in the current tab with open-link)`;

import { runDirect } from '../runner.js';
import { printSuccess, printError, printData, OutputOptions } from '../output.js';
import { MacDriver } from '../drivers/macos.js';
import { formatTab, type BrowserTab } from '../drivers/mac-browser.js';

export type TabArgs =
  | { sub: 'list' }
  | { sub: 'focus'; url?: string; title?: string; raise?: boolean };

export function parseTabArgs(
  rest: string[],
  flags: { url?: unknown; title?: unknown; raise?: boolean } = {}
): TabArgs | string {
  const [sub] = rest;
  if (sub === 'list') return { sub: 'list' };
  if (sub === 'focus') {
    const url = typeof flags.url === 'string' && flags.url ? flags.url : undefined;
    const title = typeof flags.title === 'string' && flags.title ? flags.title : undefined;
    if (!url === !title) return 'tab focus needs one of --url <text> or --title <text>';
    return { sub: 'focus', url, title, raise: flags.raise };
  }
  return 'tab expects "list" or "focus --url <text>|--title <text>"';
}

export async function tabCommand(
  rest: string[],
  flags: { url?: unknown; title?: unknown; raise?: boolean },
  opts: OutputOptions = {},
  sessionName = 'default'
): Promise<number> {
  const args = parseTabArgs(rest, flags);
  if (typeof args === 'string') {
    printError(args, opts);
    return 1;
  }
  let output: BrowserTab[] | BrowserTab | undefined;
  const result = await runDirect(async (driver) => {
    if (!(driver instanceof MacDriver)) {
      throw new Error(
        'tab works on a browser on this Mac: use --device macos (or --platform macos)'
      );
    }
    output =
      args.sub === 'list'
        ? await driver.listTabs()
        : await driver.focusTab({ url: args.url, title: args.title }, args.raise);
  }, sessionName);

  const label =
    args.sub === 'list'
      ? 'tab list'
      : `tab focus ${args.url ? `--url "${args.url}"` : `--title "${args.title}"`}`;
  if (!result.success) {
    printError(`${label} — failed\n${result.stderr}`, opts);
    return 1;
  }
  if (opts.json) {
    printData(output, opts);
  } else if (Array.isArray(output)) {
    if (output.length === 0) printSuccess('tab list — no tabs', opts);
    for (const t of output) console.log(formatTab(t));
  } else if (output) {
    printSuccess(`${label} — current tab: ${output.title} (${output.url})`, opts);
  }
  return 0;
}
