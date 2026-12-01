# Token Radar v10

[![Token Radar](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![Token Radar](https://make.fun/badge/token-radar-01/GeMseN-Test/token-radar-r10-20261129.svg)](https://make.fun/bounty/token-radar-01)
[![Rank](https://make.fun/badge/token-radar-01/GeMseN-Test/token-radar-r10-20261129/rank.svg)](https://make.fun/bounty/token-radar-01)
[![Reward](https://make.fun/badge/token-radar-01/GeMseN-Test/token-radar-r10-20261129/reward.svg)](https://make.fun/bounty/token-radar-01)

Which pre-token protocol is worth farming next? A radar over all 758 protocols in the
sealed DefiLlama snapshot, ranked by what their launch would be worth — priced from a
curve fitted on the protocols that already trade, tested twice held-out, with launch
odds from the peers' own record and a costed farm plan for each one.

Bounty: [Build the best token launch radar](https://make.fun/bounty/token-radar-01)

## What it does

- **Board** — 205 pre-token protocols ranked by implied value (40 watchlist + 165 early
  rows below the $50M floor). Every row carries implied value, launch odds,
  odds-weighted value, a FARM / THIN / SKIP verdict and a six-step costed farm plan.
- **Detail view** — per protocol: valuation waterfall (curve value → growth tilt →
  implied, with the P25–P75 held-out band), launch-odds profile against the median
  token age of its category, and the full farm sheet with capital, sunk cost and
  break-even airdrop.
- **Four lanes** — Board, Prime watchlist, Rising (7-day growth over 10%), Live
  benchmarks (top 24 by market cap) and Set aside (553 protocols with a stated
  reason each). Sortable and filterable by category and verdict.
- **Farm allocator** — give it a capital budget and a sunk-cost cap; it walks the
  FARM rows first, then THIN, best odds-weighted value per sunk dollar first, and
  assigns each protocol its standard position size. It runs entirely in the page.

## The model, honestly

Implied value = 10^(3.7796 + 0.4157 · log10 TVL) × growth tilt, fitted by least squares
on 91 tokenised peers (log10 market cap on log10 TVL, R² 0.111). The growth tilt is
1 + 0.30 × winsorised weekly growth (clipped to −50%…+100%).

Every other term was tested and dropped because it made held-out error worse on BOTH
leave-one-out and 5-fold cross-validation: age as a value term (+0.040 LOO),
chain count (+0.032), the full fitted model (+0.040), the category lift (+0.053),
and the growth term inside the fit. A noise control (hash of the slug) scores
0.889 / 0.897 — like the full model — which is how we know the full model adds
nothing. The curve alone: LOO RMSE 0.869, 5-fold 0.876, within 2× on 37.4% of
peers held out.

Age does not price a token; it drives the launch odds. The share of same-age peers
that already have a token, per category × age band, shrunk toward the band's global
rate: 30.4% under 1 year, 38.4% at 1–2 years, 72.7% at 2–3 years, 85.2% over
3 years. Verdicts: FARM needs odds ≥ 45%, odds-weighted value ≥ $4M and a
break-even airdrop ≤ $40; THIN needs odds ≥ 25%, ≥ $1.5M and ≤ $100; otherwise SKIP.
Split on this snapshot: 30 FARM / 102 THIN / 73 SKIP.

Reconciliation: 758 protocols = 205 ranked + 553 set aside (137 pre-token excluded
as wrapped, staked, bridged or exchange products of an asset that already trades,
plus 416 already trading).

## Run it

```sh
node main.ts --input ../kit/input/snapshot.json
```

Reads the sealed snapshot, writes `board.json`, `data.js`, a copy of `dashboard/`,
a copy of `screenshots/` and `dossier.json` into `MAKEFUN_OUTPUT_DIR` (default
`out`). Deterministic: two runs produce byte-identical output. Node 22, standard
library only, no network.

Open `dashboard/index.html` (served, or directly — it reads the sibling `data.js`)
and use the lanes, the search and filters, or a `#detail/<slug>` link.

Reproducibility: the snapshot is sealed (as of 14 Nov 2026) and the program is
deterministic — the same snapshot always produces the same board, the same
dossier and the same screenshots, byte for byte. The only inputs are the snapshot
file and the kit's validator; there are no clocks, no random seeds and no network
calls anywhere in the pipeline.

## Files

- `main.ts` — the pipeline: snapshot → model → board → dossier.
- `lib/model.ts` — the model: OLS curve, LOO / 5-fold held-out evaluation, odds
  tables, gas tiers, farm steps, verdicts, board and dossier builders.
- `vendor/makefun-board.ts` — the kit's board validator and dossier builder.
- `dashboard/` — `index.html`, `app.css`, `app.js`: the whole page, offline, no
  external requests of any kind.
- `board.json` — 205 rows: rank, slug, implied value, odds, verdict, farm plan.
- `data.js` — the same board as positional arrays for the page.
- `dossier.json` — the judge dossier, built byte-for-byte by the vendor builder.
- `screenshots/` — board, detail view, filtered view (1280×800).

Farm plans are estimates for research, not financial advice. Check a protocol's own
page before moving funds, and never pay to claim.
