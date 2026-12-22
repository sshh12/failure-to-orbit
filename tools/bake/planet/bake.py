"""Planet bake driver: one body (or all) from its config, resumable step by step.

  python -I tools/bake/planet/bake.py <id> [<id> ...] | --all | --kind solid|giant
        [--steps fetch,prepare,procedural,height,albedo,manifest] [--record-checksums] [--force]
  python -I tools/bake/planet/bake.py --credits          write data/staged/credits.json from every config
  python -I tools/bake/planet/bake.py <id> --clean       delete the body's downloads and intermediates

Run it through the machine's gate:
  node tools/dev/heavy.mjs --class=bake --label=planet -- data\\cache\\earth\\venv\\Scripts\\python.exe -I tools/bake/planet/bake.py mars

Each step records a fingerprint (config + code version) in data/cache/planets/<id>/work/state.json; a
finished step with the same fingerprint is skipped, so an interrupted bake resumes where it stopped.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402

from common import layout  # noqa: E402
from planet import albedo, config, fetch, giants, heights, procedural, rt, source  # noqa: E402

# Bump when the output of a step changes for the same config.
CODE_VERSION = {"prepare": 1, "procedural": 1, "height": 1, "albedo": 5, "manifest": 5}
SOLID_STEPS = ("fetch", "prepare", "procedural", "height", "albedo", "manifest")


# Which steps a step's output depends on: a downstream fingerprint folds the upstream ones in, so a re-bake of
# the height or the albedo always re-runs the manifest (build hashes, elevation, gain, albedo-lowres).
UPSTREAM = {"procedural": (), "height": ("procedural",), "albedo": ("procedural",), "manifest": ("height", "albedo")}


def _inputs(body: config.Body, step: str, prep: bool = True) -> dict:
    """The part of the config a step reads (landmark tests read only the tiles and are in no step) and, with
    prep, the prepared sources' fingerprints (source config, radii and the prepare code's version), so a change
    of the prepare code re-runs the steps that read its output."""
    r = body.raw

    def srcs(keys):
        out = {k: r["sources"][k] for k in keys if k}
        if prep:
            out = {k: {"cfg": v, "prepared": source.source_fingerprint(body, k)} for k, v in out.items()}
        return out
    if step == "procedural":
        return {"radii": r["radii"], "amp": procedural.resolved_amplification(body), "craters": r["height"]["craters"],
                "levels": [r["height"]["maxLevel"], r["albedo"]["maxLevel"]]}
    if step == "height":
        dem = r["height"]["dem"]
        return {"radii": r["radii"], "height": r["height"], "src": srcs([dem["source"]] if dem else [])}
    if step == "albedo":
        al = r["albedo"]
        return {"radii": r["radii"], "albedo": al, "src": srcs([al["source"], al["colourSource"]])}
    return {"name": r["name"], "credits": r["credits"], "radii": r["radii"], "height": r["height"],
            "amp": procedural.resolved_amplification(body), "src": r["sources"]}


def fingerprint(body: config.Body, step: str, prep: bool = True) -> str:
    """What a step's output depends on: its inputs, its code version and its upstream steps' fingerprints."""
    h = hashlib.sha256()
    h.update(json.dumps(_inputs(body, step, prep), sort_keys=True).encode("utf-8"))
    h.update(f"{step}:{CODE_VERSION.get(step, 1)}".encode("ascii"))
    for up in UPSTREAM[step]:
        h.update(fingerprint(body, up, prep).encode("ascii"))
    return h.hexdigest()[:16]


# The prepare version that wrote every state whose fingerprint has the chained form without the prepared
# sources' fingerprints (the first chained states, before those were folded in).
CHAINED_WITHOUT_PREP_VERSION = 4


def _legacy_fingerprint(body: config.Body, step: str, code_version: int) -> str:
    """The fingerprint of states written before the chaining (whole config without landmarks)."""
    h = hashlib.sha256()
    h.update(json.dumps({k: v for k, v in body.raw.items() if k != "landmarks"}, sort_keys=True).encode("utf-8"))
    h.update(f"{step}:{code_version}".encode("ascii"))
    if step in ("procedural", "manifest"):
        h.update(json.dumps(procedural.resolved_amplification(body), sort_keys=True).encode("utf-8"))
    return h.hexdigest()[:16]


LEGACY_VERSION = {"procedural": 1, "height": 1, "albedo": 2, "manifest": 2}


def step_done(body: config.Body, step: str) -> bool:
    """Done with the current fingerprint. A state written before the chaining is accepted (and rewritten) only
    when it matches the old form on the same config and that step's code is unchanged since."""
    fp = fingerprint(body, step)
    if rt.is_done(body.id, step, fp):
        return True
    if source.PREPARE_VERSION == CHAINED_WITHOUT_PREP_VERSION and rt.is_done(body.id, step, fingerprint(body, step, prep=False)):
        st = rt.load_state(body.id)
        st[step]["fingerprint"] = fp
        rt.write_json(rt.state_path(body.id), st)
        return True
    if CODE_VERSION[step] == LEGACY_VERSION[step] and rt.is_done(body.id, step, _legacy_fingerprint(body, step, LEGACY_VERSION[step])):
        st = rt.load_state(body.id)
        st[step]["fingerprint"] = fp
        rt.write_json(rt.state_path(body.id), st)
        return True
    return False


