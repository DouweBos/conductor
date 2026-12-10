/** Help-table keys can span words (`flow record`), so match on the first word. */
export function isKnownCommand(table: Record<string, string>, command: string): boolean {
  return Object.keys(table).some((key) => key.split(' ')[0] === command);
}

/** The longest help key that prefixes `command ...rest`, e.g. `flow record` for `flow record status`. */
export function resolveHelpKey(
  table: Record<string, string>,
  command: string,
  rest: readonly unknown[]
): string | undefined {
  const words = [command, ...rest.map((w) => String(w).toLowerCase())];
  for (let n = words.length; n > 0; n--) {
    const key = words.slice(0, n).join(' ');
    if (Object.prototype.hasOwnProperty.call(table, key)) return key;
  }
  return undefined;
}
