/** The routes of the page's own host that keep an installed page's ticket in a cookie, in process, as one storage of a phone sees them. */
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HttpFetch } from '@/client/endpoints';
import { deviceTicket } from '../../../deploy/roles/deviceTicket';

/** The cookies of one storage; an installed page gets a copy of the browser's when it is installed, and none after. */
export class Jar {
  constructor(private readonly cookies = new Map<string, string>()) {}
  copy(): Jar {
    return new Jar(new Map(this.cookies));
  }
  get header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  /** What a page's scripts may read of them (`document.cookie`). */
  readonly toScripts = new Map<string, string>();
  keep(line: string): void {
    const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
    if (/Max-Age=0\b/.test(line)) this.cookies.delete(name!);
    else this.cookies.set(name!, value!);
    if (!/; HttpOnly/.test(line)) this.toScripts.set(name!, value!);
  }
}

export const PAGE = 'https://page.example/';

export function cookieHost(jar: Jar, asked: string[] = []): HttpFetch {
  return async (url, init) => {
    asked.push(url);
    const req = Object.assign(Readable.from([Buffer.from((init?.body as string | undefined) ?? '')]), {
      method: init?.method ?? 'GET',
      headers: { ...init?.headers, cookie: jar.header, 'sec-fetch-site': 'same-origin' },
    });
    let status = 0;
    let sent = '';
    const res = {
      writeHead(code: number, headers: Record<string, string>) {
        status = code;
        if (headers['Set-Cookie']) jar.keep(headers['Set-Cookie']);
      },
      end: (body?: Buffer) => void (sent = body?.toString() ?? ''),
    };
    if (!(await deviceTicket(req as unknown as IncomingMessage, res as unknown as ServerResponse, new URL(url).pathname))) throw new Error(`the page's host has no ${url}`);
    return { status, headers: { get: () => null }, json: async () => JSON.parse(sent) as unknown, arrayBuffer: () => Promise.reject(new Error('JSON only')) };
  };
}
