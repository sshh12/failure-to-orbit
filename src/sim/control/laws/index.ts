/**
 * THE LAWS between a hand and the machine: a control profile names one (`ControlProfile.assist.law`), and the same law flies for a hand
 * and for a plan. A new law is one file here and one line below.
 */
import type { AssistLaw } from '@/core/contracts/control';
import { attitude } from './attitude';
import { drive } from './drive';
import { final } from './final';
import { flight } from './flight';
import { hover } from './hover';
import { sail } from './sail';
import { slide } from './slide';

const LAWS: ReadonlyMap<string, AssistLaw> = new Map([attitude, slide, hover, drive, sail, flight, final].map((law) => [law.id, law]));

export function lawOf(id: string): AssistLaw {
  const law = LAWS.get(id);
  if (!law) throw new Error(`no assist law "${id}"; there are ${[...LAWS.keys()].join(', ')}`);
  return law;
}
