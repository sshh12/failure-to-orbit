"""Repair of the coastal overshoot in the global height source (ETOPO 2022 15"), and the patch of an existing bake.

WHAT THE SOURCE HOLDS. ETOPO 2022 merges a land model, whose cells are fractional metres, with bathymetry, whose
cells are whole metres. Around many oceanic islands the cells between the land model's coast and the sound sea
floor are whole numbers ABOVE sea level that climb toward the island: a ring one to three cells wide, kilometres
high (Trindade: 5,193 m beside land of 478 m; St Helena 3,478 m; Fernando de Noronha 3,677 m), the sea floor's
slope continued upward where it should have met the shore. The source tiles carry it as published (the bake's own
record of each tile's maximum, written when the tiles were first copied, shows the same values).

THE RULE (CFG). W = the cells that are a whole number of metres above 0. A GROUP is an 8-connected set of W
(longitude wraps). A group is an OVERSHOOT when
  1. it touches the sea (one of its neighbours is at or below 0 m);
  2. its highest cell stands at least MIN_EXCESS_M above the highest land-model cell (positive, not in W) within
     LAND_NEAR_CELLS cells of the group, or above sea level where there is none;
  3. it has a shore to climb toward or to stand around: land-model cells within LAND_NEAR_CELLS cells, or a sea cell
     that it encloses (a lagoon: no atoll rim stands MIN_EXCESS_M above the sea);
  4. it is a coastal ring, not a land mass: at most MAX_GROUP_CELLS cells;
  5. it lies equatorward of the polar prefilter (etopo.prefilter_limit_deg): poleward of it the land of ETOPO is
     itself in whole metres (the islands off the Antarctic Peninsula).
Rules 3 to 5 keep the land that ETOPO holds in whole metres: the Caucasus (one group of 823,000 cells), Visokoi and
Silhouette (whole islands with no land-model cell: they pass rules 1 and 2). No rule on the source alone tells such
an island from an overshoot that has neither a land-model cell near nor a lagoon (Funafuti, Oroluk, the Gardner
Pinnacles): those stay, and the record lists them. The water mask's own source (MODIS MOD44W) was tried as rule 3
and is not used: it holds no land at Visokoi and twice St Helena's area as land. Every cell of an overshoot group is
sea floor: it gets the harmonic interpolation (the mean of its four neighbours, iterated to a fixed point) between
the sound sea cells around the group and SEA LEVEL at the land cells around it, at most SEA_MAX_M. Land-model cells
and sea cells are never changed. W groups that fail a rule stay as they are (among them ETOPO's small whole-metre
specks, bake-earth hand-off section 9); the groups that pass rules 1 and 2 and fail rule 3 or 5 are listed in the
record with the rule they fail, and so is every group larger than rule 4 allows that holds a cell of MIN_EXCESS_M
(rules 1 and 2 are not evaluated on a land mass).

WHERE IT RUNS. In a bake from scratch, etopo.build_memmap repairs the memmap after the tiles are copied and before
the polar prefilter, so every level derives from the repaired source. For the EXISTING bake, `bake.py coastfix`:
  plan    builds the memmap as the first bake had it (unrepaired), finds the groups, lists the level-7 tiles whose
          samples read a repaired cell, and proves that the bake's own code on this memmap gives every one of those
          stored tiles byte for byte (the cause is the source, the tools reproduce the bake); writes nothing to the
          tile set
  apply   repairs the memmap, re-bakes those level-7 tiles and the tiles of the levels above the resident level that
          average a changed sample, and writes the tiles that differ (the originals are kept under
          data/cache/earth/work/coastfix-backup); then the layers derived from the heights for the same tiles
  resident   what the repair would change in the resident levels (0..RESIDENT_HEIGHT_LEVEL): a report, no tile written
  resident-apply   STEP TWO: the resident levels written, each tile a patch of the first bake's in its own encoding
          (common/hpatch.py), proven local per tile; the manifest is stamped by `manifest` once the original mission has
          kept its state hash; resident-restore puts the first bake's tiles of those levels back
The resident levels are the stable surface of the simulation: `apply` and `albedo` never write them, and
`resident-apply` writes them only as local patches. A tile whose bytes change gets its new content hash in the same step: `apply` and `albedo` end by writing a
record of the tiles they changed per layer (data/cache/earth/state/<layer>-earth-coastfix/applied.json) and the
manifest; the record enters the layer's build hash (manifest.build_hash) and so the manifest's contentHash, and it
is named so that it enters NEITHER the build hash of the layer's global scope NOR a region's: the configurations
of the steps that depend on those (the global land cover, the regional layers) stand, and no unit is re-baked.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np

from earth import etopo, paths
from earth.util import log, read_json, write_json

CFG = {"v": 1, "minExcessM": 500.0, "landNearCells": 3, "maxGroupCells": 5000, "seaMaxM": -1.0}
MIN_EXCESS_M = CFG["minExcessM"]
LAND_NEAR_CELLS = CFG["landNearCells"]
MAX_GROUP_CELLS = CFG["maxGroupCells"]
SEA_MAX_M = CFG["seaMaxM"]
WHOLE_DIR = paths.WORK / "coastfix-whole"          # per source tile: the whole positive cells (global row, col, metres)
CELLS = paths.WORK / "coastfix-cells.npz"          # the repaired cells: row, col, old and new counts, group
APPLIED = paths.STATE / "etopo_coastfix.done"      # the memmap holds the repaired cells
BACKUP = paths.WORK / "coastfix-backup"
RECORD = Path(__file__).resolve().parent / "coastfix.json"
W, H = etopo.W, etopo.H


# -- the whole positive cells of the source ------------------------------------------------------------------------
def collect(name: str, a: np.ndarray) -> None:
    """Record the whole positive cells of one source tile (called while the tile is copied into the memmap: the
    half-metre memmap cannot tell a whole number from a fraction that rounds to one)."""
    top, left = etopo.tile_origin(name)
    r, c = np.nonzero((a > 0.0) & (a == np.round(a)))
    WHOLE_DIR.mkdir(parents=True, exist_ok=True)
    tmp = WHOLE_DIR / f"{name}.tmp.npz"
    np.savez_compressed(tmp, row=(r + (90 - top) * etopo.CELLS_PER_DEG).astype(np.int32),
                        col=(c + (left + 180) * etopo.CELLS_PER_DEG).astype(np.int32), val=a[r, c].astype(np.float32))
    tmp.replace(WHOLE_DIR / f"{name}.npz")


def _whole_cells() -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    rows, cols, vals = [], [], []
    for n in etopo.tile_names():
        p = WHOLE_DIR / f"{n}.npz"
        if not p.is_file():
            raise FileNotFoundError(f"coastfix: the whole cells of {n} were not collected (build the memmap again)")
        with np.load(p) as z:
            rows.append(z["row"])
            cols.append(z["col"])
            vals.append(z["val"])
    row, col, val = (np.concatenate(v) for v in (rows, cols, vals))
    order = np.argsort(row.astype(np.int64) * W + col, kind="stable")
    return row[order].astype(np.int64), col[order].astype(np.int64), val[order].astype(np.float64)


def _groups(row: np.ndarray, col: np.ndarray) -> np.ndarray:
    """Group label of every whole cell: 8-connected, longitude wrapping (cells sorted by row * W + col)."""
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    lin = row * W + col
    src, dst = [], []
    for dr, dc in ((0, 1), (1, -1), (1, 0), (1, 1)):
        rr, cc = row + dr, (col + dc) % W
        ok = rr < H
        want = rr[ok] * W + cc[ok]
        k = np.searchsorted(lin, want)
        hit = (k < lin.size) & (lin[np.minimum(k, lin.size - 1)] == want)
        src.append(np.flatnonzero(ok)[hit])
        dst.append(k[hit])
    s, d = np.concatenate(src), np.concatenate(dst)
    g = coo_matrix((np.ones(s.size, np.int8), (s, d)), shape=(lin.size, lin.size))
    return connected_components(g, directed=False)[1]


def _window(mm, r0: int, r1: int, c0: int, c1: int) -> np.ndarray:
    """Metres of rows r0..r1-1 (clamped to the grid by the caller) and columns c0..c1-1 (wrapping)."""
    return np.asarray(mm[r0:r1][:, np.arange(c0, c1) % W]).astype(np.float64) * etopo.UNIT


def _harmonic(known: np.ndarray, value: np.ndarray) -> np.ndarray:
    """Harmonic fill of the cells where `known` is False (none on the window's edge) from the known `value`s:
    every unknown cell the mean of its four neighbours, to a fixed point (deterministic Jacobi sweeps)."""
    v = np.where(known, value, 0.0)
    free = ~known
    for _ in range(20000):
        m = 0.25 * (np.roll(v, 1, 0) + np.roll(v, -1, 0) + np.roll(v, 1, 1) + np.roll(v, -1, 1))
        step = float(np.max(np.abs(m[free] - v[free])))
        v[free] = m[free]
        if step < 1e-3:
            return v
    raise ValueError("coastfix: the harmonic fill did not settle")


def find(mm) -> dict:
    """The overshoot groups of the UNREPAIRED, unfiltered memmap `mm`: {"cells": (row, col, old counts, new counts,
    group index), "groups": [...]}. Pure function of the source."""
    from scipy import ndimage
    row, col, val = _whole_cells()
    lab = _groups(row, col)
    n = int(lab.max()) + 1 if lab.size else 0
    gmax = np.full(n, -np.inf)
    np.maximum.at(gmax, lab, val)
    order = np.argsort(lab, kind="stable")
    bounds = np.searchsorted(lab[order], np.arange(n + 1))
    eight = np.ones((3, 3), bool)
    pad = LAND_NEAR_CELLS + 1
    out_r, out_c, out_old, out_new, out_g, groups, kept = [], [], [], [], [], [], []
    polar = etopo.prefilter_limit_deg()
    for g in np.flatnonzero(gmax >= MIN_EXCESS_M):
        idx = order[bounds[g]:bounds[g + 1]]
        gr, gc = row[idx], col[idx]
        k0 = int(np.argmax(val[idx]))
        where = {"latDeg": round(float(etopo.lat_of_row(gr[k0])), 4),
                 "lonDeg": round(-180.0 + (gc[k0] + 0.5) / etopo.CELLS_PER_DEG, 4), "cells": int(idx.size), "maxM": float(gmax[g])}
        if idx.size > MAX_GROUP_CELLS:                           # rule 4 (and no window of a continent is read)
            kept.append(dict(where, fails="4: a land mass, not a coastal ring"))
            continue
        # columns relative to the group's first cell, unwrapped across the date line
        rel = (gc - gc[0] + W // 2) % W - W // 2
        r0, r1 = max(0, int(gr.min()) - pad), min(H, int(gr.max()) + pad + 1)   # cut at a pole: rule 5 keeps such a group
        c0 = int(gc[0] + rel.min()) - pad
        c1 = int(gc[0] + rel.max()) + pad + 1
        win = _window(mm, r0, r1, c0, c1)
        cells = np.zeros(win.shape, bool)
        cells[gr - r0, gc[0] + rel - c0] = True
        if float(np.abs(etopo.lat_of_row(gr)).max()) < polar and not np.array_equal(np.sort(win[cells]), np.sort(val[idx])):
            raise ValueError("coastfix: the memmap does not hold the source values of a group (already repaired?)")
        # every whole positive cell of the window (other groups too): what is positive and not whole is the land model
        lo, hi = np.searchsorted(row, [r0, r1])
        wr, wc = row[lo:hi], col[lo:hi]
        wrel = (wc - c0) % W
        inside = wrel < win.shape[1]
        whole = np.zeros(win.shape, bool)
        whole[wr[inside] - r0, wrel[inside]] = True
        land_model = (win > 0.0) & ~whole
        ring = ndimage.binary_dilation(cells, structure=eight) & ~cells
        if not (ring & (win <= 0.0)).any():
            continue                                             # rule 1: an enclosed group is not a coast
        near = ndimage.binary_dilation(cells, structure=eight, iterations=LAND_NEAR_CELLS) & land_model
        land_top = float(win[near].max()) if near.any() else 0.0
        if gmax[g] - land_top < MIN_EXCESS_M:
            continue                                             # rule 2
        lagoon = int((ndimage.binary_fill_holes(cells) & ~cells & (win <= 0.0)).sum())
        where = dict(where, landModelTopNearM=round(land_top, 1), landModelCellsNear=int(near.sum()), enclosedSeaCells=lagoon)
        if not near.any() and lagoon == 0:
            kept.append(dict(where, fails="3: no land model near and no sea enclosed (an island in whole metres, or an overshoot the rule cannot tell from one)"))
            continue
        if float(np.abs(etopo.lat_of_row(gr)).max()) >= polar:
            kept.append(dict(where, fails="5: in the polar rows"))
            continue
        jj, ii = np.nonzero(cells)
        k = int(np.argmax(win[cells]))
        fill = _harmonic(~cells, np.minimum(win, 0.0))
        new = np.minimum(fill[cells], SEA_MAX_M)
        out_r.append(jj + r0)
        out_c.append((ii + c0) % W)
        out_old.append(np.floor(win[cells] / etopo.UNIT + 0.5).astype(np.int16))
        out_new.append(np.floor(new / etopo.UNIT + 0.5).astype(np.int16))
        out_g.append(np.full(jj.size, len(groups), np.int32))
        groups.append({"latDeg": round(float(etopo.lat_of_row(jj[k] + r0)), 4),
                       "lonDeg": round(-180.0 + ((ii[k] + c0) % W + 0.5) / etopo.CELLS_PER_DEG, 4),
                       "cells": int(jj.size), "maxM": float(gmax[g]), "landModelTopNearM": round(land_top, 1),
                       "landModelCellsNear": int(near.sum()), "seaCellsNext": int((ring & (win <= 0.0)).sum()),
                       "enclosedSeaCells": lagoon,
                       "repairedMinM": round(float(new.min()), 1), "repairedMaxM": round(float(new.max()), 1)})
    cat = (lambda v, t: np.concatenate(v).astype(t) if v else np.zeros(0, t))
    cells = (cat(out_r, np.int64), cat(out_c, np.int64), cat(out_old, np.int16), cat(out_new, np.int16), cat(out_g, np.int32))
    return {"cells": cells, "groups": groups, "notTaken": kept, "wholeCells": int(row.size), "wholeGroups": n}


def repair_memmap(mm) -> dict:
    """Find the overshoot groups in the unrepaired, unfiltered memmap and write their repaired cells into it."""
    if APPLIED.is_file():
        raise RuntimeError("coastfix: the memmap is already repaired")
    found = find(mm)
    r, c, old, new, g = found["cells"]
    np.savez_compressed(CELLS, row=r, col=c, old=old, new=new, group=g)
    for k in range(r.size):
        mm[r[k], c[k]] = new[k]
    mm.flush()
    APPLIED.write_text(json.dumps(CFG, sort_keys=True), encoding="utf-8")
    log(f"coastfix: {len(found['groups'])} overshoot groups, {r.size} cells repaired in the source memmap "
        f"({found['wholeCells']} whole positive cells in {found['wholeGroups']} groups looked at)")
    return found


def clear() -> None:
    """Forget the collected cells and the repair marker (with the memmap they belong to)."""
    for p in list(WHOLE_DIR.glob("*.npz")) if WHOLE_DIR.is_dir() else []:
        p.unlink()
    for p in (CELLS, APPLIED):
        if p.exists():
            p.unlink()


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# -- the patch of an existing bake: heights ------------------------------------------------------------------------
PLAN = paths.WORK / "coastfix-plan.json"
PINNED = paths.RESIDENT_HEIGHT_LEVEL          # levels 0..PINNED: never encoded anew, patched by step two only
REACH_DEG = 0.02                              # a cell reaches samples within 2 cells (0.0083 deg) and one border sample


def _backup_path(layer: str, face: int, level: int, x: int, y: int) -> Path:
    from earth import tiles
    return BACKUP / layer / str(face) / str(level) / str(x) / tiles.tile_file(layer, face, level, x, y).name


def _original(layer: str, face: int, level: int, x: int, y: int) -> bytes:
    """The tile's file as it was before this repair first wrote it (the live file when it never did)."""
    from earth import tiles
    b = _backup_path(layer, face, level, x, y)
    return b.read_bytes() if b.is_file() else tiles.tile_file(layer, face, level, x, y).read_bytes()


def _replace(layer: str, face: int, level: int, x: int, y: int, data: bytes) -> bytes | None:
    """Make the live tile `data` (keeping the original under BACKUP before the first write). Returns the original
    bytes when the tile now differs from its original, else None. Running a step again writes nothing and returns
    the same."""
    from earth import tiles
    p = tiles.tile_file(layer, face, level, x, y)
    cur = p.read_bytes()
    was = _original(layer, face, level, x, y)
    if data != cur:
        b = _backup_path(layer, face, level, x, y)
        if not b.is_file():
            b.parent.mkdir(parents=True, exist_ok=True)
            b.write_bytes(cur)
        tiles.write_file(p, data)
    return was if data != was else None


def _l7_candidates(row: np.ndarray, col: np.ndarray) -> list[tuple[int, int, int]]:
    """Level-7 tiles with a stored sample (border included) whose 4 x 4 stencil can read one of the cells: a
    superset; a candidate whose samples read none comes out byte-identical and is not written."""
    from common import cube
    from earth import hpyramid
    lat = etopo.lat_of_row(row)
    lon = -180.0 + (col + 0.5) / etopo.CELLS_PER_DEG
    out = set()
    for dla in (-REACH_DEG, 0.0, REACH_DEG):
        for dlo in (-REACH_DEG, 0.0, REACH_DEG):
            d = cube.lat_lon_to_dir(np.radians(np.clip(lat + dla, -90.0, 90.0)), np.radians(lon + dlo))
            f, x, y, _, _ = hpyramid.locate(d, 7)
            out.update(zip(f.tolist(), x.tolist(), y.tolist()))
    return sorted(out)


def _parent_candidates(changed: list[tuple[int, int, int]], child_level: int) -> list[tuple[int, int, int]]:
    """Tiles of child_level - 1 whose samples (border included) can average a sample of the changed child tiles:
    the parents of each changed tile stretched by five child samples on every side (two for the parent's border
    sample, one for the stencil, one for the bilinear cell, one spare), across cube edges too. A superset."""
    from common import cube
    from earth import hpyramid
    m = 5.0 / 256.0
    k = np.array([-m, 0.5, 1.0 + m])
    u, v = np.meshgrid(k, k)
    out = set()
    for f, x, y in changed:
        d = cube.tile_uv_to_dir(f, child_level, x, y, u, v).reshape(-1, 3)
        pf, px, py, _, _ = hpyramid.locate(d, child_level - 1)
        out.update(zip(pf.tolist(), px.tolist(), py.tolist()))
    return sorted(out)


def _stats(key, level: int, old: np.ndarray, new_data: bytes, old_data: bytes) -> dict:
    from common import cube, frt1
    new = frt1.from_file_bytes(new_data)["heights"].astype(np.float64)
    delta = new - old
    j, i = np.unravel_index(int(np.argmax(np.abs(delta))), delta.shape)
    la, lo = cube.dir_to_lat_lon(cube.height_tile_dirs(key[0], level, key[1], key[2])[j, i])
    return {"tile": [key[0], level, key[1], key[2]], "changedSamples": int(np.count_nonzero(delta)),
            "maxAbsDeltaM": round(float(abs(delta[j, i])), 1),
            "at": {"latDeg": round(float(np.degrees(la)), 4), "lonDeg": round(float(np.degrees(lo)), 4)},
            "was": round(float(old[j, i]), 1), "now": round(float(new[j, i]), 1), "oldMaxM": round(float(old.max()), 1),
            "newMaxM": round(float(new.max()), 1), "oldSha256": sha256(old_data), "newSha256": sha256(new_data),
            "oldBytes": len(old_data), "newBytes": len(new_data)}


def plan() -> None:
    """Build the first bake's memmap, find the overshoot groups, prove the stored tiles against the tools."""
    from earth import heights, hpyramid, tiles
    if APPLIED.is_file():
        raise RuntimeError("coastfix plan: the memmap is already repaired (apply has run)")
    if not etopo.memmap_ready():
        if not etopo.MEMMAP.is_file():
            etopo.delete_memmap()          # records of an earlier, deleted memmap
        etopo.build_memmap(repair=False)
    mm = etopo.open_memmap()
    found = find(mm)
    r, c, old, new, g = found["cells"]
    np.savez_compressed(CELLS, row=r, col=c, old=old, new=new, group=g)
    cand = _l7_candidates(r, c)
    log(f"coastfix plan: {len(found['groups'])} overshoot groups, {r.size} cells; {len(cand)} level-7 candidate tiles")
    differ = [list(k) for k in cand
              if tiles.height_file_bytes(heights.l7_tile(mm, *k), heights.GLOBAL_SCALE)
              != tiles.tile_file("height", k[0], 7, k[1], k[2]).read_bytes()]
    checks = {"7": {"tiles": len(cand), "differ": differ}}
    level_c = cand
    for level in range(6, PINNED, -1):
        level_c = _parent_candidates(level_c, level + 1)
        cache = hpyramid.TileCache(level + 1, tiles.read_height)
        bad = []
        for f, x, y in level_c:
            h = hpyramid.downsample_tile(f, level, x, y, cache)
            if tiles.height_file_bytes(h, heights.GLOBAL_SCALE) != tiles.tile_file("height", f, level, x, y).read_bytes():
                bad.append([f, x, y])
            cache.trim()
        checks[str(level)] = {"tiles": len(level_c), "differ": bad}
    write_json(PLAN, {"cfg": CFG, "groups": found["groups"], "cells": int(r.size), "wholeCells": found["wholeCells"],
                      "wholeGroups": found["wholeGroups"], "notTaken": found["notTaken"],
                      "l7Candidates": [list(k) for k in cand], "reproduction": checks})
    for level, c_ in checks.items():
        log(f"coastfix plan: level {level}: the tools give {c_['tiles'] - len(c_['differ'])} of {c_['tiles']} stored "
            f"candidate tiles byte for byte")
    if any(c_["differ"] for c_ in checks.values()):
        raise RuntimeError("coastfix plan: the stored tiles are not what the bake gives on this source; nothing written")


def apply_heights() -> dict:
    """Repair the memmap; re-bake level 7 and the levels above the resident level; write what differs."""
    from earth import heights, hpyramid, tiles
    plan_ = read_json(PLAN)
    if any(c_["differ"] for c_ in plan_["reproduction"].values()):
        raise RuntimeError("coastfix apply: the plan did not reproduce the stored tiles")
    mm = np.load(etopo.MEMMAP, mmap_mode="r+")
    with np.load(CELLS) as z:
        r, c, old, new = z["row"], z["col"], z["old"], z["new"]
    now = np.array([mm[r[k], c[k]] for k in range(r.size)], np.int16)
    if not APPLIED.is_file():
        if not np.array_equal(now, old):
            raise RuntimeError("coastfix apply: the memmap does not hold the cells the plan read")
        for k in range(r.size):
            mm[r[k], c[k]] = new[k]
        mm.flush()
        APPLIED.write_text(json.dumps(CFG, sort_keys=True), encoding="utf-8")
    elif not np.array_equal(now, new):
        raise RuntimeError("coastfix apply: the memmap is marked repaired but does not hold the repaired cells")
    out: dict = {}
    changed = []
    rows = []
    from common import frt1
    for f, x, y in (tuple(k) for k in plan_["l7Candidates"]):
        data = tiles.height_file_bytes(heights.l7_tile(mm, f, x, y), heights.GLOBAL_SCALE)
        was = _replace("height", f, 7, x, y, data)
        if was is not None:
            changed.append((f, x, y))
            rows.append(_stats((f, x, y), 7, frt1.from_file_bytes(was)["heights"].astype(np.float64), data, was))
    out["7"] = rows
    log(f"coastfix apply: level 7: {len(changed)} of {len(plan_['l7Candidates'])} candidate tiles differ from the first bake")
    for level in range(6, PINNED, -1):
        cand = _parent_candidates(changed, level + 1)
        cache = hpyramid.TileCache(level + 1, tiles.read_height)
        changed, rows = [], []
        for f, x, y in cand:
            data = tiles.height_file_bytes(hpyramid.downsample_tile(f, level, x, y, cache), heights.GLOBAL_SCALE)
            was = _replace("height", f, level, x, y, data)
            if was is not None:
                changed.append((f, x, y))
                rows.append(_stats((f, x, y), level, frt1.from_file_bytes(was)["heights"].astype(np.float64), data, was))
            cache.trim()
        out[str(level)] = rows
        log(f"coastfix apply: level {level}: {len(changed)} of {len(cand)} candidate tiles differ from the first bake")
    return out


def resident_report(l4_changed: list[tuple[int, int, int]]) -> dict:
    """What the repair would change in the resident levels: each level derived from the level above as repaired
    (the levels above the resident level from disk, the resident ones from this computation). Writes no tile."""
    from common import frt1
    from earth import heights, hpyramid, tiles
    changed = list(l4_changed)
    would: dict = {}
    out: dict = {}
    for level in range(PINNED, -1, -1):
        above = dict(would)

        def loader(f, lv, x, y, above=above):
            return above[(f, x, y)] if (f, x, y) in above else tiles.read_height(f, lv, x, y)

        cand = _parent_candidates(changed, level + 1)
        cache = hpyramid.TileCache(level + 1, loader)
        would, changed, rows = {}, [], []
        for f, x, y in cand:
            was = tiles.tile_file("height", f, level, x, y).read_bytes()
            data = tiles.height_file_bytes(hpyramid.downsample_tile(f, level, x, y, cache), heights.GLOBAL_SCALE)
            if data != was:
                would[(f, x, y)] = frt1.from_file_bytes(data)["heights"]
                changed.append((f, x, y))
                st = _stats((f, x, y), level, tiles.read_height(f, level, x, y).astype(np.float64), data, was)
                rows.append({k: st[k] for k in ("tile", "changedSamples", "maxAbsDeltaM", "at", "was", "now")})
        out[str(level)] = rows
        worst = max(rows, key=lambda t: t["maxAbsDeltaM"]) if rows else None
        log(f"coastfix resident: level {level}: {len(rows)} tiles would change"
            + (f"; largest {worst['maxAbsDeltaM']} m at {worst['at']} ({worst['was']} -> {worst['now']})" if worst else ""))
    return out


# -- the patch of an existing bake: the layers derived from the heights ----------------------------------------------
# Only texels whose own inputs changed are recomputed, and these functions do not write the levels 0..PINNED (the boot
# pack and the resident pyramid hold them: `resident_layers`, step two, does). The night layer does not read heights.
def _row(layer: str, key, level: int, was: bytes, data: bytes, changed_texels: int) -> dict:
    return {"tile": [key[0], level, key[1], key[2]], "changedTexels": changed_texels, "oldSha256": sha256(was),
            "newSha256": sha256(data), "oldBytes": len(was), "newBytes": len(data)}


def _u8_of(data: bytes) -> np.ndarray:
    from common import frt1
    return frt1.from_file_bytes(data)["data"][:, :, 0]


def _rgb_of(data: bytes) -> np.ndarray:
    import io
    from PIL import Image
    return np.asarray(Image.open(io.BytesIO(data)).convert("RGB"), dtype=np.uint8)


def _write_u8(layer: str, key, level: int, a: np.ndarray, rows: list) -> np.ndarray | None:
    """Make the live u8 tile `a`; the mask of the texels that differ from the original, or None when none does."""
    from common import frt1
    data = frt1.to_file_bytes(frt1.encode_u8(a), level=9)
    was = _replace(layer, key[0], level, key[1], key[2], data)
    if was is None:
        return None
    ch = a != _u8_of(was)
    rows.append(_row(layer, key, level, was, data, int(ch.sum())))
    return ch


def _parents(changed: dict) -> dict:
    """{parent key: 256 x 256 mask of its texels with a changed child texel} from {child key: 256 x 256 mask}."""
    out: dict = {}
    for (f, x, y), m in changed.items():
        pm = out.setdefault((f, x // 2, y // 2), np.zeros((256, 256), bool))
        q = m[0::2, 0::2] | m[1::2, 0::2] | m[0::2, 1::2] | m[1::2, 1::2]
        pm[(y % 2) * 128:(y % 2) * 128 + 128, (x % 2) * 128:(x % 2) * 128 + 128] |= q
    return out


def apply_watermask(l7_changed: list[tuple[int, int, int]]) -> dict:
    """Level 7: a texel whose height-sign fraction changed gets that fraction (the mask's default rule: coastlines
    follow the height sign); every other texel keeps its stored value. The MODIS rules (inland water above sea
    level, dry ground below it that is no part of the ocean) are NOT evaluated again for the changed texels: MODIS is
    not fetched here. Levels 6..PINNED+1: the texels over a changed child are the mean of their four stored children."""
    from common import frt1
    from earth import tiles, watermask
    out: dict = {}
    changed: dict = {}
    rows: list = []
    for f, x, y in l7_changed:
        f_old = watermask.height_fraction(frt1.from_file_bytes(_original("height", f, 7, x, y))["heights"])
        f_new = watermask.height_fraction(tiles.read_height(f, 7, x, y))
        ch = f_new != f_old
        if not ch.any():
            continue
        m = _u8_of(_original("watermask", f, 7, x, y)).copy()
        m[ch] = watermask.to_u8(f_new)[ch]
        ch = _write_u8("watermask", (f, x, y), 7, m, rows)
        if ch is not None:
            changed[(f, x, y)] = ch
    out["7"] = rows
    for level in range(6, PINNED, -1):
        rows, nxt = [], {}
        for (f, x, y), pm in _parents(changed).items():
            ch4 = [tiles.read_u8("watermask", cf, level + 1, cx, cy).astype(np.float64) for cf, _, cx, cy in tiles.children(f, level, x, y)]
            mean = np.floor(tiles.box2(tiles.assemble_children(ch4)) + 0.5).astype(np.uint8)
            m = _u8_of(_original("watermask", f, level, x, y)).copy()
            m[pm] = mean[pm]
            ch = _write_u8("watermask", (f, x, y), level, m, rows)
            if ch is not None:
                nxt[(f, x, y)] = ch
        out[str(level)] = rows
        changed = nxt
    for level, r_ in out.items():
        log(f"coastfix watermask: level {level}: {len(r_)} tiles written, {sum(t['changedTexels'] for t in r_)} texels")
    return out


def apply_landcover(l7_tiles: list[tuple[int, int, int]]) -> dict:
    """Level 7: the classifier on the stored albedo, night, water mask and height of each tile (a pure function of
    the stored tiles); levels 6..PINNED+1: the majority of the stored children."""
    from earth import landcover, tiles
    out: dict = {}
    rows: list = []
    changed = []
    for f, x, y in l7_tiles:
        if _write_u8("landcover", (f, x, y), 7, landcover._l7(f, x, y), rows) is not None:
            changed.append((f, x, y))
    out["7"] = rows
    for level in range(6, PINNED, -1):
        rows, nxt = [], []
        for f, x, y in sorted({(f, x // 2, y // 2) for f, x, y in changed}):
            c = landcover.majority2([tiles.read_u8("landcover", cf, level + 1, cx, cy) for cf, _, cx, cy in tiles.children(f, level, x, y)])
            if _write_u8("landcover", (f, x, y), level, c, rows) is not None:
                nxt.append((f, x, y))
        out[str(level)] = rows
        changed = nxt
    for level, r_ in out.items():
        log(f"coastfix landcover: level {level}: {len(r_)} tiles written, {sum(t['changedTexels'] for t in r_)} texels")
    return out


def apply_albedo(l7_changed: list[tuple[int, int, int]]) -> dict:
    """Level 7: the bake's own de-shaded sample of the SAME imagery (fetched again: the quadrants are deleted by
    cleanup) with the normals of the repaired heights; a neighbour of every changed tile whose heights did not
    change is sampled too and must come out byte-identical (the imagery, the crop and the fit are the first
    bake's). Levels 6..PINNED+1: the texels over a changed child are the mean, in linear light, of their four
    stored children."""
    from earth import albedo, equirect, tiles
    fit = albedo.load_fit()
    out: dict = {}
    rows: list = []
    changed: dict = {}
    control = {"tiles": 0, "differ": []}
    todo = set(l7_changed)
    for face in sorted({k[0] for k in l7_changed}):
        equirect.download("bmng", albedo.MONTH)
        equirect.build_face_crop("bmng", face, albedo.MONTH)
        crop = equirect.open_face_crop("bmng", face, albedo.MONTH)
        mine = sorted(k for k in l7_changed if k[0] == face)
        controls = sorted({(face, x + dx, y + dy) for _, x, y in mine for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1))
                           if 0 <= x + dx < 128 and 0 <= y + dy < 128} - todo)
        for key in controls:
            data = tiles.encode_webp(tiles.linear_to_srgb8(albedo._sample_l7(crop, face, key[1], key[2], fit)), lossless=True)
            control["tiles"] += 1
            if data != tiles.tile_file("albedo", face, 7, key[1], key[2]).read_bytes():
                control["differ"].append(list(key))
        if control["differ"]:
            del crop
            equirect.delete_face_crop("bmng", face, albedo.MONTH)
            raise RuntimeError(f"coastfix albedo: the bake does not reproduce the stored albedo of unchanged tiles "
                               f"{control['differ'][:4]}: the imagery or the fit is not the first bake's; nothing written")
        for key in mine:
            rgb = tiles.linear_to_srgb8(albedo._sample_l7(crop, face, key[1], key[2], fit))
            data = tiles.encode_webp(rgb, lossless=True)
            was = _replace("albedo", face, 7, key[1], key[2], data)
            if was is not None:
                ch = np.any(rgb != _rgb_of(was), axis=-1)
                rows.append(_row("albedo", key, 7, was, data, int(ch.sum())))
                changed[key] = ch
        del crop
        equirect.delete_face_crop("bmng", face, albedo.MONTH)
        log(f"coastfix albedo: face {face}: {len(mine)} tiles sampled, {len(controls)} unchanged neighbours reproduced")
    out["7"] = rows
    out["control"] = control
    for level in range(6, PINNED, -1):
        rows, nxt = [], {}
        for (f, x, y), pm in _parents(changed).items():
            ch4 = [tiles.srgb_to_linear(tiles.read_webp("albedo", cf, level + 1, cx, cy)) for cf, _, cx, cy in tiles.children(f, level, x, y)]
            mean = tiles.linear_to_srgb8(tiles.box2(tiles.assemble_children(ch4)))
            orig = _original("albedo", f, level, x, y)
            before = _rgb_of(orig)
            rgb = before.copy()
            rgb[pm] = mean[pm]
            ch = np.any(rgb != before, axis=-1)
            if ch.any():
                data = tiles.encode_webp(rgb, lossless=True)
                was = _replace("albedo", f, level, x, y, data)
                if was is not None:
                    rows.append(_row("albedo", (f, x, y), level, was, data, int(ch.sum())))
                    nxt[(f, x, y)] = ch
        out[str(level)] = rows
        changed = nxt
    for level in ("7", "6", "5", "4"):
        log(f"coastfix albedo: level {level}: {len(out[level])} tiles written, {sum(t['changedTexels'] for t in out[level])} texels")
    return out


# -- step two: the resident levels 0..PINNED --------------------------
# A resident tile is the stable surface of the simulation, so its correction is LOCAL and proven per tile: a height
# tile is the first bake's file with the changed samples patched in (common/hpatch.py: scale and offset kept, every
# other sample the same 16-bit count), and no sample may change beyond RESIDENT_RADIUS_KM of a RING: of the samples
# of level 7 that the repair changed (the place itself; the point the record names for a group can lie 40 km from the
# far end of a ring along a coast). The radius of a level is the reach of the pyramid from level 7 down: a sample of
# level L reads the level below within 1.42 of its own spacing (the stencil's corner and the bilinear cell's), and
# the spacings from level 6 to L add up to 9.2 / 18.9 / 38.5 / 77.6 km at a face centre for L = 3 / 2 / 1 / 0.
RESIDENT_RADIUS_KM = {3: 15.0, 2: 30.0, 1: 55.0, 0: 110.0}
EARTH_RADIUS_KM = 6371.0088


def _ring_dirs(rec: dict) -> np.ndarray:
    """Unit directions (n, 3) of every level-7 sample that the repair changed (the first bake's tile against the
    live one)."""
    from common import cube, frt1
    from earth import tiles
    out = []
    for f, x, y in _changed(rec, "heights", 7):
        a = frt1.from_file_bytes(_original("height", f, 7, x, y))["heights"]
        b = tiles.read_height(f, 7, x, y)
        out.append(cube.height_tile_dirs(f, 7, x, y)[a != b])
    return np.concatenate(out)


def _km_to_ring(d: np.ndarray, ring: np.ndarray) -> np.ndarray:
    """Great-circle distance, km, from each direction (n, 3) to the nearest changed sample of level 7."""
    best = np.full(d.shape[0], -1.0)
    for k in range(0, ring.shape[0], 4096):
        best = np.maximum(best, (d @ ring[k:k + 4096].T).max(axis=1))
    return EARTH_RADIUS_KM * np.arccos(np.clip(best, -1.0, 1.0))


def resident_apply() -> tuple[dict, dict]:
    """The heights of levels PINNED..0: each candidate tile derived whole from the level above as it stands on disk
    (the bake's own full weighting), compared count by count with the first bake's tile and written as its patch.
    A candidate without a changed count must be the first bake's file under the bake's own encoder, byte for byte.
    Returns (rows per level, the proof per level); raises before a level is written when a sample would change
    beyond the level's radius."""
    from common import cube, frt1, hpatch
    from earth import heights, hpyramid, tiles
    rec = read_json(RECORD)
    changed = _changed(rec, "heights", PINNED + 1)
    ring = _ring_dirs(rec)
    out: dict = {}
    proof: dict = {}
    for level in range(PINNED, -1, -1):
        cand = _parent_candidates(changed, level + 1)
        cache = hpyramid.TileCache(level + 1, tiles.read_height)
        todo, rows, identical = [], [], 0
        for f, x, y in cand:
            was = _original("height", f, level, x, y)
            h = hpyramid.downsample_tile(f, level, x, y, cache)
            cache.trim()
            data, ch = hpatch.patch(was, h)
            anew = tiles.height_file_bytes(h, heights.GLOBAL_SCALE)
            if not ch.any():
                if anew != was:
                    raise RuntimeError(f"coastfix resident: the bake does not give the stored tile {f}/{level}/{x}/{y}")
                identical += 1
                continue
            old = frt1.from_file_bytes(was)["heights"].astype(np.float64)
            now = frt1.from_file_bytes(data)["heights"].astype(np.float64)
            km = _km_to_ring(cube.height_tile_dirs(f, level, x, y)[ch], ring)     # of the samples whose count changed
            near = np.zeros(ch.shape, bool)
            near[ch] = km <= RESIDENT_RADIUS_KM[level]                              # every other sample is beyond, or unchanged
            st = _stats((f, x, y), level, old, data, was)
            st.update({"samples": int(ch.size), "countsChanged": int(ch.sum()), "farthestChangeKm": round(float(km.max()), 1),
                       "changedBeyondRadius": int((km > RESIDENT_RADIUS_KM[level]).sum()),
                       "maxAbsDeltaBeyondRadiusM": float(np.abs(now - old)[~near].max()),
                       "scaleAndOffsetKept": all(hpatch.counts(data)[0][k] == hpatch.counts(was)[0][k] for k in ("scale", "offset")),
                       "anotherOffsetIfEncodedAnew": hpatch.counts(anew)[0]["offset"] != hpatch.counts(was)[0]["offset"]})
            if st["changedBeyondRadius"] or st["maxAbsDeltaBeyondRadiusM"] or not st["scaleAndOffsetKept"]:
                raise RuntimeError(f"coastfix resident: tile {f}/{level}/{x}/{y} would change beyond "
                                   f"{RESIDENT_RADIUS_KM[level]} km of a ring ({st['farthestChangeKm']} km); level not written")
            todo.append(((f, x, y), data))
            rows.append(st)
        for (f, x, y), data in todo:
            _replace("height", f, level, x, y, data)
        changed = [k for k, _ in todo]
        out[str(level)] = rows
        proof[str(level)] = {"candidates": len(cand), "identicalUnderTheBakesEncoder": identical, "changed": len(rows),
                             "samplesChanged": sum(t["countsChanged"] for t in rows), "radiusKm": RESIDENT_RADIUS_KM[level],
                             "farthestChangeKm": max(t["farthestChangeKm"] for t in rows),
                             "changedBeyondRadius": 0, "maxAbsDeltaBeyondRadiusM": 0.0,
                             "anotherOffsetIfEncodedAnew": sum(1 for t in rows if t["anotherOffsetIfEncodedAnew"])}
        worst = max(rows, key=lambda t: t["maxAbsDeltaM"])
        log(f"coastfix resident-apply: level {level}: {len(rows)} of {len(cand)} candidate tiles patched ({identical} "
            f"byte for byte as stored), {proof[str(level)]['samplesChanged']} samples, none beyond {RESIDENT_RADIUS_KM[level]} "
            f"km of a ring (farthest {proof[str(level)]['farthestChangeKm']} km); largest {worst['maxAbsDeltaM']} m at "
            f"{worst['at']} ({worst['was']} -> {worst['now']})")
    return out, proof


def _texel_mask(layer: str, key, level: int) -> np.ndarray | None:
    """The texels of a tile that differ from the first bake's (its kept original against the live file)."""
    from earth import tiles
    b = _backup_path(layer, key[0], level, key[1], key[2])
    if not b.is_file():
        return None
    dec = _rgb_of if layer == "albedo" else _u8_of
    a, c = dec(b.read_bytes()), dec(tiles.tile_file(layer, key[0], level, key[1], key[2]).read_bytes())
    m = np.any(a != c, axis=-1) if layer == "albedo" else a != c
    return m if m.any() else None


def resident_layers() -> dict:
    """Water mask, albedo and land cover of levels PINNED..0: a texel over a changed texel of the level above gets
    the bake's pyramid rule on its four stored children (the mean; the mean in linear light; the majority); every
    other texel keeps its stored value, in the same encoding (the encoder is checked against the stored file)."""
    from common import frt1
    from earth import landcover, tiles
    rec = read_json(RECORD)
    out: dict = {}
    for layer in ("watermask", "albedo", "landcover"):
        changed = {}
        for k in _changed(rec, layer, PINNED + 1):
            m = _texel_mask(layer, k, PINNED + 1)
            if m is not None:
                changed[k] = m
        out[layer] = {}
        for level in range(PINNED, -1, -1):
            rows, nxt = [], {}
            for (f, x, y), pm in sorted(_parents(changed).items()):
                kids = tiles.children(f, level, x, y)
                orig = _original(layer, f, level, x, y)
                if layer == "albedo":
                    red = tiles.linear_to_srgb8(tiles.box2(tiles.assemble_children(
                        [tiles.srgb_to_linear(tiles.read_webp(layer, cf, level + 1, cx, cy)) for cf, _, cx, cy in kids])))
                    before = _rgb_of(orig)
                else:
                    ch4 = [tiles.read_u8(layer, cf, level + 1, cx, cy) for cf, _, cx, cy in kids]
                    red = (landcover.majority2(ch4) if layer == "landcover" else
                           np.floor(tiles.box2(tiles.assemble_children([c.astype(np.float64) for c in ch4])) + 0.5).astype(np.uint8))
                    before = _u8_of(orig)

                def enc(a, layer=layer):
                    return tiles.encode_webp(a, lossless=True) if layer == "albedo" else frt1.to_file_bytes(frt1.encode_u8(a), level=9)

                a = before.copy()
                a[pm] = red[pm]
                ch = np.any(a != before, axis=-1) if layer == "albedo" else a != before
                if not ch.any():
                    continue
                data = enc(a)
                was = _replace(layer, f, level, x, y, data)
                if was is not None:
                    row = _row(layer, (f, x, y), level, was, data, int(ch.sum()))
                    row.update({"texelsOverAChangedChild": int(pm.sum()), "encoderGivesTheStoredFile": enc(before) == orig})
                    rows.append(row)
                    nxt[(f, x, y)] = ch
            out[layer][str(level)] = rows
            changed = nxt
            log(f"coastfix resident-apply: {layer} level {level}: {len(rows)} tiles written, "
                f"{sum(t['changedTexels'] for t in rows)} texels; the encoder gives the stored file of "
                f"{sum(1 for t in rows if t['encoderGivesTheStoredFile'])}")
    return out


# -- the manifest: a new content hash with the tiles ------------------------------------------------------------------
STAMP_LAYERS = (("height", "heights"), ("watermask", "watermask"), ("albedo", "albedo"), ("landcover", "landcover"))


def stamp_manifest() -> dict:
    """Write the per-layer records of the tiles this repair changed and the manifest (module docstring)."""
    from common import layout
    from earth import manifest, region as regmod
    rec = read_json(RECORD)
    before = layout.read_manifest(paths.TILESET)["contentHash"]
    for layer, key in STAMP_LAYERS:
        if key not in rec:
            continue
        lines = sorted("/".join(str(v) for v in t["tile"]) + ":" + t["newSha256"]
                       for level in range(7, -1, -1) for t in rec[key].get(str(level), []))   # levels 3..0: step two
        write_json(paths.STATE / f"{layer}-{paths.TILESET}-coastfix" / "applied.json",
                   {"cfg": CFG, "tiles": len(lines), "tilesSha256": sha256("\n".join(lines).encode("utf-8"))})
    manifest.write_all(regmod.list_regions())
    m = layout.read_manifest(paths.TILESET)
    out = {"contentHashBefore": before, "contentHashAfter": m["contentHash"],
           "build": {layer: m["layers"][layer]["build"] for layer, _ in STAMP_LAYERS}}
    log(f"coastfix manifest: contentHash {before} -> {m['contentHash']}")
    return out


# -- the steps of bake.py ---------------------------------------------------------------------------------------------
def _record(update: dict) -> dict:
    rec = read_json(RECORD) if RECORD.is_file() else {}
    rec.update(update)
    write_json(RECORD, rec, indent=1)
    return rec


def _changed(rec: dict, layer: str, level: int) -> list[tuple[int, int, int]]:
    return [tuple(t["tile"][i] for i in (0, 2, 3)) for t in rec[layer][str(level)]]


def step_apply() -> None:
    plan_ = read_json(PLAN)
    heights_ = apply_heights()
    rec = _record({"cfg": CFG, "source": etopo.BASE, "groups": plan_["groups"], "cells": plan_["cells"],
                   "wholeCells": plan_["wholeCells"], "wholeGroups": plan_["wholeGroups"],
                   "notTaken": plan_["notTaken"],
                   "reproduction": {k: {"tiles": v["tiles"], "differ": len(v["differ"])} for k, v in plan_["reproduction"].items()},
                   "heights": heights_})
    _record({"watermask": apply_watermask(_changed(rec, "heights", 7))})
    _record({"manifest": stamp_manifest()})


def step_albedo() -> None:
    rec = read_json(RECORD)
    l7 = _changed(rec, "heights", 7)
    rec = _record({"albedo": apply_albedo(l7)})
    _record({"landcover": apply_landcover(l7)})
    _record({"manifest": stamp_manifest()})


def step_manifest() -> None:
    """For a repair applied before the steps stamped the manifest themselves."""
    _record({"manifest": stamp_manifest()})


def step_resident() -> None:
    rec = read_json(RECORD)
    _record({"resident": resident_report(_changed(rec, "heights", PINNED + 1))})


def step_resident_apply() -> None:
    """Step two. Writes the tiles and the record; the manifest is NOT stamped (the mission's state hash decides
    first: then `coastfix-manifest`, or `coastfix-resident-restore`)."""
    rows, proof = resident_apply()
    rec = read_json(RECORD)
    rec["heights"].update(rows)
    rec["residentProof"] = proof
    write_json(RECORD, rec, indent=1)
    layers = resident_layers()
    rec = read_json(RECORD)
    for layer, by_level in layers.items():
        rec[layer].update(by_level)
    write_json(RECORD, rec, indent=1)


def step_resident_restore() -> None:
    """The first bake's tiles of levels 0..PINNED back from the kept originals, byte for byte, and out of the record."""
    from earth import tiles
    n = 0
    for b in sorted(p for p in BACKUP.rglob("*") if p.is_file()):
        layer, face, level, x, name = b.relative_to(BACKUP).parts
        if int(level) > PINNED:
            continue
        live = tiles.tile_file(layer, int(face), int(level), int(x), int(name.split(".")[0]))
        if live.read_bytes() != b.read_bytes():
            tiles.write_file(live, b.read_bytes())
            n += 1
    rec = read_json(RECORD)
    for key in ("heights", "watermask", "albedo", "landcover"):
        for level in range(PINNED, -1, -1):
            rec[key].pop(str(level), None)
    rec.pop("residentProof", None)
    write_json(RECORD, rec, indent=1)
    log(f"coastfix resident-restore: {n} tiles of levels 0..{PINNED} put back as the first bake left them")
