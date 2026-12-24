<!--
Vendored into hearthbay — provenance
====================================
  upstream : https://github.com/theacodes/kicanvas
  commit   : b031159eb74aaa7eef2b026fd85d35bc05ff2095  (2026-04-29)
  built by : npm ci && npm run build   ->  build/kicanvas.js
  sha256   : ca910f25276c3efb9aacb3a5d6341d4d9af4736d4c875fb0440d2cc856865ab7

`kicanvas.js` here is that build output with SIX local patches (below) — the
build is reproducible, and the unpatched artifact (sha256 above) is identical to
the one published at https://kicanvas.org/kicanvas/kicanvas.js. To re-verify or
bump: clone upstream at the pinned commit, `npm ci && npm run build`, diff
against this file, and re-apply the patches. The first two fix closing a viewer
while it is still loading or drawing; search for "hearthbay:" to find them.

  patch 1  : the viewer's on_draw() returns early when its renderer has no
             context any more: `gl` for boards, `ctx2d` for schematics (which
             never have a `gl`; asking only for that left them blank). draw() queues on_draw() on an animation frame, and a draw
             queued just before dispose (load finishing, a resize) otherwise
             throws "Uninitialized" from clear_canvas().
  patch 2  : Disposables.add() on an already-disposed stack disposes the item
             and returns it, instead of throwing. An async load that finishes
             after the viewer closed otherwise rejects with "Tried to add item
             to a DisposableStack that's already been disposed".
  patch 3  : kc-ui-icon writes the sprite's address into its template. As a bound
             value the browser first asks the server for the placeholder
             ("/$$:0:$$"), a 404 for every kind of icon.
  patch 4  : icons and fonts. KiCanvas asks Google Fonts for them and shows the
             icons' names as words until they arrive, or for good without internet.
             kc-ui-icon now draws the names it is given from `hbIcons` (drawn
             for hearthbay in the style of its other icons), and the
             stylesheet link to Google is gone: nothing leaves the network.
  patch 5  : the colours nobody chose a theme for follow the page: KiCad's own on
             a light page, KiCanvas's on a dark one.
  patch 6  : a board's viewer remembers in `net_shown` the net it highlights, and
             forgets it when a part is selected: the two share one highlight, and
             the message to the agent names what is highlighted.
  sha256   : b3f1fbf2e6e5850e0777d0ead052caac9a094e013d20d66c83e0b2abcd7fef77  (patched)

The upstream licence below requires its notice to accompany any distribution,
which is why this file ships alongside the bundle. Note that the minified
bundle carries no banner of its own — this file IS the notice.
-->

# KiCanvas License and Copyright Notices

KiCanvas is (c) 2022 by Alethea Katherine Flowers

KiCanvas is available under the MIT License:

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

This notice must be included in any distributions of this project or
derivative works.
```

This project contains copies or makes use of other works. These works and their respective
license and terms are:

- Earcut by Mapbox, licensed under the ISC license. Retrived from https://github.com/mapbox/earcut.
- Newstroke by Vladimir Uryvaev, Lingdong Huang, Adobe, and KiCad contributors. Originally licensed under Creative Commons CC0 1.0, amended with an MIT-like license, and utilizes glyphs that are licensed under the SIL Open Font License Version 1.1.
- Material Symbols by Google, licensed under the Apache License, Version 2.0. Retrieved from https://github.com/google/material-design-icons.
- Nunito by Vernon Adams, Manvel Shmavonyan, licensed under the Open Font License. Retrieved from https://fonts.google.com/specimen/Nunito/about
- Bellota by Kemie Guaida, licensed under the Open Font License. Retrieved from https://fonts.google.com/specimen/Bellota/about
