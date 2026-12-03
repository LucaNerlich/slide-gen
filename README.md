# slide-gen

Draft Markdown slides from a local case folder, edit them by hand, and export an
editable PowerPoint, a self-contained HTML presentation, and a static PDF. Each
case has its own sources, theme, slides, and exports. The tool does not upload
files, call an LLM, or fetch remote assets.

## Get started

From the repository root, with Node.js 22.13 or newer and npm:

```sh
npm ci
```

The CLI runs directly as JavaScript; there is no build step.

Create `input/<case>/` and add your material in any nested structure. Use
letters, digits, hyphens, or underscores for the case name. For example:

```text
input/
  quarterly-review/
    research/
      summary.md
      metrics/notes.txt
      metrics/analysis.xlsx
    brand/                     # optional and specific to this case
      guidelines.pdf
      theme.json
      assets/logo.png

output/quarterly-review/
  inventory.json
  slides/0001.md
  slides/0002.md
  presentation.pptx
  presentation.html
  presentation.pdf
```

1. **Check the inventory:** `node slidegen.js draft quarterly-review --inventory-only`.
   It lists the discovered files, including unparsed files and brand references.
   For an unparsed file, inspect or extract it locally and write the slide-ready
   findings in the suggested sidecar, e.g.
   `research/metrics/analysis.xlsx.md` next to `analysis.xlsx`. You can also use
   an approved local assistant to summarize the material into that sidecar.
   Include key figures, units, and context for review. The inventory marks an
   original with usable notes as `covered-by-notes`; the original is not parsed.
2. **Draft:** `node slidegen.js draft quarterly-review`. This reads UTF-8
   `.md`, `.markdown`, and `.txt` in relative path order (including sidecars).
   Markdown headings become slide titles and prose is packed into slides in
   source order. This is a deterministic draft, not a summary or interpretation
   of the source. It doesn't parse Office files, PDFs, images, archives, or
   spreadsheets directly, and doesn't follow source symlinks.
3. **Edit, then export:** Edit `output/quarterly-review/slides/*.md`, then run
   `node slidegen.js export quarterly-review`. Export reads the numbered
   Markdown files, not the original source material, and never rewrites the
   Markdown. Run export again whenever a slide or the theme changes. Draft
   refuses to overwrite an existing `slides/` directory; incorporate additional
   notes into the existing slides by hand. You can also author numbered
   Markdown files directly and skip drafting.

Both `input/` and `output/` are gitignored, including edited slides. Back up
those files separately if you need to keep them. Open the HTML directly in a
modern browser; navigate with the buttons, arrow keys, Home, or End. The PDF
has one landscape page per slide. PowerPoint text remains editable.

## Slide Markdown

Name files with unique positive numbers, optionally with a suffix such as
`0010-results.md`. Numbers determine the order. Use one H1 title, followed by
paragraphs, H2 subheadings, or flat bullet and numbered lists:

```markdown
# Quarterly review

## Delivery

- The pilot met its response-time target.
- The next release adds two participating teams.
```

Inline emphasis, code, and links render as their visible text, without inline
styling or clickable links. This version does not render nested lists, tables,
code blocks, or per-slide images as presentation elements. If a slide does not
fit, shorten it or split it into numbered slides instead of losing content to
clipping.

## Brand a case

Without a theme, the case uses the built-in 16:9 design. To apply guidelines,
keep the original documents and assets in `input/<case>/brand/`. Record colors,
spacing, and the logo in `brand/theme.json`. Typography can go in the separate
YAML file below. The tool does not interpret guideline documents as design
instructions or import PowerPoint masters.

```json
{
  "background": "#102B3F",
  "foreground": "#F4F7FA",
  "accent": "#FFC46B",
  "margin": 64,
  "title_size": 46,
  "body_size": 25,
  "footer": "Northstar Operations",
  "logo": "assets/logo.png",
  "fonts": {
    "regular": "assets/BrandSans-Regular.ttf",
    "bold": "assets/BrandSans-Bold.ttf"
  }
}
```

Every override is optional. Colors are `#RRGGBB`; margin (32–96), title size
(28–64), and body size (16–36) are in points. The optional logo is a local PNG
or JPEG. The legacy `fonts` pair still accepts matching local `.ttf` faces.

### Set title and body typography

The repository's [`typography.yaml`](typography.yaml) is loaded automatically.
It prefers Adobe Clean for both roles, bold for titles and regular for body
copy, at 44 pt and 25 pt respectively. Both roles default to an Arial fallback.
No Adobe font files are bundled.

Add `input/<case>/brand/typography.yaml` to override a case independently:

```yaml
title:
  family: DejaVu Serif
  size: 48
  fallback: Times New Roman
body:
  family: DejaVu Sans
  size: 24
  fallback: Arial
```

Each case section and field is optional. Case YAML wins over explicit
`theme.json` sizes or fonts, which win over repository defaults. Fallbacks
inherit from the repository YAML unless overridden for the corresponding role.
Sizes are integer points: 28–64 for the H1 title, 16–36 for body copy, H2
subheadings, and list items. Titles and H2s stay bold. Footers and page numbers
use the body family at 12 pt.

`DejaVu Sans`, `DejaVu Serif`, and `DejaVu Sans Mono` work by name and are
embedded in HTML and PDF. For system families, HTML and PowerPoint request the
named family. Wrapping and PDF use a bundled substitute: Arial → DejaVu Sans,
Times New Roman → DejaVu Serif, Courier New → DejaVu Sans Mono. All six names
are accepted as `fallback` choices. The metrics aren't identical to the system
fonts.

For Adobe Clean or another custom family, provide local `fonts.regular` and
`fonts.bold` files, or use a family matching the pair in `theme.json`.

```yaml
title:
  family: Adobe Clean
  fonts:
    regular: assets/AdobeClean-Regular.otf
    bold: assets/AdobeClean-Bold.otf
```

Use the family name reported by both files. Explicit files take precedence
over same-name theme or bundled fonts. Use static `.ttf` or `.otf` faces
inside the case's `brand/` folder that you have permission to embed in HTML and
PDF. The generator doesn't scan installed fonts, unpack font archives, or fetch
fonts. A family unavailable by name triggers a warning and the configured role
fallback. Missing or invalid explicit font files and malformed settings are
errors. PowerPoint text remains editable and references the resolved family by
name; PowerPoint can substitute if that font isn't installed on the viewer's
machine.

Rebuild with `node slidegen.js export <case>` after editing typography. Export
doesn't rewrite your Markdown. If larger text causes a slide to overflow,
shorten or split it and export again.

To reuse a design, copy the theme, optional typography file, and referenced
assets into another case's `brand/` folder. Asset paths are relative to that
folder and cannot reference another case. Drafting and exporting one case never
update a sibling case.

## Tests

```sh
npm test
```