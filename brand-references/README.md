# Brand references

Keep official source links here. Store downloaded reference files and approved
assets in `brand-references/local/`, which Git ignores. Don't commit Adobe files
or share them unless their terms explicitly permit it.

- [Adobe Marketing Hub](https://marketinghub.adobe.com/) links to the Adobe
  Brand Center. Sign in for approved corporate logos and presentation templates.
- [Adobe corporate logo reference (PDF)](https://www.adobe.com/content/dam/acom/en/marketing-hub/pdfs/Reference_Adobe_Corporate_Logo_2020.pdf)
  is an older guide that points to logo assets. It is not the logo ZIP or a
  PowerPoint template.
- [Adobe Newsroom Creative Cloud media](https://news.adobe.com/news/media-assets/creative-cloud)
  covers product announcements, not corporate slide branding. Public access
  is not permission to redistribute; see Adobe's [permissions](https://www.adobe.com/legal/permissions.html)
  and [trademark guidelines](https://www.adobe.com/legal/permissions/trademarks.html).
- [Creative Cloud developer brand assets](https://www.adobe.com/go/distribute-cc-brand-assets)
  require an Adobe ID and are intended for plugin marketing and in-app use,
  not general corporate presentations.

To reuse a logo or font approved for your deck, copy it into
`input/<case>/brand/assets/`. Set `logo` to a relative PNG or JPEG path in
`input/<case>/brand/theme.json` (for example, `assets/logo.png`). For custom
fonts, set `fonts.regular` and `fonts.bold` to a matching pair of `.ttf` paths,
and verify that their license permits embedding in HTML and PDF. See
[Brand a case](../README.md#brand-a-case) for a full theme example.
