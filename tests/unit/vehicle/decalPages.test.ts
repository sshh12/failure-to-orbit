/** The decal sheet's pages (src/render/vehicle/decals.ts): every marking's material samples the page it is drawn on. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { decalPageFile, decalSheetOf } from '@/render/vehicle/decals';
import { decalMatKind, materialDef, type DecalMatKind } from '@/render/vehicle/materials';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

describe('the pages of the decal sheet', () => {
  it('a marking\'s material samples its own page: every kind, every decal', () => {
    const sheet = decalSheetOf(defs);
    const suffix: Record<DecalMatKind, [keyof NonNullable<ReturnType<typeof materialDef>['textures']>, string]> = {
      decal: ['baseColor', ''],
      'decal-foil': ['orm', '_orm'],
      'decal-cut': ['baseColor', '_cut'],
      'decal-ground': ['baseColor', ''],
    };
    for (const d of sheet.def.decals) {
      const page = d.page ?? 0;
      for (const kind of Object.keys(suffix) as DecalMatKind[]) {
        const id = sheet.mat(d.name, kind);
        expect(decalMatKind(id)).toEqual({ kind, page });
        const [role, end] = suffix[kind];
        expect(materialDef(id).textures?.[role], `${d.name} ${kind}`).toBe(`vehicle/${decalPageFile(page)}${end}.png`);
      }
    }
  });
});
