/**
 * WHAT THE USE BUTTON CAN DO. A new verb is one file here and one line below. On the wire a verb is its place in this list, which is
 * in the order of the alphabet.
 */
import { climb } from './climb';
import { couple } from './couple';
import { dock } from './dock';
import { fuel } from './fuel';
import { grab } from './grab';
import { latch } from './latch';
import { launch } from './launch';
import { leave } from './leave';
import { moor } from './moor';
import { open } from './open';
import { right } from './right';
import { sit } from './sit';
import { undock } from './undock';
import { wear } from './wear';
import { work } from './work';
import type { UseKind } from './registry';

export const USES: readonly UseKind[] = [climb, couple, dock, fuel, grab, latch, launch, leave, moor, open, right, sit, undock, wear, work];

const byVerb: ReadonlyMap<string, UseKind> = new Map(USES.map((u) => [u.verb, u]));

export function useOf(verb: string): UseKind | null {
  return byVerb.get(verb) ?? null;
}
export type { Driven, NearForm, OfferSink, UseContext, UseKind } from './registry';
