# Retheme references

## How BB themes work (checked on bb 0.50.1)
- One `theme.css` per theme in `<bb-data-dir>/theme/<id>/`. It is arbitrary CSS injected last, capped at about 256 KB. Anchors `--canvas` and `--ink` derive the whole neutral ramp; `--primary`, text tiers, semantic colours, `--radius`, `--shadow-*`, four font tokens and the ANSI palette are tokens.
- Dark and light are two blocks (`:root, .light` and `.dark`). Optional `pierre-dark.json` / `pierre-light.json` restyle code and diffs.
- Beyond tokens, a theme can restyle any selector (liquid-glass paints a scene on `<html>` and patches the sidebar sticky tiers). Selectors beyond tokens can break between BB releases.
- Fonts load through `@import` (first statement), `@font-face` or by name.

## Published BB themes and appearance plugins
- Herdr Theme, terminal-pane frames and tree connectors, 11 palettes, bundled JetBrains Mono: https://github.com/davideiffert/bb-plugin-herdr-theme
- Endless, achromatic, grained, squared (brsbl/bb-plugins): https://github.com/brsbl/bb-plugins
- Theme Preview plugin (same repo): draws a skeleton of BB from the active theme tokens.
- Marketplace entries seen in `bb plugin search`: Aura (Capy dithering), Graphite Mono, Starship Console, Rad Binder, E Corp, Kujo, Cortado, Ghostrunner, Flexoki, Tokyo Night, bb Monokai, Ayu, Conductor Theme, Codex Theme, ChatGPT Skin, Liquid Glass. Awesome list: https://github.com/MacHatter1/awesome-bb-plugins
- BB's own guide: https://github.com/get-bb/bb/blob/main/packages/templates/src/templates/bb-guide-customization.md

## Dither and bitmap
- Ordered dithering, Bayer matrices: https://en.wikipedia.org/wiki/Ordered_dithering and https://pixelsynth.art/algorithms/bayer-4-4
- The Complete Guide to Dithering: https://www.ascii-magic.com/blog/complete-guide-to-dithering
- Return of the Obra Dinn dither: https://kott.io/journal/obra-dinn-dither-style
- CSS Bayer tile technique (MIT): https://codefronts.com/design-styles/css-grain-texture/dithered-bayer-matrix-shading-effect/
- Dither as shadcn components: dithercn, Vritti UI DitherPattern https://vritti.thesatyajit.com/docs/components/dither-pattern
- SVG filter dithering: https://codepen.io/thebabydino/pen/WNVzBRY and https://css-tricks.com/creating-patterns-with-svg-filters/
- Lesson from all of them: dither belongs on chrome, gradients and shadows. Behind body text it destroys legibility.
