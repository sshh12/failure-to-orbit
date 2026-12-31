/** DOORS THAT OPEN TO WHOEVER WALKS AT THEM, and shut behind the last. The authoritative island says so; everybody else is told. */
import type { FormDef } from '@/core/contracts/form';
import type { PartKey } from '@/core/contracts/ids';
import { v3, type Vec3 } from '@/core/math/vec3';
import { TICKS_PER_SECOND } from '../clock';
import type { Profile } from '../control/stations';
import { eyeOf } from '../person/afloat';
import { handsOf, newHands } from '../person/hands';
import { facing } from '../person/heading';
import { AT_A_DOOR, awayFrom, type Beside, opensTo, sentOpen, waitsFor } from '../person/zones';
import type { IslandImpl } from './island';
import { swing } from './persons';
import type { Surroundings } from './surroundings';
import { airAbout, formsOf, mayUse } from './uses';

/** A door shuts so long after the last person left it, and is asked again to open or shut when it did not in this time, ticks. */
const SHUTS = 3 * TICKS_PER_SECOND;
const AGAIN = TICKS_PER_SECOND;

/** An open door somebody was at. */
export interface Doorway {
  key: PartKey;
  door: string;
  /** The last person at it. */
  by: string;
  /** The tick they were there, and that of the last order it was given. */
  at: number;
  asked: number;
}

const hands = newHands();
const own = new WeakMap<FormDef, boolean>();
/** Some door of the form opens by itself. */
function opens(form: FormDef): boolean {
  let known = own.get(form);
  if (known === undefined) own.set(form, (known = form.doors.some((d) => d.auto === true && d.joint !== null)));
  return known;
}

/** Where the hands of somebody on their feet want to go. */
function wishOf(profile: Profile, p: Beside['person']): Vec3 {
  const { moveX, moveY } = handsOf(profile.def, p.values, hands);
  const ahead = facing(p);
  return v3.addScaled(v3.scale(ahead, moveY), v3.cross(ahead, p.up), moveX);
}

/** Once a step of the people, when each of them is where the step has them. */
export function tendDoors(island: IslandImpl, at: Surroundings, profile: Profile): void {
  const rules = island.deps.rules.person!;
  const { doorways, tick } = island;
  for (const { person: p } of island.persons) {
    if (p.mode === 'station' || p.body.hurt >= 1) continue;
    const eye = eyeOf(p, rules);
    const keys = at.formsNear(p.frame, eye, AT_A_DOOR + 1, opens);
    if (keys.length === 0) continue;
    const doors = formsOf(at, p.frame, keys);
    let all: Beside | null = null;
    for (const n of doors) {
      for (const door of n.form.doors) {
        if (door.auto !== true || door.joint === null || awayFrom({ person: p, eye }, n, door) > AT_A_DOOR) continue;
        const f = at.find(n.key);
        const d = f === null ? null : at.drive(f, door.joint);
        if (d === null) continue;
        const name = `${n.key.craft}\n${n.key.part}\n${door.id}`;
        const known = doorways.get(name);
        if (known !== undefined) Object.assign(known, { by: p.account, at: tick });
        if (sentOpen(d)) {
          if (known === undefined) doorways.set(name, { key: n.key, door: door.id, by: p.account, at: tick, asked: -Infinity });
          continue;
        }
        if (p.mode !== 'stand' || (known !== undefined && tick - known.asked < AGAIN)) continue;
        // (Every room about them says what is behind the door, not only those with such doors.)
        all ??= { person: p, eye, near: formsOf(at, p.frame, at.formsNear(p.frame, eye, rules.reach.hand + 1)), outside: airAbout(island, at, p.frame, eye) };
        if (!mayUse(island, p.account)(n.craft, 'use') || !opensTo(all, n, door, wishOf(profile, p)) || waitsFor(all, n, d) !== null) continue;
        doorways.set(name, { key: n.key, door: door.id, by: p.account, at: tick, asked: tick });
        swing(island, p.account, { key: n.key, joint: door.joint, to: d.open });
      }
    }
  }
  for (const [name, way] of doorways) {
    if (tick - way.at < SHUTS || tick - way.asked < AGAIN) continue;
    const f = at.find(way.key);
    const joint = f?.part.def.form?.doors.find((x) => x.id === way.door)?.joint ?? null;
    const d = f === null || joint === null ? null : at.drive(f, joint);
    doorways.delete(name);
    if (d !== null && sentOpen(d)) swing(island, way.by, { key: way.key, joint: joint!, to: d.shut });
  }
}
