/** A PAGE THAT IS TOLD OF PEOPLE: what the server says goes through the codec and over a line, and `PeopleSeen` has what came of it. */
import type { FormDef } from '@/core/contracts/form';
import type { ClockState } from '@/core/contracts/net';
import type { PersonRules } from '@/core/contracts/person';
import type { ServerMessage } from '@/core/contracts/wire';
import { FrameTable } from '@/client/link/frames';
import type { DrawnFrames } from '@/client/net/frames';
import { PeopleSeen } from '@/client/net/people';
import { decodeFrame, encodeFrame, encodeMessage, HandleTableIn, HandleTableOut } from '@/net';
import { DelayLine, type DirectionProfile } from '@/net/injector/model';

export interface Listener {
  accountId: string;
  places: DrawnFrames;
  /** Up-time of the server, ms; the page has the same. */
  now(): number;
  clock(): ClockState | null;
  form(partDef: string): FormDef | null;
  rules(): PersonRules | undefined;
  gravity(bodyId: string, r: number): number;
}

export class Told {
  readonly seen: PeopleSeen;
  bytes = 0;
  private readonly table = new FrameTable();
  private readonly out = new HandleTableOut();
  private readonly known = new HandleTableIn();
  private readonly line: DelayLine;
  private readonly coming: { atMs: number; frame: Uint8Array }[] = [];

  constructor(
    private readonly o: Listener,
    profile: DirectionProfile,
    seed: number,
  ) {
    this.line = new DelayLine(profile, seed);
    this.seen = new PeopleSeen({ ...o, table: this.table, upNow: o.now, stands: () => null });
  }

  /** The server says so now. */
  say(messages: readonly ServerMessage[]): void {
    if (messages.length === 0) return;
    for (const m of messages) encodeMessage(m, this.out);
    const names = this.out.takePending();
    const frame = encodeFrame(names ? [names, ...messages] : [...messages], this.out);
    this.bytes += frame.byteLength;
    this.coming.push({ atMs: this.line.schedule(frame.byteLength, this.o.now()).arriveMs, frame });
  }

  /** What has come by now is known. */
  hear(): void {
    while (this.coming.length > 0 && this.coming[0]!.atMs <= this.o.now()) {
      const read = decodeFrame(this.coming.shift()!.frame, { source: 'server', handles: this.known });
      if (!read.ok) throw new Error(JSON.stringify(read.error));
      for (const m of read.messages as ServerMessage[]) {
        if (m.type === 'frames') this.table.handlers.frames!(m);
        else if (m.type === 'persons') this.seen.handlers.persons!(m);
        else if (m.type === 'people') this.seen.handlers.people!(m);
        else if (m.type === 'personOp') this.seen.handlers.personOp!(m);
        else if (m.type === 'personKey') this.seen.body(m);
      }
    }
  }

  /** The count of steps somebody is drawn at, which may be between two; null: they are not drawn. */
  drawnAt(id: string): number | null {
    return (this.seen as unknown as { all: ReadonlyMap<string, { at: number | null }> }).all.get(id)?.at ?? null;
  }
}
