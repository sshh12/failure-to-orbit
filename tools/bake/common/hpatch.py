"""A stored height tile patched IN ITS OWN ENCODING.

`frt1.encode_height` chooses a tile's offset from its extremes, so encoding a tile again after some of its samples
changed can shift EVERY stored count (the same heights, other bytes), and whatever reads the counts with the
header's offset then rounds differently in the last bit. A correction of the resident pyramid must be local: the
tile's scale and offset are kept, a sample that does not change keeps its 16-bit count, and only the header's
range (hMin, hMax) follows the new samples. The file is the same zlib stream of the same container.
"""
from __future__ import annotations

import zlib

import numpy as np

from common import frt1


def counts(file_bytes: bytes) -> tuple[dict, np.ndarray]:
    """(header fields, absolute int64 counts [row, column]) of a height tile file: height = offset + scale * count."""
    raw = zlib.decompress(file_bytes)
    magic, kind, channels, width, height, border, scale, offset, h_min, h_max, reserved = frt1._HEADER.unpack_from(raw, 0)
    if magic != frt1.MAGIC or kind != frt1.KIND_HEIGHT:
        raise ValueError("hpatch: not a height tile")
    d = np.frombuffer(raw, dtype="<i2", count=width * height, offset=frt1.HEADER_BYTES).astype(np.int64).reshape(height, width)
    rows = d.copy()
    rows[:, 0] = np.cumsum(d[:, 0])
    q = ((np.cumsum(rows, axis=1) + 32768) % 65536) - 32768
    head = {"channels": channels, "width": width, "height": height, "border": border, "scale": float(scale),
            "offset": float(offset), "hMin": float(h_min), "hMax": float(h_max), "reserved": reserved}
    return head, q


def _file(head: dict, q: np.ndarray) -> bytes:
    if q.min() < -32768 or q.max() > 32767:
        raise ValueError("hpatch: a patched sample does not fit the tile's own offset and scale")
    d = np.empty_like(q)
    d[:, 1:] = q[:, 1:] - q[:, :-1]
    d[1:, 0] = q[1:, 0] - q[:-1, 0]
    d[0, 0] = q[0, 0]
    scale, offset = head["scale"], head["offset"]
    header = frt1._HEADER.pack(frt1.MAGIC, frt1.KIND_HEIGHT, head["channels"], head["width"], head["height"], head["border"],
                               scale, offset, offset + scale * float(q.min()), offset + scale * float(q.max()), head["reserved"])
    return zlib.compress(header + d.astype(np.uint16).astype("<u2").tobytes(), 9)


def patch(file_bytes: bytes, heights: np.ndarray, mask: np.ndarray | None = None) -> tuple[bytes, np.ndarray]:
    """The tile `file_bytes` with the samples under `mask` (every sample when None) set to `heights` (metres),
    quantised as the encoder does and stored against the tile's OWN offset and scale. Returns (the new file, the
    boolean array of the samples whose count changed). Raises when the tile's own bytes are not what this encoder
    gives for its own counts (then "the same encoding" could not be claimed), or when its offset is not a whole
    number of counts."""
    head, q = counts(file_bytes)
    if _file(head, q) != file_bytes:
        raise ValueError("hpatch: the stored tile is not this encoder's stream of its own counts")
    off = head["offset"] / head["scale"]
    if off != np.floor(off):
        raise ValueError("hpatch: the tile's offset is not a whole number of counts")
    h = np.asarray(heights, dtype=np.float64)
    if h.shape != q.shape or not np.all(np.isfinite(h)):
        raise ValueError("hpatch: heights of another shape, or not finite")
    new = (np.floor(h / head["scale"] + 0.5) - off).astype(np.int64)
    out = q.copy()
    if mask is None:
        out[:] = new
    else:
        out[mask] = new[mask]
    changed = out != q
    return (_file(head, out) if changed.any() else file_bytes), changed
