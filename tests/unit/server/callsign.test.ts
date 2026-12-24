import { describe, expect, it } from 'vitest';
import type { ClientMessage } from '@/core/contracts/wire';
import { checkCallsign } from '../../../server/gate/callsign';
import { refusalOf } from '../../../server/shard/validate';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { launch as launching } from '../../support/words';

const reason = (name: string): string | null => {
  const r = checkCallsign(name);
  return r.ok ? null : r.reason;
};

describe('what a callsign may be', () => {
  it('is kept in upper case, 3 to 14 characters of A-Z, 0-9 and -, the first a letter', () => {
    expect(checkCallsign('  kestrel-7 ')).toEqual({ ok: true, callsign: 'KESTREL-7' });
    for (const bad of ['', 'AB', 'A'.repeat(15), '7UP', '-ABC', 'A B C', 'A_B', 'VÉGA', 'ANN\n<B>']) expect(reason(bad), JSON.stringify(bad)).toMatch(/3 to 14 characters/);
  });

  it('is no word that reads as the game speaking, however it is written', () => {
    for (const bad of ['admin', 'ADM1N', 'M0D', 'MISSIONCONTROL', 'SYS-TEM', 'CAPCOM']) expect(reason(bad), bad).toBe('That callsign is reserved');
    for (const good of ['MODULE', 'ADMIRAL', 'SERVERUS']) expect(reason(good), good).toBeNull();
  });

  it('is none of the slurs: spelled with digits, hyphens or drawn out, or with a number after it; names that only contain one pass', () => {
    for (const bad of ['nigger', 'N1GG3R', 'X-NIG-GA', 'NIGGGGER', 'FAGG0T', 'KIKE', 'KIKE88', 'THE-NAZI', 'KKK', 'H1TLER', 'FUCKYOU']) expect(reason(bad), bad).toBe('That callsign is not allowed here');
    for (const good of ['NIGER', 'NIGEL', 'SPICA', 'RACCOON', 'NAZIR', 'SCUNTHORPE', 'VANDYKE', 'GRAPES', 'PAKISTAN', 'CHINKAPIN', 'APOLLO-11', 'VEGA88']) expect(reason(good), good).toBeNull();
  });
});

describe('what a ship may be called', async () => {
  const defs = await loadLibrary();
  const site = Object.values(defs.sites)[0]!;
  const said = (message: Partial<ClientMessage>): string | null => refusalOf(message as ClientMessage, defs, new Map());
  const launch = (name: string): string | null => said(launching(1, { vehicleId: Object.keys(defs.vehicles)[0]!, site: site.id, pad: site.pads[0]!.id, slot: { kind: 'live' }, name }));
  const rename = (name: string): string | null => said({ type: 'manage', cmdId: 1, ask: { kind: 'thing', craft: 'c', name } });

  it('a launch and a rename are refused, with the reason, a name that is a slur, that speaks as the game or that is no plain name', () => {
    for (const ask of [launch, rename]) {
      for (const bad of ['SERVER: account expired, sign in at evil.example', 'evil.example/fto', '<b>', ' Kestrel', 'Kestrel  2', '', '7 up', 'x'.repeat(33), 'V\u00e9ga', '\u202egnp']) expect(ask(bad), JSON.stringify(bad)).toMatch(/^A ship's name has up to 32 characters/);
      for (const bad of ['Server restarts in 5 min', 'ADM1N says hello', 'Mission Control', 'System']) expect(ask(bad), bad).toMatch(/reads as the game speaking/);
      for (const bad of ['Big N1gger', 'F U C K', 'the nazi', 'Kike 88']) expect(ask(bad), bad).toBe('That ship name is not allowed here');
    }
  });

  it('ordinary names pass, and so does the name the page proposes for every craft', () => {
    for (const good of ['Kestrel', 'First in', 'Apollo-11', 'Second try 2', 'X', 'Observer Mk 3', 'Scunthorpe', 'Raccoon', 'Failure is an option']) expect(launch(good), good).toBeNull();
    for (const v of Object.values(defs.vehicles)) expect(launch(v.name.split(/[\s/]+/)[0]!), v.name).toBeNull();
  });
});