def accept_height(body: config.Body) -> None:
    """Mark the height step done for the current config WITHOUT re-baking it, allowed only when the change since
    the bake cannot alter a height tile: the DEM declares a nodata value the old config did not state, and the
    whole DEM (streamed, hashed against the config) contains no such pixel."""
    dem = body.height["dem"]
    if not dem:
        raise ValueError(f"{body.id}: no DEM")
    src = body.source(dem["source"])
    nd = src["nodata"]
    count = {"n": 0}

    def on_rows(arr):
        count["n"] += int(np.count_nonzero(arr == nd))
    source.stream_rows(src["url"], src["bytes"], on_rows, src["md5"], src["sha256"])
    if count["n"]:
        raise ValueError(f"{body.id}: the DEM has {count['n']} nodata pixels: the height must be re-baked")
    st = rt.load_state(body.id)
    st["height"]["fingerprint"] = fingerprint(body, "height")
    st["height"]["accepted"] = f"DEM streamed and hashed: no {nd} pixel, so the declared nodata changes no height tile"
    rt.write_json(rt.state_path(body.id), st)
    rt.log(f"{body.id}: height accepted (no nodata pixel in the DEM)")


def source_keys(body: config.Body, steps: list[str] | None = None) -> list[str]:
    """Sources the given steps read (all when steps is None): the height step its DEM, the albedo step its
    luminance and colour maps. Lets a body with big sources be baked in passes that each hold only theirs."""
    if steps is None:
        return sorted(body.raw["sources"])
    keys = set()
    if "height" in steps and body.height["dem"]:
        keys.add(body.height["dem"]["source"])
    if "albedo" in steps:
        keys |= {k for k in (body.albedo["source"], body.albedo["colourSource"]) if k}
    return sorted(keys)


def step_fetch(body: config.Body, record: bool, steps: list[str] | None = None) -> None:
    for key in source_keys(body, steps):
        if source.is_prepared(body, key):
            continue
        fetch.ensure(body, key, record=record)


def step_prepare(body: config.Body, steps: list[str] | None = None) -> None:
    for key in source_keys(body, steps):
        step_prepare_one(body, key)


def step_prepare_one(body: config.Body, key: str) -> None:
    if not source.is_prepared(body, key):
        t0 = time.time()
        meta = source.prepare(body, key, fetch.local_path(body, key))
        if body.source(key).get("decimate", 1) > 1:
            rt.remove_tree(rt.dl_dir(body.id, key))
            rt.log(f"{body.id}: deleted the full-resolution {key} download (decimated copy written)")
        rt.log(f"{body.id}: prepared {key} in {time.time() - t0:.0f} s (valid {meta.get('validFraction', 1.0):.4f})")


def credit_lines(body: config.Body, keys) -> list[str]:
    credits = config.load_credits()
    out = []
    for k in keys:
        c = credits[body.source(k)["credit"]]
        line = f"{c['title']} ({c['author']}; {c['licence']})"
        if line not in out:
            out.append(line)
    return out


