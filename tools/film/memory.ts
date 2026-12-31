/** The memory processes hold, as the system counts it: whether a recording may go on for an hour is read from it. */
import { execFile } from 'node:child_process';

/** All of them together, MB; those that have ended meanwhile count nothing. */
export function residentMB(pids: readonly number[]): Promise<number> {
  const windows = process.platform === 'win32';
  const [program, args] = windows ? ['tasklist', ['/fo', 'csv', '/nh']] : ['ps', ['-eo', 'pid=,rss=']];
  const row = windows ? /^"[^"]*","(\d+)","[^"]*","\d+","([^"]*)"/ : /^\s*(\d+)\s+(\d+)/;
  return new Promise((resolve, reject) => {
    execFile(program as string, args as string[], { windowsHide: true, maxBuffer: 1e7 }, (error, out) => {
      if (error) return reject(error);
      const kilobytes = out.split('\n').map((l) => row.exec(l)).filter((m) => m !== null && pids.includes(Number(m[1]))).reduce((s, m) => s + Number(m![2]!.replace(/\D/g, '')), 0);
      resolve(Math.round(kilobytes / 1000));
    });
  });
}
