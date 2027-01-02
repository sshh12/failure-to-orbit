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
 * It has no timers, no page AND NO CLOCK: a ticket lapses by the server's clock, and a page's own may stand still while the
 * phone sleeps, so nothing here can tell that a ticket is still good. Whoever owns it calls `look` each time the page comes
 * into view, and again when `look` says; the browser vouches at every one.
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
  /** No ticket came with this page, or it was used: the pilot stays in the browser, and this page begins with a new one. */
  | 'absent';

/** The browser vouches for its ticket again when this share of its time is over, and after ten minutes at the latest: a ticket that was used is replaced for the next page. */
const VOUCH_AFTER = 0.4;
const VOUCH_MS = 600_000;
/** Who was not answered asks again after this long (a phone that wakes has its network back in seconds); the browser then less and less often, up to the longest, ms. */
const AGAIN_MS = 5_000;
const LONGEST_MS = 60_000;

export interface HandoverOptions {
  device: Pick<DeviceIdentity, 'accountId' | 'ticket' | 'join'>;
  cookie: TicketCookie;
  /** This is the installed page; false: the browser it is installed from. */
  installed: boolean;
}

export class Handover {
  arrival: Arrival = 'none';
  /** How often in a row the browser could not vouch. */
  private failed = 0;

  constructor(private readonly o: HandoverOptions) {}

  /** What there is to do now is done. The answer: when to look again, ms from now; null: only when the page is looked at anew. */
  look(): Promise<number | null> {
    return this.o.installed ? this.join() : this.vouch();
  }

  private async vouch(): Promise<number> {
    const { device, cookie } = this.o;
    if (device.accountId === null) return LONGEST_MS;
    try {
      // (Read each time: another tab may have left one of its own, and it is the cookie's that a page takes along.)
      const held = await cookie.take();
      const got = await device.ticket(held);
      if (got.ok) {
        if (got.ticket !== held) await cookie.put(got.ticket);
        this.failed = 0;
        return Math.min(VOUCH_MS, got.expiresInS * 1000 * VOUCH_AFTER);
      }
    } catch {
      // (The page's own host was not reached: as with a server that did not answer.)
    }
    return Math.min(LONGEST_MS, AGAIN_MS * 2 ** this.failed++);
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
      else return Math.max(AGAIN_MS, 1000 * (got.retryAfterS ?? 0));
      return null;
    } catch {
      return AGAIN_MS;
    }
  }
}
