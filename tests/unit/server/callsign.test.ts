import { describe, expect, it } from 'vitest';
import { checkCallsign } from '../../../server/gate/callsign';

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
