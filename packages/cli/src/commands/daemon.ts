export const HELP_DAEMON_START = `  daemon-start                        Start background daemon (manages driver process)`;
export const HELP_DAEMON_STOP = `  daemon-stop [--all]                 Stop background daemon (--all stops every session's daemon). Waits
                                       for commands other conductor processes are running on the session
    --wait <seconds>                  How long to wait for them (default 60), then refuse
    --force                           Stop now, even mid-command`;
export const HELP_DAEMON_STATUS = `  daemon-status                       Show daemon status`;

import http from 'http';
import {
  startDaemon,
  stopDaemon,
  daemonStatus,
  listDaemonSessions,
  fetchDaemonStatus,
} from '../daemon/client.js';
import { macosForeground } from '../drivers/bootstrap.js';
import { describeLeases, waitForLeases } from '../daemon/leases.js';
import { printSuccess, printError, printData, OutputOptions } from '../output.js';

export async function daemonStart(
  opts: OutputOptions = {},
  sessionName = 'default'
): Promise<number> {
  const ready = await startDaemon(sessionName);
  if (ready) {
    printSuccess(`daemon [${sessionName}] started — driver process is running`, opts);
    return 0;
  } else {
    printError(`daemon [${sessionName}] failed to start within timeout`, opts);
    return 1;
  }
}

export async function daemonStop(
  opts: OutputOptions = {},
  sessionName = 'default',
  all = false,
  { force = false, waitSeconds = 60 }: { force?: boolean; waitSeconds?: number } = {}
): Promise<number> {
  // Other agents may share this daemon; stopping mid-command breaks their run.
  const idle = async (name: string): Promise<boolean> => {
    if (force) return true;
    const held = await waitForLeases(name, waitSeconds * 1000, (leases) =>
      process.stderr.write(
        `daemon [${name}]: waiting up to ${waitSeconds}s for other conductor commands to finish:\n${describeLeases(leases)}\n`
      )
    );
    if (held.length === 0) return true;
    printError(
      `daemon [${name}] not stopped: other conductor commands are still running on it:\n${describeLeases(held)}\n` +
        'Retry when they finish, or pass --force to stop it anyway.',
      opts
    );
    return false;
  };

  if (all) {
    const sessions = listDaemonSessions();
    if (sessions.length === 0) {
      printSuccess('no daemons running', opts);
      return 0;
    }
    let exitCode = 0;
    for (const name of sessions) {
      if (!(await idle(name))) {
        exitCode = 1;
        continue;
      }
      const stopped = await stopDaemon(name);
      if (stopped) {
        printSuccess(`daemon [${name}] stopped`, opts);
      } else {
        printError(`daemon [${name}] was not running`, opts);
        exitCode = 1;
      }
    }
    return exitCode;
  }

  if (!(await idle(sessionName))) return 1;
  const stopped = await stopDaemon(sessionName);
  if (stopped) {
    printSuccess(`daemon [${sessionName}] stopped`, opts);
    return 0;
  } else {
    printError(`daemon [${sessionName}] was not running`, opts);
    return 1;
  }
}

export async function daemonStatusCmd(
  opts: OutputOptions = {},
  sessionName = 'default'
): Promise<number> {
  const status = await daemonStatus(sessionName);
  const mac = status.running ? await macDriverInfo(sessionName) : undefined;
  if (opts.json) {
    printData({ ...status, sessionName, ...(mac ? { macosDriver: mac } : {}) }, opts);
  } else if (status.running) {
    console.log(`daemon [${sessionName}]: running (pid ${status.pid ?? 'unknown'})`);
    if (mac) {
      console.log(
        mac.mode === 'none'
          ? '  macOS driver: not running'
          : `  macOS driver: ${mac.mode}${mac.executable ? ` (${mac.executable})` : ''}` +
              (mac.mode === 'background'
                ? ` — accessibility ${mac.accessibility ? 'granted' : 'MISSING'}, screen recording ${mac.screenRecording ? 'granted' : 'MISSING'}`
                : '')
      );
      if (mac.mode !== 'none' && mac.mode !== mac.wanted) {
        console.log(
          `  This shell asks for the ${mac.wanted} driver (CONDUCTOR_MACOS_FOREGROUND); the next command switches to it.`
        );
      }
    }
  } else {
    console.log(`daemon [${sessionName}]: not running`);
  }
  return 0;
}

interface MacDriverInfo {
  mode: 'background' | 'foreground' | 'none';
  wanted: 'background' | 'foreground';
  executable?: string;
  accessibility?: boolean;
  screenRecording?: boolean;
}

/** For a macOS daemon: which driver answers on its port. */
async function macDriverInfo(sessionName: string): Promise<MacDriverInfo | undefined> {
  const daemon = await fetchDaemonStatus(sessionName);
  if (daemon?.platform !== 'macos' || !daemon.driverPort) return undefined;
  const wanted = macosForeground() ? 'foreground' : 'background';
  const body = await new Promise<Record<string, unknown> | null>((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port: daemon.driverPort, path: '/status', timeout: 2000 },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw) as Record<string, unknown>);
          } catch {
            resolve({});
          }
        });
      }
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
  if (!body) return { mode: 'none', wanted };
  if (body.mode !== 'background') return { mode: 'foreground', wanted };
  return {
    mode: 'background',
    wanted,
    executable: typeof body.executable === 'string' ? body.executable : undefined,
    accessibility: body.accessibility === true,
    screenRecording: body.screenRecording === true,
  };
}
