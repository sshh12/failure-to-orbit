/**
 * THE PLAYER'S CREWS ON THE PAGE, from the menu on and through every flight: the panel, whoever opens it, and the invitation that
 * waits for an answer. In the menu that is a card of its own; in a flight it stands where every question to the pilot does.
 */
import type { CommandResult } from '@/core/contracts/controls';
import type { ClientStores, CrewAsk, UniverseCommands } from '@/core/contracts/session';
import { placeText } from '@/core/pilots';
import { createCrewPanel, crewsView, invitationsOf, type CrewPanel, type InvitationView } from '@/ui/crew';
import { callsignProblem } from './callsign';

/** What a crew may be called on the wire, bytes. */
const NAME_BYTES = 64;

export interface CrewDeskOptions {
  host: HTMLElement;
  stores: Pick<ClientStores, 'crews' | 'roster' | 'link'>;
  universe: Pick<UniverseCommands, 'crew'>;
  defs: Parameters<typeof placeText>[1];
  callsign(): string | null;
}

export interface CrewDesk {
  open(): void;
  /** The invitation to answer; null: there is none. */
  readonly invitation: InvitationView | null;
  /** Null: it is done; else why not. */
  answer(crew: string, yes: boolean): Promise<string | null>;
  /** With every frame: who has the page. */
  update(over: 'menu' | 'flight' | 'elsewhere'): void;
  dispose(): void;
}

export function createCrewDesk(o: CrewDeskOptions): CrewDesk {
  const { stores } = o;
  let isOpen = false;
  let stale = true;
  let shown: Parameters<CrewDesk['update']>[0] = 'elsewhere';

  const online = (): boolean => stores.link.get().state === 'online';
  /** (The wire takes no name that is too long and no callsign with a space in it: those are answered here.) */
  const ask = async (what: CrewAsk): Promise<string | null> => {
    const known = stores.roster.get().some((e) => e.accountId === what.invite);
    if (what.name !== undefined && new TextEncoder().encode(what.name).length > NAME_BYTES) return 'This name is too long';
    if (what.invite !== undefined && !known && callsignProblem(what.invite) !== null) return 'Nobody here is called that';
    const answer = await o.universe.crew(what).catch((e: unknown): CommandResult => ({ ok: false, reason: e instanceof Error ? e.message : String(e) }));
    return answer.ok ? null : (answer.reason ?? 'The server refused it');
  };

  /** Made when there is something to show for the first time. */
  let panel: CrewPanel | null = null;
  const made = (): CrewPanel => {
    const p = createCrewPanel({
      ask,
      onClose() {
        isOpen = false;
        draw();
      },
    });
    o.host.append(p.root);
    return p;
  };

  const invitation = (): InvitationView | null => (online() ? (invitationsOf(stores.crews?.get() ?? null)[0] ?? null) : null);
  const draw = (): void => {
    stale = false;
    const asks = shown === 'menu' && !isOpen ? invitation() : null;
    if (!isOpen && asks === null && panel === null) return;
    panel ??= made();
    const closed = !online() ? 'The universe cannot be reached now.' : o.callsign() === null ? 'Choose a callsign first: press Launch.' : null;
    const over = shown === 'flight' ? 'flight' : 'menu';
    panel.show(isOpen && shown !== 'elsewhere' ? crewsView(stores.crews?.get() ?? null, stores.roster.get(), (e) => placeText(e, o.defs), closed) : null, over);
    panel.card(asks);
  };
  const again = (): void => void (stale = true);
  const offs = [stores.crews, stores.roster, stores.link].map((store) => store?.subscribe(again));

  return {
    open() {
      isOpen = true;
      draw();
    },
    get invitation() {
      return invitation();
    },
    answer: (crew, yes) => ask({ crew, answer: yes }),
    update(over) {
      if (over !== shown) {
        // (It is opened again where the player goes next, if they want it there.)
        if (shown !== 'elsewhere') isOpen = false;
        shown = over;
        stale = true;
      }
      if (stale) draw();
    },
    dispose() {
      for (const off of offs) off?.();
      panel?.dispose();
    },
  };
}
