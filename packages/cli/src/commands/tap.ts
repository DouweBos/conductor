export const HELP = `  tap-on [<element>]                   Tap element by text, id, @eN snapshot ref, or coordinate
    --at <x,y>                        Tap a raw coordinate instead of an element.
                                      Accepts px ("100,200"), percentages ("50%,50%"),
                                      or 0-1 fractions ("0.5,0.5"). Skips element matching.
    --id <id>                         Match by accessibility id instead of text
    --text <text>                     Match by text only (not id)
    --index <n>                       Pick the nth match (0-based)
    --long-press                      Hold instead of tap
    --double-tap                      Double-tap the element (a true double-click on macOS)
    --right-click                     macOS: right-click (context menu) instead of clicking
    --hover                           macOS (foreground driver): move the pointer over the element
    --modifiers <cmd,shift,...>       macOS: hold these keys while clicking (e.g. cmd for ⌘-click)
    --repeat <n>                      Tap n times (default 1)
    --delay <ms>                      Delay between repeated taps (default 100)
    --optional                        Do not fail if element is not found
    --focused                         Match only focused elements
    --enabled / --no-enabled          Match by enabled state
    --checked / --no-checked          Match by checked state
    --selected / --no-selected        Match by selected state
    --below <text>                    Match element below the given reference
    --above <text>                    Match element above the given reference
    --left-of <text>                  Match element left of the given reference
    --right-of <text>                 Match element right of the given reference`;

import { runDirect } from '../runner.js';
import { printSuccess, printError, OutputOptions } from '../output.js';
import { IOSDriver } from '../drivers/ios.js';
import { AndroidDriver } from '../drivers/android.js';
import { WebDriver } from '../drivers/web.js';
import { VegaDriver } from '../drivers/vega.js';
import { RokuDriver } from '../drivers/roku.js';
import { MacDriver, parseMacModifiers } from '../drivers/macos.js';
import { waitForIOSElement, waitForAndroidElement, waitForWebElement } from '../drivers/wait.js';
import { makeIOSDirectResolver } from '../drivers/direct-ios-selector.js';
import { isRefQuery, loadSnapshot, resolveRef } from '../snapshot-store.js';
import { resolvePoint } from '../drivers/flow-runner.js';
import { sleep } from '../utils.js';

