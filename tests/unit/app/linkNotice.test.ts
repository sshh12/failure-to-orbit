/** The words of the link: what a pilot in flight is told, and which callsigns the page takes and proposes. */
import { describe, expect, it } from 'vitest';
import { callsignProblem, suggestCallsign } from '@/app/callsign';
import { linkNotice, NO_LINK } from '@/app/linkNotice';

describe('the notice in flight', () => {
  it('is silent while the link is up, and counts down the held seat while it is not', () => {
    expect(linkNotice({ state: 'online', graceRemaining: null, reason: null })).toBeNull();
    expect(linkNotice({ state: 'reconnecting', graceRemaining: 41.2, reason: null })).toMatch(/SHOWN AS LAST SEEN .* SEAT IS HELD 42 s/);
    expect(linkNotice({ state: 'reconnecting', graceRemaining: 0, reason: null })).toMatch(/UNATTENDED/);
    for (const graceRemaining of [41.2, 0]) expect(linkNotice({ state: 'reconnecting', graceRemaining, reason: null }, null, 0, false), 'on their feet').not.toMatch(/SHIP|SEAT|FLIES/);
  });

  it('says what a ship that stands with the link up waits for', () => {
    const online = { state: 'online', graceRemaining: null, reason: null } as const;
    const waits = { kind: 'held', text: 'Waiting for the other pilots: 8 s at most', vesselIds: [], accountIds: [] } as const;
    expect(linkNotice(online, { rate: 0, limitedBy: { ...waits, vesselIds: [], accountIds: [] } })).toBe('WAITING FOR THE OTHER PILOTS: 8 s AT MOST');
    expect(linkNotice(online, { rate: 1, limitedBy: null })).toBeNull();
  });

  it('says that the flight waits for the ground when that lasts, not while the ground comes in as usual', () => {
    const online = { state: 'online', graceRemaining: null, reason: null } as const;
    expect(linkNotice(online, { rate: 0, limitedBy: null }, 0.5)).toBeNull();
    expect(linkNotice(online, { rate: 0, limitedBy: null }, 5)).toMatch(/WAITING FOR THE GROUND/);
    expect(linkNotice(NO_LINK, null, 5)).toMatch(/WAITING FOR THE GROUND/);
    expect(linkNotice({ state: 'reconnecting', graceRemaining: 30, reason: null }, { rate: 0, limitedBy: null }, 5)).toMatch(/CONNECTION LOST/);
  });

  it('gives the server’s reason for a refusal', () => {
    expect(linkNotice({ state: 'queued', graceRemaining: null, reason: '8 pilots are in the game from your network address.' })).toBe('8 PILOTS ARE IN THE GAME FROM YOUR NETWORK ADDRESS.');
    expect(linkNotice({ state: 'incompatible', graceRemaining: null, reason: 'Another version.' })).toBe('ANOTHER VERSION.');
  });
});

describe('callsigns', () => {
  it('takes what the account service takes, however it is typed', () => {
    for (const good of ['heron-1', ' ABC ', 'A1234567890123']) expect(callsignProblem(good), good).toBeNull();
    for (const bad of ['', 'AB', '1ABC', 'A12345678901234', 'TWO WORDS', '<b>']) expect(callsignProblem(bad), bad).not.toBeNull();
  });

  it('only proposes callsigns that would do', () => {
    for (let i = 0; i < 200; i++) expect(callsignProblem(suggestCallsign(() => i / 200))).toBeNull();
  });
});
