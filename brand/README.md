# The Uptelier mark

The app icon is a U whose bowl holds the work: a blueprint with a T-square on it (U and T), and a dot for each agent around it.

| File | For |
|---|---|
| `icon.svg` | The icon with rounded corners, 48 px and up |
| `icon-small.svg` | The same, simpler, for 24 to 40 px. |
| `tab.svg` | The browser tab, drawn on a 16 px grid. The app draws it above the list, in the colors of the theme (`.header-mark`) |
| `icon-square.svg` | Where the system rounds the corners itself (iOS) |
| `icon-maskable.svg` | Android, which may cut it to a circle |
| `one-color.svg` | White on transparent: Android's notification badge |
| `logo-on-light.svg`, `logo-on-dark.svg` | With the name, as outlines |
| `social-preview.svg`, `social-preview.png` | 1280 × 640: GitHub's social preview (Settings → General) |

`node scripts/generate-icons.js` draws `public/icons/`, `public/favicon.ico` and `social-preview.png` from these.

Driftwood `#7a6e5f`, paper `#f5f3ee`, blueprint `#1f5fbf`: the last two are the Daylight theme's page and accent. The dots: `#dc7650`, `#7db4f5`, `#141414` with white, `#4d6bfe`, `#3da56b`. They stay as they are when agents come and go.

A computer can be given another color, to tell its app from those of the user's other computers. The list is in [`lib/icon-color.js`](../lib/icon-color.js), the drawings here are the default's, and the script makes the rest from them. To add one: a line in that list, then run the script. Keep it away from the others in lightness as well as hue, for color-blind readers (only Espresso and Ink are close).

The lettering is [Jost](https://github.com/indestructible-type/Jost) (SIL Open Font License).
