`python3 <repo-root>/scripts/lint-render.py --all` (repository checkout) renders every template at 390px and fails on
page overflow, an unreachable clipped SVG, a missing local scroller, or a
`min-width` that disagrees with the viewBox — including an absent one, which
lets the SVG shrink into the phone and takes the type ramp with it.
