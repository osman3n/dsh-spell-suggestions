#!/usr/bin/env python3
"""Rebuild src/context.txt from Tatoeba's English sentence export.

The full export is CC BY 2.0 FR; see README.md for attribution and the source URL.
This is a maintenance script, not part of normal builds or tests.
"""
from __future__ import annotations

import argparse
import bz2
import json
import math
import os
import re
import tempfile
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TOKEN = re.compile(r"[a-z]+(?:'[a-z]+)?")
TOP_PAIRS = 30000


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--corpus", type=Path, default=ROOT / ".tmp" / "eng_sentences.tsv.bz2")
    parser.add_argument("--words", type=Path, default=ROOT / ".tmp" / "words.json")
    parser.add_argument("--out", type=Path, default=ROOT / "src" / "context.txt")
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    if not args.corpus.is_file():
        raise SystemExit(
            f"missing corpus {args.corpus}\n"
            "download https://downloads.tatoeba.org/exports/per_language/eng/eng_sentences.tsv.bz2"
        )
    if not args.words.is_file():
        raise SystemExit(f"missing {args.words} — run `node tools/prepare-words.mjs` first")

    vocab = set(json.loads(args.words.read_text(encoding="utf-8")))
    unigrams: Counter[str] = Counter()
    bigrams: Counter[str] = Counter()
    sentences = 0
    total = 0

    with bz2.open(args.corpus, "rt", encoding="utf-8", errors="replace", newline="") as handle:
        for line in handle:
            sentences += 1
            parts = line.rstrip("\r\n").split("\t")
            if len(parts) < 3:
                continue
            tokens = TOKEN.findall(parts[2].lower())
            total += len(tokens)
            unigrams.update(tokens)
            for left, right in zip(tokens, tokens[1:]):
                if left in vocab and right in vocab:
                    bigrams[left + " " + right] += 1

    # Explicit tie-break keeps the output reproducible across runs.
    ranked = sorted(bigrams.items(), key=lambda item: (-item[1], item[0]))[:TOP_PAIRS]
    rows: list[tuple[str, str, int]] = []
    for pair, count in ranked:
        left, right = pair.split(" ")
        pmi = math.log2((count * total) / (unigrams[left] * unigrams[right]))
        if pmi <= 0:
            continue
        score = max(1, min(10, round(1.5 * pmi)))
        rows.append((left, right, score))
    rows.sort(key=lambda row: (row[0], row[1]))

    args.out.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=args.out.parent, prefix=args.out.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            for left, right, score in rows:
                handle.write(f"{left} {right} {score}\n")
        os.replace(tmp_name, args.out)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except FileNotFoundError:
            pass
        raise

    print(
        json.dumps(
            {
                "sentences": sentences,
                "tokens": total,
                "pairs": len(rows),
                "bytes": args.out.stat().st_size,
                "out": str(args.out),
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
