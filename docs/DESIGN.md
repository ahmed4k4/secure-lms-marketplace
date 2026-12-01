# Archai Design System V4 — LMS implementation (Software / SW channel)

The application uses **Archai Academy** as a product under **Archai Solutions → Software (SW)**, rather than presenting it as a fourth company division. Source of truth: `Archai-Design-System-V4.pdf`; see also [`ARCHAI_DESIGN_SYSTEM_V4.md`](ARCHAI_DESIGN_SYSTEM_V4.md) for exact token values and layout rules.

## Tokens (`src/app/globals.css`, `tailwind.config.ts`)

| Guide | Implementation |
|---|---|
| Carbon `#1B2228`, Panel `#222B33`, Steel `#2D3841`, line `#3A4753` | Dark base background, card surfaces, secondary wells and borders |
| Software Arc Blue `#2ED2FF` | Primary actions, signal color, selected state, links and focus |
| Silver `#CCD3DA`, Paper `#F1F4F7`, Ink `#10161B` | Secondary labels and light printable surfaces |
| Copper `#C48A5C` | Embedded division token only; not the LMS primary action or rating color |
| Success / warning / error `#3DDC97 / #E9A24F / #FF6B7A` | Semantic feedback states |
| Component/card/pill radii 16/28/99 px | Semantic Tailwind classes `rounded-component`, `rounded-card`, `rounded-pill`; legacy `md/lg/xl` aliases are remapped |
| 4px spacing baseline; interaction 120–240ms | Tailwind spacing scale, `duration-fast/base/slow`, `ease-brand`; `prefers-reduced-motion` respected |

Arc is a signal, not a full-page gradient. The design guide reserves the only gradient for the chrome bevel on approved frames. Light mode is reserved for printable documents; the LMS interface itself remains dark-first. Focus-visible uses a 2px outline and 3px offset.

## Typography

| Role | Family | Used for |
|---|---|---|
| Arabic display | Readex Pro 600/700 | Arabic headings and titles |
| Latin display | Unbounded Variable | Latin section headings and headline numerals |
| Body/UI | IBM Plex Sans Arabic 400/600 | Arabic/Latin interface copy |
| Technical labels | JetBrains Mono | IDs, times, small all-caps engineering labels |
| Latin supporting text | Sora Variable | Mixed-script support and body fallbacks |

Arabic line-height remains at least 1.6 with no Arabic letter-spacing. Keep the page to at most three weights where possible and use tracked mono labels only for Latin codes.

## Components and motifs

- Component primitives use 16px corners, cards use 28px, and pills use 99px. One primary Arc action should dominate each view; secondary actions remain neutral/outlined.
- Use semantic classes (`bg-background`, `bg-card`, `text-foreground`, `text-muted-foreground`, `text-arc`) rather than inline brand hex codes.
- Use the supplied engineering language sparingly: section kickers, pin/port dots, subtle PCB traces, 45° notch corners, and chrome bevel on framed elements. Motion should be slow and limited to one subtle signal per screen.
- Interface layouts remain RTL/LTR responsive; Arabic technical terms are explicitly isolated LTR where appropriate.

## Deviations and open items

1. The repository's mark remains a raster image. The PDF calls for a vector SVG master and named lockups; the official editable vector is not embedded in the uploaded PDF, so no fake SVG was generated. Replace the raster mark, favicon, Apple icon and OpenGraph image once the approved vector is available.
2. The guide's custom two-tone icon family is not completely redrawn; Lucide is used with the 24px grid and 1.75px stroke convention.
3. The PDF provides a corporate visual system, not a complete LMS content model. Course names, instructor identity and learning/commerce UX are application data and should remain dynamic, not copied from the agency website.
4. The PDF includes social templates, banners, datasheets, PCB silkscreen and the logo reveal for other deliverables. Those are not LMS screens and are intentionally not reproduced as unrelated dashboard decoration.
5. A final visual QA pass on real desktop/tablet/mobile screenshots is still required after installing dependencies and running the app with production-like sample data.

## Source

This implementation uses the V4 Software color/type/radius/motion guidance from the attached `Archai-Design-System-V4.pdf` (color and contrast sheet; typography sheet; UI kit; motion sheet; rollout tokens). The exact design values are documented in [`ARCHAI_DESIGN_SYSTEM_V4.md`](ARCHAI_DESIGN_SYSTEM_V4.md).
