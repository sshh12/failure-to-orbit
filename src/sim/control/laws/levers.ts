/** WHAT A LAW HAS IN ITS HANDS: the channels of the station by name, as values and not as steps, and how it moves against a thing. */
import type { AssistView, StationState } from '@/core/contracts/control';
import type { FrameRef } from '@/core/contracts/frames';
import { directionSteps, stepsOf, valueOf } from '@/core/controls/bind';
import { v3, type Vec3 } from '@/core/math/vec3';

const at = (view: AssistView, id: string): number => view.profile.channels.findIndex((c) => c.id === id);

/** What is asked of a channel; 0 where the station has none of that name. */
export function asked(state: StationState, view: AssistView, id: string): number {
  const i = at(view, id);
  return i < 0 ? 0 : valueOf(view.profile.channels[i]!, state.controls.values[i]!);
}

export function answer(view: AssistView, applied: number[], id: string, value: number): void {
  const i = at(view, id);
  if (i >= 0) applied[i] = stepsOf(view.profile.channels[i]!, value);
}

/** A direction in vessel axes for the channel `hold`: the nose goes there before anything the instruments hold it to. */
export function point(view: AssistView, applied: number[], way: Vec3, out: (v: Vec3) => Vec3): void {
  const i = at(view, 'hold');
  if (i >= 0) applied[i] = directionSteps(out(way));
}

/** What is asked is what the modules get. */
export function plain(state: StationState, applied: number[]): void {
  const { values } = state.controls;
  for (let i = 0; i < values.length; i++) applied[i] = values[i]!;
}

/** A number of the law. */
export const param = (view: AssistView, name: string): number => view.profile.assist?.params?.[name] ?? 0;

export const clamp = (x: number, low: number, high: number): number => Math.min(high, Math.max(low, x));

/** Where a frame's origin is, and how the craft moves for somebody who rides it at `place`; vessel axes from the centre of mass. */
export function against(view: AssistView, ref: FrameRef, place: (at: NonNullable<ReturnType<AssistView['frame']>>) => Vec3): { p: Vec3; v: Vec3 } | null {
  const f = view.frame(ref);
  if (f === null) return null;
  const p = place(f);
  return { p, v: v3.neg(v3.add(f.v, v3.cross(f.w, v3.sub(p, f.p)))) };
}
