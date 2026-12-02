import base64
import hashlib
import json
import re
from dataclasses import dataclass
from html import escape
from pathlib import Path

import reportlab
from PIL import Image, ImageFont
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import MSO_AUTO_SIZE, PP_ALIGN
from pptx.util import Pt
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont, TTFError
from reportlab.pdfgen import canvas

WIDTH, HEIGHT = 960, 540


@dataclass(frozen=True)
class Block:
    text: str
    heading: bool = False
    marker: str = ""


@dataclass(frozen=True)
class Slide:
    title: str
    blocks: tuple[Block, ...] = ()


@dataclass(frozen=True)
class Theme:
    regular: TTFont
    bold: TTFont
    family: str = "Arial"
    font_files: tuple[Path, ...] = ()
    background: str = "#F5F7FA"
    foreground: str = "#172A3A"
    accent: str = "#146B68"
    margin: int = 56
    title_size: int = 44
    body_size: int = 25
    footer: str = ""
    logo: Path | None = None
    logo_mime: str = ""
    logo_box: tuple[float, ...] = ()


def load_theme(brand: Path) -> Theme:
    config = brand / "theme.json"
    if brand.is_symlink() or config.is_symlink():
        raise ValueError(f"{config}: brand and theme must not be symlinks")
    if brand.exists() and not brand.is_dir():
        raise ValueError(f"{brand}: expected a directory")
    try:
        values = json.loads(config.read_text(encoding="utf-8-sig")) if config.exists() else {}
    except ValueError as exc:
        raise ValueError(f"{config}: {exc}") from exc
    allowed = {"background", "foreground", "accent", "margin", "title_size", "body_size",
               "footer", "logo", "fonts"}
    if not isinstance(values, dict) or values.keys() - allowed:
        raise ValueError(f"{config}: expected a theme object with keys from {', '.join(sorted(allowed))}")
    for key in values.keys() & {"background", "foreground", "accent"}:
        if not isinstance(values[key], str) or not re.fullmatch(r"#[a-fA-F0-9]{6}", values[key]):
            raise ValueError(f"{config}: {key} must be a #RRGGBB color")
    for key, low, high in (("margin", 32, 96), ("title_size", 28, 64), ("body_size", 16, 36)):
        if key in values and (type(values[key]) is not int or not low <= values[key] <= high):
            raise ValueError(f"{config}: {key} must be an integer between {low} and {high}")
    if not isinstance(values.get("footer", ""), str):
        raise ValueError(f"{config}: footer must be a string")
    if "footer" in values:
        values["footer"] = " ".join(values["footer"].split())

    def asset(key: str, value: object) -> Path:
        if not isinstance(value, str) or not value or Path(value).is_absolute():
            raise ValueError(f"{config}: {key} must be a relative file inside brand/")
        path = (brand / value).resolve()
        if not path.is_relative_to(brand.resolve()) or not path.is_file():
            raise ValueError(f"{config}: {key} must reference an existing file inside brand/")
        return path

    if "logo" in values:
        logo = asset("logo", values["logo"])
        with Image.open(logo) as image:
            if image.format not in {"PNG", "JPEG"}:
                raise ValueError(f"{logo}: use a PNG or JPEG logo")
            w, h = image.size
            scale = min(116 / w, 44 / h)
            margin = values.get("margin", 56)
            values["logo_box"] = (WIDTH - margin - w * scale, margin, w * scale, h * scale)
            values["logo_mime"] = "image/png" if image.format == "PNG" else "image/jpeg"
            image.verify()
        values["logo"] = logo

    if "fonts" in values:
        fonts = values.pop("fonts")
        if not isinstance(fonts, dict) or fonts.keys() != {"regular", "bold"}:
            raise ValueError(f"{config}: fonts must specify regular and bold TrueType files")
        paths = tuple(asset(f"fonts.{weight}", fonts[weight]) for weight in ("regular", "bold"))
        if any(path.suffix.lower() != ".ttf" for path in paths):
            raise ValueError(f"{config}: fonts must be .ttf files")
        family, bold_family = (ImageFont.truetype(str(path)).getname()[0] for path in paths)
        if family != bold_family:
            raise ValueError(f"{config}: regular and bold fonts must have the same family name")
        values.update(font_files=paths, family=family)
    else:
        defaults = Path(reportlab.__file__).parent / "fonts"
        paths = (defaults / "Vera.ttf", defaults / "VeraBd.ttf")

    def register(path: Path) -> TTFont:
        name = "SlideGen-" + hashlib.sha256(path.read_bytes()).hexdigest()[:16]
        try:
            font = TTFont(name, str(path))
        except TTFError as exc:
            raise ValueError(f"{path}: {exc}") from exc
        pdfmetrics.registerFont(font)
        return font

    return Theme(register(paths[0]), register(paths[1]), **values)