def step_manifest(body: config.Body, hstats: dict, astats: dict) -> Path:
    h_src = [body.height["dem"]["source"]] if body.height["dem"] else []
    a_src = [k for k in (body.albedo["source"], body.albedo["colourSource"]) if k]
    h_lines = credit_lines(body, h_src) or [f"{body.raw['radii']['source']} (reference surface)"]
    if body.height["craters"]:
        h_lines.append("procedural crater population of the body's amplification model (no global DEM exists)")
    a_lines = credit_lines(body, a_src) or ["procedural: mean albedo and the crater population of the body's amplification model (no global map exists)"]
    hl = heights.layer(body, hstats, h_lines)
    hl["build"] = albedo.build_hash(body.id, "height", "hgt", int(body.height["maxLevel"]))
    al = albedo.layer(body, astats, a_lines)
    al["build"] = albedo.build_hash(body.id, "albedo", "webp", int(body.albedo["maxLevel"]))
    img = albedo.lowres(body)
    buf = io.BytesIO()
    Image.fromarray(img, "RGB").save(buf, "PNG", optimize=True)
    layout.write_atomic(rt.tileset_dir(body.id) / "globals" / "albedo-lowres.png", buf.getvalue())
    credits = config.load_credits()
    m = {
        "formatVersion": 1, "tileset": body.id, "radius": body.radius, "mapping": "gnomonic-cube",
        "layers": {"height": hl, "albedo": al},
        "globals": {"albedoLowRes": {"path": "globals/albedo-lowres.png", "width": img.shape[1], "height": img.shape[0],
                                     "channels": ["r", "g", "b"], "format": "png"}},
        "residentHeightLevel": int(body.height["residentLevel"]),
        "attribution": [credits[c]["attribution"] for c in body.raw["credits"]],
        "body": {"name": body.raw["name"], "radii": {k: body.raw["radii"][k] for k in ("mean", "a", "b", "c")},
                 "reference": body.height["reference"], "amplification": procedural.resolved_amplification(body),
                 "bakeConfig": f"tools/bake/planet/bodies/{body.id}.json"},
    }
    return layout.write_manifest(m)


def bake_solid(body: config.Body, steps: list[str], record: bool, force: bool) -> None:
    rt.work_dir(body.id).mkdir(parents=True, exist_ok=True)
    t_all = time.time()
    compute = [s for s in steps if s not in ("fetch", "prepare")]
    pending = [s for s in compute if force or not step_done(body, s)]
    # sources: those the pending compute steps read (all of them for an explicit fetch/prepare-only run)
    need = pending if compute else None
    if pending or "prepare" in steps:
        # one source at a time (download, prepare, drop a decimated source's download) keeps the disk peak low
        for key in source_keys(body, need):
            if source.is_prepared(body, key):
                continue
            if body.source(key).get("decimate", 1) > 1:
                # a decimated source is streamed: the full-resolution file never touches the disk
                t0 = time.time()
                meta = source.prepare_streamed(body, key, record=record)
                body = config.load(body.id)
                rt.log(f"{body.id}: prepared {key} (streamed) in {time.time() - t0:.0f} s (valid {meta['validFraction']:.4f})")
                continue
            fetch.ensure(body, key, record=record)
            body = config.load(body.id)
            step_prepare_one(body, key)
            meta = rt.read_json(rt.work_dir(body.id) / f"src-{key}" / "meta.json")
            if meta["mip0"]["kind"] != "tiff":
                # sampled from the prepared copy only: the download is not needed again
                rt.remove_tree(rt.dl_dir(body.id, key))
    elif "fetch" in steps:
        step_fetch(body, record, need)
    if (body.height["craters"] is not None and {"height", "albedo"} & set(pending) and "procedural" not in pending
            and not any((rt.work_dir(body.id) / "proc" / "h").glob("*.f32"))):
        # the relief fields were cleaned after the last bake: recompute them (deterministic: same seed, same files)
        rt.log(f"{body.id}: procedural relief fields missing (cleaned); recomputing them")
        procedural.run(body)
    for step in compute:
        fp = fingerprint(body, step)
        if step not in pending:
            rt.log(f"{body.id}: {step} already done")
            continue
        t0 = time.time()
        info: dict = {}
        if step == "procedural":
            if body.height["craters"] is None:
                continue
            info = procedural.run(body)
        elif step == "height":
            s = heights.bake(body)
            info = {k: (float(v) if isinstance(v, (float, np.floating)) else v) for k, v in s.items()}
        elif step == "albedo":
            info = albedo.bake(body)
        elif step == "manifest":
            st = rt.load_state(body.id)
            path = step_manifest(body, st["height"], st["albedo"])
            info = {"manifest": str(path)}
        info["seconds"] = round(time.time() - t0, 1)
        rt.mark_done(body.id, step, fp, info)
        rt.log(f"{body.id}: {step} done in {info['seconds']} s")
    rt.log(f"{body.id}: bake finished in {time.time() - t_all:.0f} s; tile set {rt.dir_size(rt.tileset_dir(body.id)) / 1e6:.1f} MB")


