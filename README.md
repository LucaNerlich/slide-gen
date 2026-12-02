# slide-gen

Draft Markdown slides from a local case folder, edit them by hand, and export an
editable PowerPoint, a self-contained HTML presentation, and a static PDF. Each
case has its own sources, theme, slides, and exports. The tool does not upload
files, call an LLM, or fetch remote assets.

## Get started

From the repository root, with Python 3.11 or newer:

```sh
python3 -m venv .venv
source .venv/bin/activate  # Windows PowerShell: .venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
```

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

1. **Check the inventory:** `python slidegen.py draft quarterly-review --inventory-only`.
   It lists the discovered files, including unparsed files and brand references.
   For an unparsed file, inspect or extract it locally and write the slide-ready
   findings in the suggested sidecar, e.g.
   `research/metrics/analysis.xlsx.md` next to `analysis.xlsx`. You can also use
   an approved local assistant to summarize the material into that sidecar.
   Include key figures, units, and context for review. The inventory marks an
   original with usable notes as `covered-by-notes`; the original is not parsed.
2. **Draft:** `python slidegen.py draft quarterly-review`. This reads UTF-8
   `.md`, `.markdown`, and `.txt` in relative path order (including sidecars).
   Markdown headings become slide titles and prose is packed into slides in
   source order. This is a deterministic draft, not a summary or interpretation
   of the source. It doesn't parse Office files, PDFs, images, archives, or
   spreadsheets directly, and doesn't follow source symlinks.
3. **Edit, then export:** Edit `output/quarterly-review/slides/*.md`, then run
   `python slidegen.py export quarterly-review`. Export reads the numbered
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
keep the original documents and assets in `input/<case>/brand/`. Review the
guidelines to choose colors, typography, spacing and the logo, then record
those choices in `brand/theme.json`. The tool does not interpret guideline
documents as design instructions or import PowerPoint masters.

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
or JPEG. Use a matching pair of static TrueType faces if you need custom
typography or glyphs outside the default fonts' coverage. Give the HTML and PDF
recipients fonts you have the right to embed; PowerPoint uses the font family's
name and requires it to be installed for exact typography. With the default
design, PDF uses Bitstream Vera Sans and HTML/PowerPoint use Arial or a system
substitute, so glyph metrics can vary slightly.

To reuse a design, copy the theme and its referenced assets into another case's
`brand/` folder. Asset paths are relative to that folder and cannot reference
another case. Drafting and exporting one case never update a sibling case.

## Tests

```sh
python -m pip install -r requirements-dev.txt
python -m unittest discover -s tests
```