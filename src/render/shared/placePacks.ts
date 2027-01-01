/**
 * LOOKS FROM THE PACKS THIS BUILD WAS LISTED WITH (`deploy/place-packs.json`), fetched from the server the page came from. A page asks
 * them for what has a form and a look: carriers, jets, vehicles, modules. The parts of rockets are made here as they were.
 */
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { LookDef } from '@/core/contracts/form';
import { readPack, type Pack, type PackList } from '@/core/packs';
import list from '../../../deploy/place-packs.json';
import { NotNow, packLooks, type LookSource } from './looks';
import { paintedAs } from './paint';

/** A pack that takes longer comes when it comes: whoever asked goes on without it, ms. */
const PATIENCE_MS = 5000;
/** A request that takes longer hangs, and the pack is asked for anew, ms. */
const HANGS_MS = 180_000;
/** What a material is called whose maps are their means. */
const MEAN = '.mean';

type Paint = NonNullable<LookDef['paint']>;

interface Opened {
  pack: Promise<Pack | null>;
  /** The same, or a refusal when it takes too long. */
  soon: Promise<Pack | null>;
  /** It is here. */
  in: boolean;
}

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function within<T>(coming: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, refuse) => (timer = setTimeout(() => refuse(new NotNow('its pack is still on its way', coming)), ms)));
  return Promise.race([coming, late]).finally(() => clearTimeout(timer));
}

export function placePackLooks(defs: DefLibrary, load: (address: string) => Promise<Response> = (address) => fetch(address), packs: Readonly<Record<string, Pick<PackList['packs'][string], 'hash'>>> = list.packs): LookSource {
  const opened = new Map<string, Opened>();
  /** The server has no packs: a development server answers with its page whatever it is asked for. */
  let none = false;

  const partsOf = (look: string): (PartDef | undefined)[] => (look.startsWith('vehicle:') ? (defs.vehicles[look.slice('vehicle:'.length)]?.parts.map((p) => defs.parts[p.def]) ?? []) : [defs.parts[look]]);
  const byForm = (look: string): boolean => {
    const parts = partsOf(look);
    return parts.length > 0 && parts.every((p) => p?.form && !p.visual);
  };

  /** The file at an address; null: the server has none there. Throws when it cannot be had now. */
  const file = async (address: string): Promise<ArrayBuffer | null> => {
    const answer = await load(address);
    if (answer.status === 429 || answer.status >= 500) throw new Error(`the server answered ${answer.status} for ${address}`);
    return answer.ok ? await answer.arrayBuffer() : null;
  };

  const fetched = async (address: string): Promise<Pack | null> => {
    const bytes = await file(address).catch((e: unknown) => {
      throw new NotNow(reason(e));
    });
    if (!bytes) return null;
    try {
      return readPack(bytes);
    } catch {
      none = true;
      return null;
    }
  };

  const source = packLooks((of) => {
    const hash = Object.hasOwn(packs, of) ? packs[of]!.hash : undefined;
    if (hash === undefined || none || !of.startsWith('look:')) return Promise.resolve(null);
    let asked = opened.get(of);
    if (!asked) {
      const pack = within(fetched(`/pack/${hash}.pack`), HANGS_MS);
      const made: Opened = { pack, soon: within(pack, PATIENCE_MS), in: false };
      opened.set(of, (asked = made));
      // (What did not come is asked of the server again by whoever asks next.)
      pack.then(
        () => (made.in = true),
        () => opened.delete(of),
      );
    }
    return asked.in ? asked.pack : asked.soon;
  });

  /** The colours of a look's slots; null: its parts give one slot two colours, and the look has the slots of all of them in one list. */
  const paintOf = (look: string): Paint | null => {
    const all: Paint = {};
    for (const [slot, colour] of partsOf(look).flatMap((p) => Object.entries(p?.look?.paint ?? {}))) if ((all[slot] ??= colour).default !== colour.default) return null;
    return all;
  };

  return {
    async ask(look, level) {
      const paint = byForm(look) ? paintOf(look) : null;
      if (!paint) return null;
      const mesh = await source.ask(look, level);
      if (!mesh) return null;
      const materials = mesh.materials.map((m) => {
        const mean = m.id.endsWith(MEAN) ? MEAN : '';
        return { ...m, id: paintedAs(m.id.slice(0, m.id.length - mean.length), paint) + mean };
      });
      // (Two looks may be the same bytes in other colours.)
      return { ...mesh, materials, key: `${mesh.key}/${materials.map((m) => m.id).join()}` };
    },
  };
}
