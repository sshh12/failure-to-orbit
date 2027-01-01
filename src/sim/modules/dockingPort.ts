/** A docking port as a kind of module: its state as data is ./dockingPortState.ts, captures and links are the island's. */
import { fast, inner, type KindOf, SAVED, slow } from './kind';
import { refreshPortStates } from './dockingPortState';

export const dockingPort: KindOf<'dockingPort'> = {
  type: 'dockingPort',
  // What the vessel says of the port is filled in by `settle`.
  create: (def) => ({ type: 'dockingPort', state: 'disabled', armed: def.armed ?? false, peer: null, progress: 0 }),
  fields: () => [
    fast('state', 'text', { words: ['disabled', 'ready', 'occupied', 'soft', 'hard', 'cooldown'] }),
    fast('armed', 'bool', SAVED),
    inner('peer.vesselId', 'text', { none: true }),
    inner('peer.partKey', 'text', { none: true }),
    slow('progress', 'f64', { quantum: 1e-3 }),
  ],
  set: {
    settle: refreshPortStates,
  },
};
