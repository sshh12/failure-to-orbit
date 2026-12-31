/**
 * THE ACCOUNT ON ITS WAY INTO A PAGE INSTALLED FROM THE BROWSER. A key cannot leave the browser it was made in, and Safari
 * gives a page on the home screen a storage of its own: empty, but for a copy of the site's cookies made once, when it is
 * installed. So while the game is looked at in the browser, a ticket lies in a cookie that no script reads
 * (deploy/roles/deviceTicket.ts), and the installed page brings it, with a key of its own, at its first start.
 *
 * A TICKET LAPSES IN MINUTES, and the browser keeps THE SAME ONE alive for as long as somebody looks at the game there: the copy
 * that left with the installed page lives and lapses with it. An installed page that is opened too late has therefore only to
 * wait until the game is looked at in the browser again.
 *
 * It has no timers and no page: whoever owns it calls `look` when the page is looked at, and again when `look` says.
 */
import type { HttpFetch } from '../endpoints';
import type { DeviceIdentity } from './index';

/** The cookie, by way of the page's own host. Each rejects when the host does not do it. */
export interface TicketCookie {
  put(ticket: string): Promise<void>;
  /** Null: there is none. */
  take(): Promise<string | null>;
  clear(): Promise<void>;
}

export function pageCookie(fetch: HttpFetch, pageUrl: string): TicketCookie {
  const post = async (path: string, body: Record<string, string>, also?: number): Promise<{ status: number; json(): Promise<unknown> }> => {
    const res = await fetch(new URL(path, pageUrl).href, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (res.status !== 200 && res.status !== 204 && res.status !== also) throw new Error(`${path} answered ${res.status}`);
    return res;
  };
  return {
    put: async (ticket) => void (await post('/device', { ticket })),
    async take() {
      const res = await post('/device/take', {}, 404);
      if (res.status !== 200) return null;
      const { ticket } = (await res.json()) as { ticket?: unknown };
      return typeof ticket === 'string' ? ticket : null;
    },
    clear: async () => void (await post('/device/clear', {})),
  };
}

export type Arrival =
  /** Nobody is on the way: the account is here, or this is the browser it would come from. */
  | 'none'
  | 'asking'
  /** The ticket has lapsed: the pilot follows once the game is looked at in the browser again. */
  | 'lapsed'
  /** No ticket came with this page, or it was used: a recovery code is the way, or a new pilot. */
  | 'absent';

/** The browser vouches for its ticket again when this share of its time is over: a page installed at any moment has the rest. */
const VOUCH_AFTER = 0.4;
/** A browser that could not, and one without an account yet, looks again after this long; an installed page asks sooner, ms. */
const BROWSER_AGAIN_MS = 60_000;
const INSTALLED_AGAIN_MS = 5_000;

export interface HandoverOptions {
  device: Pick<DeviceIdentity, 'accountId' | 'ticket' | 'join'>;
  cookie: TicketCookie;
  /** This is the installed page; false: the browser it is installed from. */
  installed: boolean;
  now(): number;
}

export class Handover {
  arrival: Arrival = 'none';
  private vouchedFor: string | null = null;
  private vouchAt = -Infinity;

  constructor(private readonly o: HandoverOptions) {}

  /** What there is to do now is done. The answer: when to look again, ms from now; null: only when the page is looked at anew. */
  look(): Promise<number | null> {
    return this.o.installed ? this.join() : this.vouch();
  }

  private async vouch(): Promise<number> {
    const { device, cookie, now } = this.o;
    const { accountId } = device;
    if (accountId === null) return BROWSER_AGAIN_MS;
    if (accountId === this.vouchedFor && now() < this.vouchAt) return this.vouchAt - now();
    try {
      // (Read each time: another tab may have left one of its own, and it is the cookie's that a page takes along.)
      const held = await cookie.take();
      const got = await device.ticket(held);
      if (!got.ok) return BROWSER_AGAIN_MS;
      if (got.ticket !== held) await cookie.put(got.ticket);
      this.vouchedFor = accountId;
      this.vouchAt = now() + got.expiresInS * 1000 * VOUCH_AFTER;
      return this.vouchAt - now();
    } catch {
      return BROWSER_AGAIN_MS;
    }
  }

  private async join(): Promise<number | null> {
    const { device, cookie } = this.o;
    if (device.accountId !== null) {
      this.arrival = 'none';
      return null;
    }
    if (this.arrival === 'none') this.arrival = 'asking';
    try {
      const held = await cookie.take();
      if (held === null) {
        this.arrival = 'absent';
        return null;
      }
      const got = await device.join(held);
      if (got.ok) {
        this.arrival = 'none';
        // (It is spent: a cookie that stays says nothing to anybody.)
        cookie.clear().catch(() => undefined);
        return null;
      }
      if (got.status === 409) this.arrival = 'lapsed';
      else if (got.status === 410) this.arrival = 'absent';
      else return Math.max(INSTALLED_AGAIN_MS, 1000 * (got.retryAfterS ?? 0));
      return null;
    } catch {
      return INSTALLED_AGAIN_MS;
    }
  }
}
