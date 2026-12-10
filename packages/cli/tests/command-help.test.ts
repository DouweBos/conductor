/**
 * Unit tests for the pre-dispatch command guard and `--help` lookup,
 * which must accept multi-word help keys like `flow record`.
 */
import { TestSuite, assert } from './runner.js';
import { isKnownCommand, resolveHelpKey } from '../src/command-help.js';

export const commandHelp = new TestSuite('command-help');

const TABLE: Record<string, string> = {
  'tap-on': 'tap help',
  'flow record': 'flow record help',
};

commandHelp.test('flow record status gets past the unknown-command guard', async () => {
  assert(isKnownCommand(TABLE, 'flow'), 'flow matches the `flow record` key');
  assert(isKnownCommand(TABLE, 'tap-on'), 'single-word keys still match');
  assert(!isKnownCommand(TABLE, 'flo'), 'partial words do not match');
  assert(!isKnownCommand(TABLE, 'record'), 'second word alone does not match');
});

commandHelp.test('--help resolves multi-word help keys', async () => {
  assert(resolveHelpKey(TABLE, 'flow', ['record', 'status']) === 'flow record', 'flow record status');
  assert(resolveHelpKey(TABLE, 'flow', ['RECORD']) === 'flow record', 'case-insensitive subcommand');
  assert(resolveHelpKey(TABLE, 'flow', []) === undefined, 'bare flow has no key');
  assert(resolveHelpKey(TABLE, 'tap-on', ['Login']) === 'tap-on', 'single-word key with args');
  assert(resolveHelpKey(TABLE, 'toString', []) === undefined, 'ignores prototype props');
});
