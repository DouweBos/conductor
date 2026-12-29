export const HELP = `  inspect [--dump]                     Print UI hierarchy (--dump for raw driver output)
  inspect --at <x,y> [--tappable]      Print the topmost view at a screen point`;

import { getDriver } from '../runner.js';
import { printError, printData, OutputOptions } from '../output.js';
import { IOSDriver } from '../drivers/ios.js';
import { MacDriver } from '../drivers/macos.js';
import { inspectMacToText, macSnapshot, type MacAXElement } from '../drivers/mac-inspect.js';
import { saveSnapshot } from '../snapshot-store.js';
import { AndroidDriver } from '../drivers/android.js';
import { WebDriver } from '../drivers/web.js';
import { VegaDriver } from '../drivers/vega.js';
import { RokuDriver } from '../drivers/roku.js';
import {
  inspectIOSToText,
  inspectAndroidToText,
  inspectWebToText,
  findIOSViewAtPoint,
  findAndroidViewAtPoint,
  findWebViewAtPoint,
} from '../drivers/element-resolver.js';
import { buildIOSA11y, buildAndroidA11y, buildWebA11y } from '../drivers/a11y.js';

export interface InspectOptions {
  dump?: boolean;
  /** Point query: "x,y" pixel coordinates. */
  at?: string;
  /** When `at` is set, restrict to tappable/interactive elements. */
  tappableOnly?: boolean;
}

export async function inspect(
  opts: OutputOptions = {},
  sessionName = 'default',
  inspectOpts: InspectOptions = {}
): Promise<number> {
  try {
    const driver = await getDriver(sessionName);

    if (inspectOpts.at) {
      const m = inspectOpts.at.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
      if (!m) {
        printError(`inspect --at expects "<x>,<y>", got "${inspectOpts.at}"`, opts);
        return 1;
      }
      const x = Number(m[1]);
      const y = Number(m[2]);
      const tappable = !!inspectOpts.tappableOnly;

      let hit;
      if (driver instanceof IOSDriver) {
        const hierarchy = await driver.viewHierarchy(false);
        hit = findIOSViewAtPoint(hierarchy.axElement, x, y, tappable);
      } else if (
        driver instanceof AndroidDriver ||
        driver instanceof VegaDriver ||
        driver instanceof RokuDriver
      ) {
        const xml = await driver.viewHierarchy();
        hit = findAndroidViewAtPoint(xml, x, y, tappable);
      } else if (driver instanceof WebDriver) {
        const vh = await driver.viewHierarchy();
        hit = findWebViewAtPoint(vh, x, y, tappable);
      } else {
        throw new Error('Unknown driver type');
      }

      if (!hit) {
        const message = `No ${tappable ? 'tappable view' : 'view'} found at (${x}, ${y})`;
        if (opts.json) printData({ found: false, x, y, tappable }, opts);
        else console.log(message);
        return tappable ? 1 : 0;
      }

      if (opts.json) printData({ found: true, x, y, tappable, hit }, opts);
      else console.log(hit.summary);
      return 0;
    }

    if (inspectOpts.dump) {
      let raw: string;
      if (driver instanceof IOSDriver) {
        const hierarchy = await driver.viewHierarchy(false);
        // Augment each node with a11y fields (traits, accessibilityOrder,
        // isAccessibilityElement, announcement). All existing fields are preserved.
        const built = buildIOSA11y(hierarchy.axElement);
        raw = JSON.stringify({ axElement: built.hierarchy, depth: hierarchy.depth }, null, 2);
      } else if (driver instanceof WebDriver) {
        const vh = await driver.viewHierarchy();
        const built = buildWebA11y(vh);
        raw = JSON.stringify({ ...vh, elements: built.hierarchy }, null, 2);
      } else if (
        driver instanceof AndroidDriver ||
        driver instanceof VegaDriver ||
        driver instanceof RokuDriver
      ) {
        const xml = await driver.viewHierarchy();
        const built = buildAndroidA11y(xml);
        raw = JSON.stringify(built.hierarchy, null, 2);
      } else {
        throw new Error('Unknown driver type');
      }

      if (opts.json) {
        console.log(JSON.stringify({ status: 'ok', dump: raw }));
      } else {
        console.log(raw);
      }
      return 0;
    }

    let text: string;

    if (driver instanceof MacDriver) {
      const hierarchy = await driver.viewHierarchy(false);
      const result = inspectMacToText(hierarchy.axElement as MacAXElement);
      // Refs from inspect work with `tap-on @eN`, like capture-ui's.
      await saveSnapshot(sessionName, macSnapshot(result.refs, sessionName));
      const header = [
        hierarchy.windowTitle !== undefined && `window: ${JSON.stringify(hierarchy.windowTitle)}`,
        hierarchy.url && `url: ${hierarchy.url}`,
        `coordinates: window points (screenshots are ${hierarchy.scale ?? 2}x: divide pixels by ${hierarchy.scale ?? 2})`,
      ].filter(Boolean);
      text = `${header.join('\n')}\n\n${result.text}`;
      if (hierarchy.warning) process.stderr.write(`warning: ${hierarchy.warning}\n`);
    } else if (driver instanceof IOSDriver) {
      const hierarchy = await driver.viewHierarchy(false);
      text = inspectIOSToText(hierarchy.axElement);
    } else if (driver instanceof WebDriver) {
      const hierarchy = await driver.viewHierarchy();
      text = inspectWebToText(hierarchy);
    } else if (
      driver instanceof AndroidDriver ||
      driver instanceof VegaDriver ||
      driver instanceof RokuDriver
    ) {
      const xml = await driver.viewHierarchy();
      text = inspectAndroidToText(xml);
    } else {
      throw new Error('Unknown driver type');
    }

    if (opts.json) {
      console.log(JSON.stringify({ status: 'ok', hierarchy: text }));
    } else {
      console.log(text);
    }
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    printError(`inspect — failed\n${msg}`, opts);
    return 1;
  }
}
