# Self-hosted fonts

Upstream: google/fonts commit `9710da1eacb3be272583c3224dcb70f9da6eadbb`.
All families are SIL Open Font License 1.1. The original license files are kept alongside the fonts.
Geist and Geist Mono are variable TrueType sources losslessly packaged as WOFF2 with fontTools; axes and glyphs are preserved.

- Geist-Variable.woff2: wght 100–900; source [Geist[wght].ttf](https://raw.githubusercontent.com/google/fonts/9710da1eacb3be272583c3224dcb70f9da6eadbb/ofl/geist/Geist%5Bwght%5D.ttf); SHA256 `2c5de11583773920c555d38353516c05cf28f12547d169bdbd391745ad8b241c`.
- GeistMono-Variable.woff2: wght 100–900; source [GeistMono[wght].ttf](https://raw.githubusercontent.com/google/fonts/9710da1eacb3be272583c3224dcb70f9da6eadbb/ofl/geistmono/GeistMono%5Bwght%5D.ttf); SHA256 `0f30473b15c71a6f7b98bbdaf7e6c601aaea04b66d6f82df874ac2ec14b9c66b`.

## Barlow (numerals and Latin titles)

Upstream: google/fonts commit `ba5b6e57f9ba58c967fbe54dafb5eaa12fcc77c9`, `ofl/barlow/`; Copyright 2017 The Barlow Project Authors, SIL OFL 1.1 without a reserved font name, licence in `barlow-OFL.txt`.
Three static weights, subset to Basic Latin, Latin-1, a few punctuation marks and the four arrows, unhinted, keeping `kern` and `tnum` (about 12 KB each, 37 KB in all; the variable Archivo it replaces was 189 KB):

- Barlow-Light.woff2 (300) from `Barlow-Light.ttf`; SHA256 `20b1375c0c6606701867bf34c7cc97f44087850567a36587d25abb9510b183cc`.
- Barlow-Regular.woff2 (400) from `Barlow-Regular.ttf`; SHA256 `95aa02c7c43096e0dd44d787ba6216864a67157e402adab59b35572e0c1577ea`.
- Barlow-Medium.woff2 (500) from `Barlow-Medium.ttf`; SHA256 `f8906f762cb73dca441da034bc363b2d8e2e68bc10d5c05e58717646c20cc4b4`.

    pyftsubset Barlow-Light.ttf --unicodes="U+0020-007E,U+00A0-00FF,U+0131,U+0152-0153,U+2013-2014,U+2018-201D,U+2022,U+2026,U+2190-2193,U+2212,U+2248" --layout-features='kern,tnum,lnum,case,ccmp,locl,mark' --no-hinting --desubroutinize --flavor=woff2

`archivo-OFL.txt` stays: the STARGATE wordmark in `starbase-shell.css` is drawn from Archivo's outlines. The font file itself is no longer shipped.

## Noto Sans SC (Chinese)

Upstream: google/fonts commit `2894aab31764f10f29c421bdfd2340d3b382d384`, [ofl/notosanssc/NotoSansSC[wght].ttf](https://raw.githubusercontent.com/google/fonts/2894aab31764f10f29c421bdfd2340d3b382d384/ofl/notosanssc/NotoSansSC%5Bwght%5D.ttf) (17,772,300 bytes); SIL OFL 1.1, licence in `notosanssc-OFL.txt`. The reserved font name in the copyright line is "Source"; these subsets keep the name Noto Sans SC.

The original TTF is not in the repository. `scripts/build-noto-sc-shards.py` cuts it into `noto-sans-sc/noto-sans-sc-NN.woff2` (wght 100–900 kept variable) and writes `dist/fonts-sc.css`:

- shard 00: every Han character the interface uses, plus CJK punctuation and full-width forms;
- shards 01–13: the rest of GB 2312, level 1 (common) before level 2, 500 characters a shard;
- characters outside GB 2312 use the system Chinese font.

Re-run the script after adding interface text, and keep `NOTO_SC_SHARDS` in `frontend-assets.mjs` equal to the shard count.