export async function tap(
  query: string,
  opts: OutputOptions = {},
  sessionName = 'default',
  flags: {
    id?: string;
    text?: string;
    index?: number;
    at?: string;
    repeat?: number;
    delay?: number;
    longPress?: boolean;
    doubleTap?: boolean;
    rightClick?: boolean;
    hover?: boolean;
    modifiers?: string;
    optional?: boolean;
    focused?: boolean;
    enabled?: boolean;
    checked?: boolean;
    selected?: boolean;
    below?: string;
    above?: string;
    leftOf?: string;
    rightOf?: string;
  } = {}
): Promise<number> {
  if (!query && !flags.id && !flags.text && !flags.at) {
    printError('tap-on requires <element>, --id <id>, or --at <x,y>', opts);
    return 1;
  }

  const modifiers = flags.modifiers ? parseMacModifiers(flags.modifiers) : [];
  if (!modifiers) {
    printError(
      `Unknown modifier in "${flags.modifiers}". Use cmd, shift, option, control, fn.`,
      opts
    );
    return 1;
  }
  const macOnly = flags.rightClick || flags.hover || modifiers.length > 0;

  const repeat = flags.repeat && flags.repeat > 0 ? flags.repeat : 1;
  const delay = flags.delay ?? 100;

  const sel = {
    ...(flags.text ? { text: flags.text } : flags.id ? { id: flags.id } : { query }),
    ...(flags.index !== undefined && { index: flags.index }),
    ...(flags.focused !== undefined && { focused: flags.focused }),
    ...(flags.enabled !== undefined && { enabled: flags.enabled }),
    ...(flags.checked !== undefined && { checked: flags.checked }),
    ...(flags.selected !== undefined && { selected: flags.selected }),
    ...(flags.below && { below: { query: flags.below } }),
    ...(flags.above && { above: { query: flags.above } }),
    ...(flags.leftOf && { leftOf: { query: flags.leftOf } }),
    ...(flags.rightOf && { rightOf: { query: flags.rightOf } }),
  };

  // A bare `@eN` query taps the cached coordinates from the last `capture-ui`
  // snapshot, skipping fuzzy text/id resolution. Explicit --text/--id win.
  const useRef = isRefQuery(query) && !flags.text && !flags.id;
  const label = flags.at
    ? `@${flags.at}`
    : flags.text
      ? `text="${flags.text}"`
      : flags.id
        ? `id="${flags.id}"`
        : `"${query}"`;

  const result = await runDirect(async (driver) => {
    if (macOnly && !(driver instanceof MacDriver)) {
      throw new Error('--right-click, --hover and --modifiers are macOS-only');
    }
    if (driver instanceof IOSDriver && driver.platform === 'tvos') {
      throw new Error(
        'tap-on is not supported on tvOS — Apple TV uses focus-based navigation.\n' +
          'Use press-key to navigate (e.g. conductor press-key "Remote Dpad Center").'
      );
    }

    let el: {
      centerX: number;
      centerY: number;
      bounds?: { x: number; y: number; width: number; height: number };
    };
    if (flags.at) {
      // Coordinate tap: skip element resolution entirely.
      const { x, y } = await resolvePoint(flags.at, driver);
      el = { centerX: x, centerY: y };
    } else if (useRef) {
      const { entry, staleReason } = resolveRef(await loadSnapshot(sessionName), query, {
        deviceId: sessionName,
      });
      if (staleReason) {
        process.stderr.write(
          `warning: ${query} — ${staleReason}; re-run capture-ui if the tap misses\n`
        );
      }
      el = {
        centerX: entry.centerX,
        centerY: entry.centerY,
        ...(entry.frame
          ? {
              bounds: {
                x: entry.frame.x,
                y: entry.frame.y,
                width: entry.frame.w,
                height: entry.frame.h,
              },
            }
          : {}),
      };
    } else if (driver instanceof IOSDriver) {
      el = await waitForIOSElement(
        (o) => driver.viewHierarchy(false, [], { cache: o?.cached }).then((h) => h.axElement),
        sel,
        undefined,
        undefined,
        makeIOSDirectResolver(driver, sel)
      );
    } else if (driver instanceof WebDriver) {
      el = await waitForWebElement(() => driver.viewHierarchy(), sel);
    } else if (driver instanceof VegaDriver || driver instanceof RokuDriver) {
      // Vega and Roku emit uiautomator-style XML, so they reuse the Android resolver.
      el = await waitForAndroidElement(() => driver.viewHierarchy(), sel);
    } else if (driver instanceof AndroidDriver) {
      el = await waitForAndroidElement(() => driver.viewHierarchy(), sel);
    } else {
      return;
    }

    for (let i = 0; i < repeat; i++) {
      if (i > 0) await sleep(delay);
      if (driver instanceof MacDriver && flags.rightClick) {
        await driver.rightClick(el.centerX, el.centerY, modifiers);
      } else if (driver instanceof MacDriver && flags.hover) {
        await driver.hover(el.centerX, el.centerY);
      } else if (driver instanceof MacDriver && !flags.longPress) {
        await driver.tap(el.centerX, el.centerY, undefined, {
          modifiers,
          count: flags.doubleTap ? 2 : 1,
          ...(el.bounds ? { frame: el.bounds } : {}),
        });
      } else if (flags.longPress) {
        if (driver instanceof AndroidDriver) {
          await driver.swipe(el.centerX, el.centerY, el.centerX, el.centerY, 1500);
        } else {
          // iOS, web, and vega express a long press as a held tap.
          await driver.tap(el.centerX, el.centerY, 1.5);
        }
      } else if (flags.doubleTap) {
        await driver.tap(el.centerX, el.centerY);
        await sleep(100);
        await driver.tap(el.centerX, el.centerY);
      } else {
        await driver.tap(el.centerX, el.centerY);
      }
    }
  }, sessionName);

  const verb = flags.rightClick
    ? 'right-click'
    : flags.hover
      ? 'hover'
      : flags.longPress
        ? 'long-press'
        : flags.doubleTap
          ? 'double-tap'
          : 'tap';
  if (result.success) {
    printSuccess(`${verb} ${label} — done`, opts);
    return 0;
  } else if (flags.optional) {
    printSuccess(`${verb} ${label} — not found (optional)`, opts);
    return 0;
  } else {
    printError(`${verb} ${label} — failed\n${result.stderr}`, opts);
    return 1;
  }
}