def write_credits() -> Path:
    credits = config.load_credits()
    by_id: dict = {}
    for bid in config.all_ids():
        body = config.load(bid)
        for c in body.raw["credits"]:
            by_id.setdefault(c, []).append(body.raw["name"])
    entries = []
    for cid in sorted(by_id):
        e = credits[cid]
        entries.append({"id": cid, **e, "bodies": sorted(set(by_id[cid]))})
    unused = sorted(set(credits) - set(by_id))
    if unused:
        raise ValueError(f"credits.json has entries no body uses: {unused}")
    doc = {"formatVersion": 1, "generatedBy": "tools/bake/planet/bake.py --credits",
           "note": "Every source of the simple bodies' tile sets and the giants' global maps (planet-bake). Merged into data/defs/visuals/credits.json at activation; rendered by the Credits screen. Licence classes: public domain, CC BY 4.0, and a provider statement of no access or use constraints (credited; the Phobos DEM).",
           "entries": entries}
    rt.write_json(rt.STAGED_CREDITS, doc)
    return rt.STAGED_CREDITS


def release(body: config.Body) -> None:
    """Drop this process' memory maps of the body's prepared sources (Windows refuses to delete mapped files)."""
    import gc
    for cache in (albedo._RASTER, heights._RASTER):
        for k in [k for k in cache if k[0] == body.id]:
            del cache[k]
    albedo._CAL.pop(body.id, None)
    albedo._LOWF.pop(body.id, None)
    gc.collect()


def clean(body: config.Body) -> None:
    release(body)
    n = fetch.delete_downloads(body)
    w = rt.work_dir(body.id)
    m = rt.dir_size(w) if w.exists() else 0
    # keep the state file (resume marks) and nothing else
    st = rt.load_state(body.id)
    rt.remove_tree(w)
    if st:
        w.mkdir(parents=True, exist_ok=True)
        rt.write_json(rt.state_path(body.id), st)
    rt.log(f"{body.id}: deleted {n / 1e6:.1f} MB of downloads and {m / 1e6:.1f} MB of intermediates")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("ids", nargs="*")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--kind", choices=("solid", "giant"))
    ap.add_argument("--steps", default=None)
    ap.add_argument("--record-checksums", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--credits", action="store_true")
    ap.add_argument("--clean", action="store_true")
    ap.add_argument("--accept-height", action="store_true",
                    help="mark the height step done after proving the config change cannot alter it (see accept_height)")
    ap.add_argument("--keep-going", action="store_true", help="bake the remaining bodies when one fails (exit 1 at the end)")
    ap.add_argument("--split-passes", action="store_true",
                    help="bake the height (with its DEM) and the albedo (with its maps) in two passes, cleaning after each: "
                         "the disk then holds one pass's sources at a time")
    ap.add_argument("--clean-after", action="store_true",
                    help="delete a body's downloads and intermediates as soon as its bake has finished (disk floor)")
    a = ap.parse_args()
    rt.check_python()
    rt.below_normal_priority()
    if a.credits:
        rt.log(f"wrote {write_credits()}")
        return
    ids = config.all_ids(a.kind) if (a.all or a.kind) else a.ids
    if not ids:
        ap.error("no body given")
    failed = []
    for bid in ids:
        body = config.load(bid)
        if a.clean:
            clean(body)
            continue
        if a.accept_height:
            accept_height(body)
            continue
        try:
            if body.kind == "giant":
                giants.bake(body, record=a.record_checksums)
                continue
            steps = a.steps.split(",") if a.steps else list(SOLID_STEPS)
            bad = [s for s in steps if s not in SOLID_STEPS]
            if bad:
                ap.error(f"unknown steps {bad}")
            if a.split_passes:
                for part in (["procedural", "height"], ["albedo", "manifest"]):
                    bake_solid(body, [p for p in steps if p in part], a.record_checksums, a.force)
                    clean(body)
            else:
                bake_solid(body, steps, a.record_checksums, a.force)
                if a.clean_after:
                    clean(body)
        except Exception:
            if not a.keep_going:
                raise
            import traceback
            traceback.print_exc()
            failed.append(bid)
            rt.log(f"{bid}: FAILED (continuing with the next body)")
    if failed:
        rt.log(f"failed: {failed}")
        sys.exit(1)


if __name__ == "__main__":
    main()
