/**
 * THE PLAYER'S CREWS as the server tells them, and what the people in them are called: the message names accounts, and the
 * callsigns of those who are not online are asked for.
 */
import type { CrewsState } from '@/core/contracts/session';
import type { CrewsMessage } from '@/core/contracts/wire';
import type { Handlers } from './handlers';

export interface CrewsHost {
  readonly me: string;
  callsignOf(accountId: string): string | null;
  /** Ask the server; `renamed` is called with its answer. */
  askNames(accountIds: readonly string[]): void;
  show(crews: CrewsState | null): void;
}

export class Crews {
  private said: CrewsMessage | null = null;
  private names: ReadonlyMap<string, string> = new Map();
  private asked = new Set<string>();

  constructor(private readonly host: CrewsHost) {}

  clear(): void {
    this.said = null;
    this.asked.clear();
    this.host.show(null);
  }

  /** Somebody's callsign may be known now. */
  renamed(): void {
    if (this.said === null) return;
    const names = this.read(this.said);
    if (names.size !== this.names.size) this.show(this.said, names);
  }

  readonly handlers: Handlers = {
    crews: (m) => {
      this.said = m;
      this.show(m, this.read(m));
      const strange = this.people(m).filter((id) => !this.names.has(id) && !this.asked.has(id));
      if (strange.length === 0) return;
      for (const id of strange) this.asked.add(id);
      this.host.askNames(strange);
    },
  };

  private people(m: CrewsMessage): string[] {
    return [...new Set([...m.mine.flatMap((c) => [...Object.keys(c.members), ...Object.keys(c.invited)]), ...m.invited.map((i) => i.by)])];
  }

  private read(m: CrewsMessage): Map<string, string> {
    return new Map(this.people(m).flatMap((id) => ((name) => (name === null ? [] : [[id, name] as const]))(this.host.callsignOf(id))));
  }

  private show(m: CrewsMessage, names: ReadonlyMap<string, string>): void {
    this.names = names;
    this.host.show({ me: this.host.me, mine: m.mine, invited: m.invited, names });
  }
}
