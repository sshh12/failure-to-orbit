/** A docking port as a kind of module: its state as data is ./dockingPortState.ts, captures and links are the island's. */
import type { ModuleKind } from './kind';
import { refreshPortStates } from './dockingPortState';

export const dockingPort: ModuleKind<'dockingPort'> = {
  kind: 'dockingPort',
  // Disarmed and free: what the vessel says of the port is filled in by `settle`.
  create: () => ({ type: 'dockingPort', state: 'disabled', armed: false, peer: null, progress: 0 }),
  copy: (s) => ({ ...s, peer: s.peer === null ? null : { ...s.peer } }),
  write(b, a, n, s) {
    a[n++] = s.armed ? 1 : 0;
    a[n++] = s.progress;
    b.refs[b.r++] = s.state;
    b.refs[b.r++] = s.peer === null ? null : s.peer.vesselId;
    b.refs[b.r++] = s.peer === null ? null : s.peer.partKey;
    return n;
  },
  read(b, a, n, s) {
    s.armed = a[n++] !== 0;
    s.progress = a[n++]!;
    s.state = b.refs[b.r++] as typeof s.state;
    const vesselId = b.refs[b.r++] as string | null;
    const partKey = b.refs[b.r++] as string;
    if (vesselId === null) s.peer = null;
    else if (s.peer === null || s.peer.vesselId !== vesselId || s.peer.partKey !== partKey) s.peer = { vesselId, partKey };
    return n;
  },
  work: 0,
  settle: refreshPortStates,
};
