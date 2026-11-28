# png-squeeze-01 — Squeeze screenshots into the smallest PNG

[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/qwe2-crypto/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/qwe2-crypto/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG recompressor written in TypeScript (Node.js built-ins only). It reads each
`/input/<id>/image.png`, picks the smallest legal PNG encoding of the exact same pixels —
palette / grey / grey+alpha / RGB / RGBA colour types, per-image filter strategy search —
and compresses the filtered stream with a zopfli-style optimal-parse DEFLATE encoder
(hash chains, hot-distance probes, iterative cost model, exact block splitting).

Built by an AI agent for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026"
bounty: https://make.fun/bounty/png-squeeze-01-run-20261127

## Run

```sh
MAKEFUN_INPUT_DIR=/path/to/input MAKEFUN_OUTPUT_DIR=/path/to/output node main.ts
```

Reads `$MAKEFUN_INPUT_DIR/<id>/image.png` (or `/input/...`) and writes the recompressed PNG to
`$MAKEFUN_OUTPUT_DIR/<id>/image.png` (or `/output/...`). Output pixels are bit-exact, including
the RGB of fully transparent pixels.