@dataclass(frozen=True)
class Text:
    lines: tuple[str, ...]
    x: float
    y: float
    width: float
    size: int
    color: str
    bold: bool = False
    right: bool = False

    @property
    def leading(self) -> float:
        return self.size * 1.2

    @property
    def height(self) -> float:
        return len(self.lines) * self.leading


class SlideOverflow(ValueError):
    pass


def wrap(text: str, font: TTFont, size: int, width: float) -> tuple[str, ...]:
    for char in dict.fromkeys(text):
        if ord(char) not in font.face.charToGlyph:
            raise ValueError(f"theme font has no glyph for {char!r} (U+{ord(char):04X}); "
                             "choose fonts that support this text")

    def fits(line: str) -> bool:
        # Leave room for font substitutions in PowerPoint and browsers.
        return font.stringWidth(line, size) <= width * 0.94

    lines = []
    line = ""
    for word in text.split():
        candidate = f"{line} {word}" if line else word
        if fits(candidate):
            line = candidate
            continue
        if line:
            lines.append(line)
        if fits(word):
            line = word
        else:
            line = ""
            for char in word:
                if line and not fits(line + char):
                    lines.append(line)
                    line = ""
                line += char
    if line:
        lines.append(line)
    return tuple(lines)


def arrange(slide: Slide, theme: Theme, number: int = 1, total: int = 1) -> list[Text]:
    margin = theme.margin
    width = WIDTH - 2 * margin
    y = float(margin)
    output = []

    def add(text: str, x: float, w: float, size: int, color: str, bold: bool = False) -> Text:
        font = theme.bold if bold else theme.regular
        box = Text(wrap(text, font, size, w), x, y, w, size, color, bold)
        if box.y + box.height > HEIGHT - margin:
            raise SlideOverflow("slide content is too tall; shorten it or split it into another slide")
        output.append(box)
        return box

    title_width = width - 140 if theme.logo else width
    y += add(slide.title, margin, title_width, theme.title_size, theme.foreground, True).height + 20
    for block in slide.blocks:
        indent = 0.0
        if block.marker:
            indent = max(42, theme.regular.stringWidth(block.marker, theme.body_size) + 18)
            add(block.marker, margin, indent, theme.body_size, theme.accent)
        box = add(block.text, margin + indent, width - indent, theme.body_size,
                  theme.accent if block.heading else theme.foreground, block.heading)
        y += box.height + (7 if block.marker else 12)

    footer_y = HEIGHT - margin / 2 - 8
    if theme.footer:
        label = wrap(theme.footer, theme.regular, 12, width - 100)
        if len(label) != 1:
            raise ValueError("theme footer must fit on one line")
        output.append(Text(label, margin, footer_y, width - 100, 12, theme.foreground))
    counter = wrap(f"{number} / {total}", theme.regular, 12, 88)
    if len(counter) != 1:
        raise ValueError("the page number does not fit on one line")
    output.append(Text(counter, WIDTH - margin - 88, footer_y, 88, 12, theme.foreground, right=True))
    return output


def write_powerpoint(path: Path, theme: Theme, slides: list[list[Text]]) -> None:
    presentation = Presentation()
    presentation.slide_width, presentation.slide_height = Pt(WIDTH), Pt(HEIGHT)
    for texts in slides:
        slide = presentation.slides.add_slide(presentation.slide_layouts[6])
        slide.background.fill.solid()
        slide.background.fill.fore_color.rgb = RGBColor.from_string(theme.background[1:].upper())
        stripe = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, 0, 0, Pt(8), Pt(HEIGHT))
        stripe.fill.solid()
        stripe.fill.fore_color.rgb = RGBColor.from_string(theme.accent[1:].upper())
        stripe.line.fill.background()
        if theme.logo:
            slide.shapes.add_picture(str(theme.logo), *map(Pt, theme.logo_box))
        for box in texts:
            shape = slide.shapes.add_textbox(Pt(box.x), Pt(box.y), Pt(box.width), Pt(box.height))
            frame = shape.text_frame
            frame.margin_top = frame.margin_bottom = frame.margin_left = frame.margin_right = 0
            frame.word_wrap = False
            frame.auto_size = MSO_AUTO_SIZE.NONE
            paragraph = frame.paragraphs[0]
            paragraph.text = "\v".join(box.lines)
            paragraph.line_spacing = Pt(box.leading)
            paragraph.alignment = PP_ALIGN.RIGHT if box.right else PP_ALIGN.LEFT
            paragraph.font.name = theme.family
            paragraph.font.size = Pt(box.size)
            paragraph.font.bold = box.bold
            paragraph.font.color.rgb = RGBColor.from_string(box.color[1:].upper())
    presentation.save(path)


