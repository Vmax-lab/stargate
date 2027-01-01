# Self-hosted fonts

Upstream: google/fonts commit `9710da1eacb3be272583c3224dcb70f9da6eadbb`.
All families are SIL Open Font License 1.1. The original license files are kept alongside the fonts.
Geist Mono is a variable TrueType source losslessly packaged as WOFF2 with fontTools; axes and glyphs are preserved.

- GeistMono-Variable.woff2: wght 100–900; source [GeistMono[wght].ttf](https://raw.githubusercontent.com/google/fonts/9710da1eacb3be272583c3224dcb70f9da6eadbb/ofl/geistmono/GeistMono%5Bwght%5D.ttf); SHA256 `0f30473b15c71a6f7b98bbdaf7e6c601aaea04b66d6f82df874ac2ec14b9c66b`.

## Gantry (Latin letters, numerals)

D-DIN and D-DIN Bold by Datto Inc. ([datto-d-din](https://github.com/amcchord/datto-d-din)), Copyright 2017 Datto Inc., SIL OFL 1.1 with the reserved font name "D-DIN", licence in `gantry-OFL.txt`. `scripts/build-gantry.py` adds fixed-width figures (`tnum`), cuts both to Basic Latin and a few punctuation marks, and renames them, as the reserved name requires:

- gantry-regular.woff2 (400) from `D-DIN.ttf`;
- gantry-bold.woff2 (700) from `D-DIN-Bold.ttf`.

`archivo-OFL.txt` stays: the STARGATE wordmark in `starbase-shell.css` is drawn from Archivo's outlines. The font file itself is no longer shipped.

## Noto Sans SC (Chinese)

Upstream: google/fonts commit `2894aab31764f10f29c421bdfd2340d3b382d384`, [ofl/notosanssc/NotoSansSC[wght].ttf](https://raw.githubusercontent.com/google/fonts/2894aab31764f10f29c421bdfd2340d3b382d384/ofl/notosanssc/NotoSansSC%5Bwght%5D.ttf) (17,772,300 bytes); SIL OFL 1.1, licence in `notosanssc-OFL.txt`. The reserved font name in the copyright line is "Source"; these subsets keep the name Noto Sans SC.

The original TTF is not in the repository. `scripts/build-noto-sc-shards.py` cuts it into `noto-sans-sc/noto-sans-sc-NN.woff2` (wght 100–900 kept variable) and writes `dist/fonts-sc.css`:

- shard 00: every Han character the interface uses, plus CJK punctuation and full-width forms;
- shards 01–13: the rest of GB 2312, level 1 (common) before level 2, 500 characters a shard;
- characters outside GB 2312 use the system Chinese font.

Re-run the script after adding interface text, and keep `NOTO_SC_SHARDS` in `frontend-assets.mjs` equal to the shard count.
