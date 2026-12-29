export const HELP = `  open-link <url> [--in-tab]          Open a URL / deep link. macOS: in a browser (Dia, Chrome, Arc, Safari…)
                                       it loads in the current tab of the window \`window focus\` pinned,
                                       without raising it or opening a window. --in-tab: also use the
                                       front window when none is pinned, and fail rather than call \`open\``;

import { runDirect } from '../runner.js';
import { MacDriver } from '../drivers/macos.js';
import { printSuccess, printError, OutputOptions } from '../output.js';

export async function openLink(
  url: string,
  opts: OutputOptions = {},
  sessionName = 'default',
  inTab = false
): Promise<number> {
  if (!url) {
    printError('open-link requires <url>', opts);
    return 1;
  }

  const result = await runDirect(async (driver) => {
    if (driver instanceof MacDriver) await driver.openLink(url, { inTab });
    else if (inTab) throw new Error('--in-tab only applies to a browser on a Mac (--device macos)');
    else await driver.openLink(url);
  }, sessionName);

  if (result.success) {
    printSuccess(`open-link ${url} — done`, opts);
    return 0;
  } else {
    printError(`open-link ${url} — failed\n${result.stderr}`, opts);
    return 1;
  }
}
