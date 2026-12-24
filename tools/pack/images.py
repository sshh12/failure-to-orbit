"""Pictures of the packs, from maps and tiles on disk to AVIF or WebP. Called by images.ts with a list of them as JSON on stdin.

A picture has square layers side by side, `columns` in a row. A layer is
  {"colour": file}                    a map with its alpha
  {"normal": file?, "orm": file?}     x and y of the normal in red and green, roughness in blue
  {"samples": file, "tiles": [file]}  size x size points, each: i32 tile, f32 x, f32 y in its texels; or i32 -1 and r, g, b in 0..255
                                      as three i8 (+128) of the next four bytes, for ground that no photograph shows
"""
import json
import sys

import numpy as np
from PIL import Image

POINT = np.dtype([("tile", "<i4"), ("x", "<f4"), ("y", "<f4")])


def square(path, size):
    im = Image.open(path).convert("RGBA")
    if im.size != (size, size):
        im = im.resize((size, size), Image.LANCZOS)
    return np.asarray(im)


def sampled(layer, size):
    points = np.fromfile(layer["samples"], POINT)
    out = np.full((size * size, 4), 255, np.uint8)
    painted = points["tile"] < 0
    rgb = points["x"][painted].copy().view(np.uint8).reshape(-1, 4)[:, :3]
    out[painted, :3] = rgb
    photo = ~painted
    if photo.any():
        tiles = np.stack([np.asarray(Image.open(p).convert("RGB")) for p in layer["tiles"]]).astype(np.float32)
        last = tiles.shape[1] - 1
        t = points["tile"][photo]
        x = np.clip(points["x"][photo], 0, last - 1e-3)
        y = np.clip(points["y"][photo], 0, last - 1e-3)
        i, j = x.astype(int), y.astype(int)
        a, b = (x - i)[:, None], (y - j)[:, None]
        c = (tiles[t, j, i] * (1 - a) + tiles[t, j, i + 1] * a) * (1 - b) + (tiles[t, j + 1, i] * (1 - a) + tiles[t, j + 1, i + 1] * a) * b
        out[photo, :3] = np.clip(c + 0.5, 0, 255).astype(np.uint8)
    return out.reshape(size, size, 4)


def layer_of(layer, size):
    if "colour" in layer:
        return square(layer["colour"], size)
    if "samples" in layer:
        return sampled(layer, size)
    out = np.empty((size, size, 4), np.uint8)
    out[:] = (128, 128, 255, 255)
    if layer.get("normal"):
        out[..., :2] = square(layer["normal"], size)[..., :2]
    if layer.get("orm"):
        out[..., 2] = square(layer["orm"], size)[..., 1]
    return out


for picture in json.load(sys.stdin):
    size, columns = picture["size"], picture["columns"]
    layers = [layer_of(x, size) for x in picture["layers"]]
    rows = -(-len(layers) // columns)
    sheet = np.zeros((rows * size, columns * size, 4), np.uint8)
    sheet[..., 3] = 255
    for k, layer in enumerate(layers):
        y, x = divmod(k, columns)
        sheet[y * size : (y + 1) * size, x * size : (x + 1) * size] = layer
    opaque = bool((sheet[..., 3] == 255).all())
    image = Image.fromarray(sheet[..., :3] if opaque else sheet)
    if picture["codec"] == "avif":
        # Whole colour resolution for data; for colours the eye does not miss it.
        image.save(picture["out"], "AVIF", quality=picture["quality"], speed=4, subsampling="4:2:0" if picture["space"] == "srgb" else "4:4:4", max_threads=4)
    else:
        image.save(picture["out"], "WEBP", quality=picture["quality"], method=6, use_sharp_yuv=picture["space"] == "srgb")
