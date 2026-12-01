# Archai Academy — Archai Design System V4 (Software channel)

The LMS is a product under the Archai Software division. Use the software channel rather than mixing in the Embedded copper or Agency silver visual identities. Source: `Archai-Design-System-V4.pdf`, especially sheets 03, 04, 05, 06, 10 and 16.

## Color tokens

| Token | Hex | Use |
|---|---:|---|
| Carbon / background | `#1B2228` | Main app background |
| Panel | `#222B33` | Cards and navigation surfaces |
| Steel | `#2D3841` | Secondary surfaces and borders |
| Arc Blue | `#2ED2FF` | Primary Software action and signal |
| Arc 600 | `#1BB0E3` | Hover/active states |
| Arc 700 / ink | `#0B93C4` / `#07739B` | Contrast-safe text/pressed variants |
| Silver | `#CCD3DA` | Secondary high-emphasis labels |
| Paper | `#F1F4F7` | Light certificates and printable content |
| Ink | `#10161B` | Text on light surfaces |
| Copper | `#C48A5C` | Embedded division only; not the LMS primary accent |
| Success / warning / error | `#3DDC97` / `#E9A24F` / `#FF6B7A` | Semantic states |

Use Arc Blue as a restrained signal, not a full-page gradient. Main text on Carbon uses the documented light text value; avoid low-contrast Paper-on-Arc text. Keep focus-visible outlines 2px with a 3px offset.

## Typography

- Arabic display/headings: Readex Pro 600/700. Do not apply letter-spacing to Arabic.
- UI/body in Arabic and Latin: IBM Plex Sans Arabic 400/500/600.
- Latin display / product codes: Unbounded, used sparingly.
- Technical identifiers: JetBrains Mono.
- Keep no more than three weights on a page and Arabic body line-height at least 1.6.

## Geometry and motion

- 4px spacing base; common spacing 8/12/16/24/32/48/64.
- Component radius 16px, card radius 28px, pill radius 99px.
- Engineering grid: 12 columns, 24px gutters, 56/80px margins on large canvases; 8px baseline.
- Motion uses `cubic-bezier(.2,.8,.2,1)`, 120–240ms for interaction, and respects `prefers-reduced-motion`. Keep continuous movement to one subtle signal per view.

## Brand structure

Use `Archai Academy` as the LMS product name, with the descriptor `SOFTWARE · SW` / `Archai Software`. Do not present the LMS as a separate fourth division. The current repository uses a raster mark in `public/brand/`; the PDF specifies vector deliverables for the master logo. Replace the raster only after an authorized SVG master (`mark.svg` / approved lockup) is supplied; do not fabricate the official vector.
