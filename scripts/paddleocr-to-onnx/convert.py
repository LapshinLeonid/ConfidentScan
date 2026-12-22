#!/usr/bin/env python3
"""Reproducible preparation of the PaddleOCR models used by the browser prototype.

The browser prototype runs PaddleOCR through ONNX Runtime Web, so it consumes
ONNX models. PP-OCRv5 is served by PaddlePaddle 3.x in the new PIR format, which
the pinned ``paddle2onnx`` cannot parse, so the models are not converted locally:
the ready-made ONNX exports published by the RapidOCR project are downloaded
instead. Every artifact is pinned by URL, SHA-256 and byte size; a mismatch
aborts the run instead of silently producing a different model.

The downloaded assets are written into the output directory that
``scripts/sync-ocr-assets.mjs`` copies into ``public/paddleocr/``.

Requirements:
    Python 3.9+ with the standard library only (no PaddlePaddle or paddle2onnx).

The models are large binaries and are therefore never committed; run this
script (or ``npm run convert:paddleocr``) once to prepare them. See
``docs/paddleocr-onnx.md`` for the findings behind the pinned artifacts.

Usage:
    python3 scripts/paddleocr-to-onnx/convert.py [--output-dir models/paddleocr]
"""

from __future__ import annotations

import argparse
import hashlib
import shutil
import urllib.request
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class ModelSource:
    """A pinned PaddleOCR ONNX artifact and its local file name."""

    name: str
    url: str
    sha256: str
    output_file: str
    size: int


# Pinned source artifacts. The SHA-256 hashes and byte sizes are the ones
# published in RapidOCR's ``default_models.yaml`` (release ``v3.10.0``) and were
# re-verified against the downloaded files; a mismatch aborts the run instead of
# silently producing a different model. The detector is the mobile PP-OCRv5
# model and the recognizer is the East-Slavic PP-OCRv5 mobile model, which
# recognizes Russian, Belarusian, Ukrainian and English.
DETECTOR = ModelSource(
    name="ch_PP-OCRv5_det_mobile",
    url=(
        "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/"
        "onnx/PP-OCRv5/det/ch_PP-OCRv5_det_mobile.onnx"
    ),
    sha256="4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae",
    output_file="ch_PP-OCRv5_det_mobile.onnx",
    size=4_819_576,
)

RECOGNIZER = ModelSource(
    name="eslav_PP-OCRv5_rec_mobile",
    url=(
        "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/"
        "onnx/PP-OCRv5/rec/eslav_PP-OCRv5_rec_mobile.onnx"
    ),
    sha256="08705d6721849b1347d26187f15a5e362c431963a2a62bfff4feac578c489aab",
    output_file="eslav_PP-OCRv5_rec_mobile.onnx",
    size=7_911_802,
)

MODELS = (DETECTOR, RECOGNIZER)

# The East-Slavic recognition dictionary published alongside the recognizer. It
# has one character per line; the model appends the ``use_space_char`` space and
# prepends the CTC blank, so the recognizer emits 517 + 1 + 1 = 519 classes.
DICTIONARY = ModelSource(
    name="ppocrv5_eslav_dict",
    url=(
        "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/"
        "paddle/PP-OCRv5/rec/eslav_PP-OCRv5_rec_mobile/ppocrv5_eslav_dict.txt"
    ),
    sha256="3e95f1581557162870cacdba5af91a4c6be2890710d395b0c3c7578e7ee5e6eb",
    output_file="ppocrv5_eslav_dict.txt",
    size=1663,
)

ASSETS = (*MODELS, DICTIONARY)


def sha256_of(path: Path) -> str:
    """Return the lowercase hex SHA-256 digest of ``path``."""

    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify(path: Path, source: ModelSource) -> bool:
    """Return whether ``path`` already matches the pinned digest and size.

    Args:
        path: Local file to check.
        source: Pinned artifact description.

    Returns:
        ``True`` when the file exists with the expected size and SHA-256.
    """

    if not path.exists() or path.stat().st_size != source.size:
        return False
    return sha256_of(path) == source.sha256


def download(source: ModelSource, destination: Path) -> Path:
    """Download ``source`` to ``destination`` and verify its digest and size.

    Args:
        source: Pinned artifact description.
        destination: Local path to write the artifact to.

    Returns:
        The path to the verified artifact.

    Raises:
        SystemExit: When the downloaded content does not match the pinned
            SHA-256 digest or byte size.
    """

    if verify(destination, source):
        print(f"Using cached {destination}")
        return destination

    destination.parent.mkdir(parents=True, exist_ok=True)
    print(f"Downloading {source.url} -> {destination}")
    with urllib.request.urlopen(source.url) as response, destination.open("wb") as handle:
        shutil.copyfileobj(response, handle)

    actual_sha256 = sha256_of(destination)
    actual_size = destination.stat().st_size
    if actual_sha256 != source.sha256 or actual_size != source.size:
        raise SystemExit(
            f"Checksum mismatch for {source.url}: "
            f"expected {source.size} bytes / {source.sha256}, "
            f"got {actual_size} bytes / {actual_sha256}"
        )
    print(f"Verified {destination}: {actual_size} bytes, sha256 {actual_sha256}")
    return destination


def main() -> None:
    """Download and verify the models and the dictionary."""

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=Path("models/paddleocr"),
        help="Directory the verified assets are written to.",
    )
    parser.add_argument(
        "--cache-dir",
        type=Path,
        default=Path(".cache/paddleocr"),
        help="Directory the downloaded artifacts are cached in.",
    )
    args = parser.parse_args()

    args.output_dir.mkdir(parents=True, exist_ok=True)
    args.cache_dir.mkdir(parents=True, exist_ok=True)

    for source in ASSETS:
        cached = download(source, args.cache_dir / source.output_file)
        shutil.copyfile(cached, args.output_dir / source.output_file)

    print(f"Done. Assets written to {args.output_dir}")
    print("Run 'npm run sync:ocr' to copy them into public/paddleocr/.")


if __name__ == "__main__":
    main()
