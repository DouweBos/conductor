/**
 * Leases: each CLI process driving a session holds one while its command runs,
 * so `daemon-stop` (and a driver switch) can wait for other agents' commands
 * instead of killing the driver under them.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface Lease {
  pid: number;
  command: string;
  started: string;
}

function leaseDir(sessionName: string): string {
  return path.join(os.homedir(), '.conductor', 'leases', sessionName.replace(/[^\w.:-]/g, '_'));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Hold a lease on the session until this process exits. */
export function acquireLease(sessionName: string, command: string): void {
  const dir = leaseDir(sessionName);
  const file = path.join(dir, `${process.pid}.json`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const lease: Lease = { pid: process.pid, command, started: new Date().toISOString() };
    fs.writeFileSync(file, JSON.stringify(lease));
  } catch {
    return; // Best effort: a missing lease only means a stop won't wait for us.
  }
  process.on('exit', () => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* already gone */
    }
  });
}

/** Leases other live processes hold on the session; stale ones are removed. */
export function otherLeases(sessionName: string): Lease[] {
  const dir = leaseDir(sessionName);
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const leases: Lease[] = [];
  for (const f of files) {
    const file = path.join(dir, f);
    try {
      const lease = JSON.parse(fs.readFileSync(file, 'utf-8')) as Lease;
      if (lease.pid === process.pid) continue;
      if (alive(lease.pid)) leases.push(lease);
      else fs.unlinkSync(file);
    } catch {
      /* half-written or removed meanwhile */
    }
  }
  return leases;
}

export function describeLeases(leases: Lease[]): string {
  return leases
    .map((l) => `  pid ${l.pid}: conductor ${l.command} (since ${l.started})`)
    .join('\n');
}

/**
 * Wait until no other process holds a lease on the session. Resolves to the
 * leases still held at the timeout (empty when it's free).
 */
export async function waitForLeases(
  sessionName: string,
  timeoutMs: number,
  onWait?: (leases: Lease[]) => void
): Promise<Lease[]> {
  const deadline = Date.now() + timeoutMs;
  let leases = otherLeases(sessionName);
  if (leases.length) onWait?.(leases);
  while (leases.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    leases = otherLeases(sessionName);
  }
  return leases;
}