def write_pdf(path: Path, theme: Theme, slides: list[list[Text]]) -> None:
    pdf = canvas.Canvas(str(path), pagesize=(WIDTH, HEIGHT))
    for texts in slides:
        pdf.setFillColor(theme.background)
        pdf.rect(0, 0, WIDTH, HEIGHT, fill=1, stroke=0)
        pdf.setFillColor(theme.accent)
        pdf.rect(0, 0, 8, HEIGHT, fill=1, stroke=0)
        if theme.logo:
            x, y, w, h = theme.logo_box
            pdf.drawImage(str(theme.logo), x, HEIGHT - y - h, w, h, mask="auto")
        for box in texts:
            pdf.setFillColor(box.color)
            pdf.setFont((theme.bold if box.bold else theme.regular).fontName, box.size)
            draw = pdf.drawRightString if box.right else pdf.drawString
            x = box.x + box.width if box.right else box.x
            for index, line in enumerate(box.lines):
                draw(x, HEIGHT - box.y - box.size - index * box.leading, line)
        pdf.showPage()
    pdf.save()


def data_url(path: Path, mime: str) -> str:
    return f"data:{mime};base64,{base64.b64encode(path.read_bytes()).decode('ascii')}"


def write_html(path: Path, theme: Theme, slides: list[list[Text]]) -> None:
    fonts = "".join(
        "@font-face{font-family:SlideGen;font-weight:"
        f"{weight};src:url({data_url(font, 'font/ttf')}) format('truetype');}}\n"
        for weight, font in zip((400, 700), theme.font_files)
    )
    logo = ""
    if theme.logo:
        x, y, w, h = theme.logo_box
        logo = (f'<image x="{x:.2f}" y="{y:.2f}" width="{w:.2f}" height="{h:.2f}" '
                f'href="{data_url(theme.logo, theme.logo_mime)}"/>')
    pages = []
    for index, texts in enumerate(slides, 1):
        title = escape(" ".join(texts[0].lines))
        hidden = "" if index == 1 else " hidden"
        pieces = [
            f'<section aria-label="Slide {index}: {title}"{hidden}>',
            f'<svg viewBox="0 0 {WIDTH} {HEIGHT}" xmlns="http://www.w3.org/2000/svg">',
            f'<rect width="{WIDTH}" height="{HEIGHT}" fill="{theme.background}"/>',
            f'<rect width="8" height="{HEIGHT}" fill="{theme.accent}"/>',
            logo,
        ]
        for box in texts:
            x = box.x + box.width if box.right else box.x
            anchor = "end" if box.right else "start"
            weight = 700 if box.bold else 400
            for line_index, line in enumerate(box.lines):
                y = box.y + box.size + line_index * box.leading
                pieces.append(f'<text x="{x:.2f}" y="{y:.2f}" fill="{box.color}" '
                              f'font-size="{box.size}" font-weight="{weight}" '
                              f'text-anchor="{anchor}">{escape(line)}</text>')
        pieces.append("</svg></section>")
        pages.append("\n".join(pieces))

    path.write_text(f"""<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{escape(" ".join(slides[0][0].lines))}</title>
<style>
{fonts}
* {{ box-sizing: border-box; }}
body {{ margin: 0; min-height: 100vh; display: grid; align-content: center;
        gap: 1rem; background: #101820; color: white; font: 1rem system-ui; }}
main {{ width: min(96vw, 160vh); margin: auto; }}
svg {{ display: block; width: 100%; font-family: SlideGen, Arial, sans-serif; }}
nav {{ display: flex; justify-content: center; align-items: center; gap: 1rem; }}
button {{ font: inherit; padding: 0.45rem 0.85rem; }}
</style>
<main>{chr(10).join(pages)}</main>
<nav aria-label="Slide controls">
  <button type="button" id="prev" disabled>Previous</button>
  <span id="position" aria-live="polite">1 / {len(slides)}</span>
  <button type="button" id="next"{' disabled' if len(slides) == 1 else ''}>Next</button>
</nav>
<script>
const slides = Array.from(document.querySelectorAll("main section"));
const previous = document.getElementById("prev");
const next = document.getElementById("next");
const position = document.getElementById("position");
let index = 0;
function show(target) {{
  if (target < 0 || target >= slides.length || target === index) return;
  slides[index].hidden = true;
  slides[target].hidden = false;
  index = target;
  previous.disabled = index === 0;
  next.disabled = index === slides.length - 1;
  position.textContent = `${{index + 1}} / ${{slides.length}}`;
  if (next.disabled && document.activeElement === next) previous.focus();
  if (previous.disabled && document.activeElement === previous) next.focus();
}}
previous.addEventListener("click", () => show(index - 1));
next.addEventListener("click", () => show(index + 1));
document.addEventListener("keydown", (event) => {{
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const targets = {{ ArrowLeft: index - 1, ArrowRight: index + 1,
                      Home: 0, End: slides.length - 1 }};
  if (Object.hasOwn(targets, event.key)) {{
    event.preventDefault();
    show(targets[event.key]);
  }}
}});
</script>
</html>
""", encoding="utf-8")
