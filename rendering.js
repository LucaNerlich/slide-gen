import { createWriteStream, lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';
import { create as openFont } from 'fontkit';
import { imageSize } from 'image-size';
import PDFDocument from 'pdfkit';
import PptxGenJS from 'pptxgenjs';
import { parseDocument } from 'yaml';

const width = 960;
const height = 540;
const defaults = {
  background: '#F5F7FA',
  foreground: '#172A3A',
  accent: '#146B68',
  margin: 56,
  footer: '',
};
const themeKeys = [...Object.keys(defaults), 'title_size', 'body_size', 'logo', 'fonts'];
const typeSizes = { title: [28, 64], body: [16, 36] };
const typographyDefaults = fileURLToPath(new URL('./typography.yaml', import.meta.url));
const bundledFamilies = new Map([
  ['DejaVu Sans', 'DejaVuSans'],
  ['DejaVu Serif', 'DejaVuSerif'],
  ['DejaVu Sans Mono', 'DejaVuSansMono'],
]);
const systemFamilies = new Map([
  ['Arial', ['DejaVu Sans', 'sans-serif']],
  ['Times New Roman', ['DejaVu Serif', 'serif']],
  ['Courier New', ['DejaVu Sans Mono', 'monospace']],
]);
const weights = ['regular', 'bold'];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateSize(value, key, [low, high], invalid) {
  if (!Number.isInteger(value) || value < low || value > high) {
    throw invalid(`${key} must be an integer between ${low} and ${high}`);
  }
}

function readConfig(path, parse, required = false) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry && !required) return {};
  if (entry?.isSymbolicLink()) throw new Error(`${path}: configuration must not be a symlink`);
  if (!entry?.isFile()) throw new Error(`${path}: expected a file`);
  try {
    return parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)));
  } catch (error) {
    throw new Error(`${path}: ${error.message}`, { cause: error });
  }
}

function parseTypography(text) {
  const document = parseDocument(text, { schema: 'core', stringKeys: true });
  const diagnostic = document.errors[0] ?? document.warnings[0];
  if (diagnostic) throw diagnostic;
  return document.toJS({ maxAliasCount: 0 });
}

function loadFont(path) {
  try {
    const data = readFileSync(path);
    const font = openFont(data);
    if (font.type !== 'TTF' || !font.familyName) throw new Error('expected a TrueType or OpenType font');
    if (/[\u0000-\u001f\ufffe\uffff]/u.test(font.familyName)) throw new Error('invalid font family name');
    return { data, font, openType: data.subarray(0, 4).toString('ascii') === 'OTTO' };
  } catch (error) {
    throw new Error(`${path}: ${error.message}`, { cause: error });
  }
}

function portableTypeface(family) {
  const [bundled, generic] = systemFamilies.get(family) ?? [family];
  const stem = bundledFamilies.get(bundled);
  const font = (suffix) => loadFont(new URL(import.meta.resolve(`dejavu-fonts-ttf/ttf/${stem}${suffix}.ttf`)));
  return {
    family, regular: font(''), bold: font('-Bold'),
    systemStack: generic ? `'${family}', ${generic}` : undefined,
  };
}

function isPortable(family) {
  return bundledFamilies.has(family) || systemFamilies.has(family);
}

function localTypeface(fonts, key, asset, invalid, extensions = ['.ttf']) {
  if (!isObject(fonts) || Object.keys(fonts).length !== weights.length ||
      weights.some((weight) => !Object.hasOwn(fonts, weight))) {
    throw invalid(`${key} must specify regular and bold font files`);
  }
  const paths = weights.map((weight) => asset(`${key}.${weight}`, fonts[weight], invalid));
  if (paths.some((path) => !extensions.includes(extname(path).toLowerCase()))) {
    throw invalid(`${key} must use ${extensions.join(' or ')} files`);
  }
  const [regular, bold] = paths.map((path, index) => {
    try {
      return loadFont(path);
    } catch (error) {
      throw invalid(`${key}.${weights[index]}: ${error.message}`);
    }
  });
  const family = regular.font.familyName;
  if (family !== bold.font.familyName) {
    throw invalid(`${key}: regular and bold fonts must have the same family name`);
  }
  return { family, regular, bold };
}

function typographyConfig(path, required = false) {
  const values = readConfig(path, parseTypography, required);
  const invalid = (message) => new Error(`${path}: ${message}`);
  if (!isObject(values) || Object.keys(values).some((key) => !Object.hasOwn(typeSizes, key))) {
    throw invalid('expected a mapping with optional title and body sections');
  }
  const keys = required ? ['family', 'size', 'fallback'] : ['family', 'size', 'fallback', 'fonts'];
  return Object.fromEntries(Object.entries(typeSizes).map(([name, bounds]) => {
    const options = Object.hasOwn(values, name) ? values[name] : {};
    if (!isObject(options) || Object.keys(options).some((key) => !keys.includes(key))) {
      throw invalid(`${name} must be a mapping with keys from ${keys.join(', ')}`);
    }
    if (required || Object.hasOwn(options, 'size')) validateSize(options.size, `${name}.size`, bounds, invalid);
    if ((required || Object.hasOwn(options, 'family')) &&
        (typeof options.family !== 'string' || !options.family.trim() || options.family !== options.family.trim())) {
      throw invalid(`${name}.family must be a non-empty font family name`);
    }
    if ((required || Object.hasOwn(options, 'fallback')) && !isPortable(options.fallback)) {
      throw invalid(`${name}.fallback must name a supported system or bundled font family`);
    }
    if (Object.hasOwn(options, 'fonts') && !Object.hasOwn(options, 'family')) {
      throw invalid(`${name}.family is required with ${name}.fonts`);
    }
    return [name, options];
  }));
}

function loadTypography(path, theme, legacy, asset) {
  const preset = typographyConfig(typographyDefaults, true);
  const values = typographyConfig(path);
  const invalid = (message) => new Error(`${path}: ${message}`);
  const families = new Map();
  function resolvePortable(family) {
    if (!families.has(family)) families.set(family, portableTypeface(family));
    return families.get(family);
  }
  const fallbacks = [];
  function resolveRole(name) {
    const options = values[name];
    const size = options.size ?? theme[`${name}_size`] ?? preset[name].size;
    const family = options.family ?? legacy?.family ?? preset[name].family;
    if (Object.hasOwn(options, 'fonts')) {
      const typeface = localTypeface(options.fonts, `${name}.fonts`, asset, invalid, ['.ttf', '.otf']);
      if (typeface.family !== family) throw invalid(`${name}.family must match the supplied font files (${typeface.family})`);
      return { size, typeface };
    }
    if (legacy?.family === family) return { size, typeface: legacy };
    if (isPortable(family)) return { size, typeface: resolvePortable(family) };
    const typeface = resolvePortable(options.fallback ?? preset[name].fallback);
    const pdfFamily = typeface.regular.font.familyName;
    fallbacks.push(`${name} font ${JSON.stringify(family)} is unavailable; using ${typeface.family}${pdfFamily === typeface.family ? '' : ` (${pdfFamily} in PDF)`}`);
    return { size, typeface };
  }
  const roles = { title: resolveRole('title'), body: resolveRole('body') };
  if (fallbacks.length) console.warn(`slide-gen: ${fallbacks.join('; ')}`);
  return roles;
}

export function loadTheme(brand) {
  const config = join(brand, 'theme.json');
  const brandEntry = lstatSync(brand, { throwIfNoEntry: false });
  if (brandEntry?.isSymbolicLink()) throw new Error(`${brand}: brand must not be a symlink`);
  if (brandEntry && !brandEntry.isDirectory()) throw new Error(`${brand}: expected a directory`);
  const invalid = (message) => new Error(`${config}: ${message}`);
  const values = readConfig(config, JSON.parse);
  if (!isObject(values) || Object.keys(values).some((key) => !themeKeys.includes(key))) {
    throw invalid(`expected a theme object with keys from ${[...themeKeys].sort().join(', ')}`);
  }
  const theme = { ...defaults, ...values };
  for (const key of ['background', 'foreground', 'accent']) {
    if (typeof theme[key] !== 'string' || !/^#[a-fA-F0-9]{6}$/.test(theme[key])) {
      throw invalid(`${key} must be a #RRGGBB color`);
    }
  }
  validateSize(theme.margin, 'margin', [32, 96], invalid);
  for (const [role, bounds] of Object.entries(typeSizes)) {
    const key = `${role}_size`;
    if (Object.hasOwn(values, key)) validateSize(theme[key], key, bounds, invalid);
  }
  if (typeof theme.footer !== 'string') throw invalid('footer must be a string');
  theme.footer = theme.footer.trim().replace(/\s+/g, ' ');

  function asset(key, value, invalid) {
    if (typeof value !== 'string' || !value || isAbsolute(value)) {
      throw invalid(`${key} must be a relative file inside brand/`);
    }
    const missing = () => invalid(`${key} must reference an existing file inside brand/`);
    let path;
    try {
      path = realpathSync(join(brand, value));
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw missing();
      throw error;
    }
    const rel = relative(realpathSync(brand), path);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !statSync(path).isFile()) {
      throw missing();
    }
    return path;
  }

  if (Object.hasOwn(values, 'logo')) {
    const path = asset('logo', values.logo, invalid);
    const data = readFileSync(path);
    let image;
    try {
      image = imageSize(data);
    } catch (error) {
      throw new Error(`${path}: use a valid PNG or JPEG logo (${error.message})`, { cause: error });
    }
    if (!['png', 'jpg'].includes(image.type) || !image.width || !image.height) {
      throw new Error(`${path}: use a valid PNG or JPEG logo`);
    }
    const scale = Math.min(116 / image.width, 44 / image.height);
    const w = image.width * scale;
    theme.logo = {
      data,
      mime: image.type === 'png' ? 'image/png' : 'image/jpeg',
      x: width - theme.margin - w,
      y: theme.margin,
      w,
      h: image.height * scale,
    };
  }

  const legacy = Object.hasOwn(values, 'fonts') ? localTypeface(values.fonts, 'fonts', asset, invalid) : undefined;
  return { ...theme, ...loadTypography(join(brand, 'typography.yaml'), theme, legacy, asset) };
}

export class SlideOverflow extends Error {}

function measure(text, font, size) {
  return font.layout(text).advanceWidth * size / font.unitsPerEm;
}

function wrap(text, font, size, availableWidth) {
  for (const char of new Set(text)) {
    const code = char.codePointAt(0);
    if (!font.hasGlyphForCodePoint(code)) {
      const hex = code.toString(16).toUpperCase().padStart(4, '0');
      throw new Error(`theme font has no glyph for ${JSON.stringify(char)} (U+${hex}); choose fonts that support this text`);
    }
  }
  // Leave room for font substitutions in PowerPoint and browsers.
  const fits = (line) => measure(line, font, size) <= availableWidth * 0.94;
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    const candidate = line ? `${line} ${word}` : word;
    if (fits(candidate)) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    if (fits(word)) {
      line = word;
    } else {
      line = '';
      for (const char of word) {
        if (line && !fits(line + char)) {
          lines.push(line);
          line = '';
        }
        line += char;
      }
    }
  }
  if (line) lines.push(line);
  return lines;
}

export function arrange(slide, theme, number = 1, total = 1) {
  const { margin, foreground, accent } = theme;
  const contentWidth = width - 2 * margin;
  const boxes = [];
  let y = margin;
  function add(text, x, w, { size, typeface }, color, bold = false) {
    const font = (bold ? typeface.bold : typeface.regular).font;
    const lines = wrap(text, font, size, w);
    const leading = size * 1.2;
    const h = lines.length * leading;
    if (y + h > height - margin) {
      throw new SlideOverflow('slide content is too tall; shorten it or split it into another slide');
    }
    boxes.push({ lines, x, y, w, h, size, leading, color, bold, typeface });
    return h;
  }
  const titleWidth = theme.logo ? contentWidth - 140 : contentWidth;
  y += add(slide.title, margin, titleWidth, theme.title, foreground, true) + 20;
  for (const block of slide.blocks) {
    let indent = 0;
    if (block.marker) {
      indent = Math.max(42, measure(block.marker, theme.body.typeface.regular.font, theme.body.size) + 18);
      add(block.marker, margin, indent, theme.body, accent);
    }
    y += add(block.text, margin + indent, contentWidth - indent, theme.body,
      block.heading ? accent : foreground, block.heading) + (block.marker ? 7 : 12);
  }

  function footer(text, x, w, message, right = false) {
    const { typeface } = theme.body;
    const lines = wrap(text, typeface.regular.font, 12, w);
    if (lines.length !== 1) throw new Error(message);
    boxes.push({ lines, x, y: height - margin / 2 - 8, w, h: 14.4, size: 12, leading: 14.4, color: foreground, right, typeface });
  }
  if (theme.footer) footer(theme.footer, margin, contentWidth - 100, 'theme footer must fit on one line');
  footer(`${number} / ${total}`, width - margin - 88, 88, 'the page number does not fit on one line', true);
  return boxes;
}

function dataUrl(data, mime) {
  return `data:${mime};base64,${data.toString('base64')}`;
}

function typefaceAliases(theme) {
  return new Map([...new Set([theme.title.typeface, theme.body.typeface])]
    .map((typeface, index) => [typeface, `SlideGen-${index + 1}`]));
}

export async function writePowerPoint(path, theme, slides) {
  const deck = new PptxGenJS();
  deck.defineLayout({ name: 'SlideGen', width: width / 72, height: height / 72 });
  deck.layout = 'SlideGen';
  const hex = (color) => color.slice(1).toUpperCase();
  for (const boxes of slides) {
    const slide = deck.addSlide();
    slide.background = { color: hex(theme.background) };
    slide.addShape(deck.ShapeType.rect, {
      x: 0, y: 0, w: 8 / 72, h: height / 72,
      fill: { color: hex(theme.accent) }, line: { transparency: 100 },
    });
    if (theme.logo) {
      const { data, mime, x, y, w, h } = theme.logo;
      slide.addImage({ data: dataUrl(data, mime), x: x / 72, y: y / 72, w: w / 72, h: h / 72 });
    }
    for (const box of boxes) {
      const runs = box.lines.map((text, index) => ({ text, options: { breakLine: index < box.lines.length - 1 } }));
      slide.addText(runs, {
        x: box.x / 72, y: box.y / 72, w: box.w / 72, h: box.h / 72,
        margin: 0, wrap: false, lineSpacing: box.leading, valign: 'top',
        align: box.right ? 'right' : 'left', fontFace: escapeMarkup(box.typeface.family),
        fontSize: box.size, bold: box.bold, color: hex(box.color),
      });
    }
  }
  await deck.writeFile({ fileName: path });
}

export async function writePdf(path, theme, slides) {
  const pdf = new PDFDocument({ autoFirstPage: false, size: [width, height], margin: 0 });
  const aliases = typefaceAliases(theme);
  for (const [typeface, alias] of aliases) {
    pdf.registerFont(`${alias}-regular`, typeface.regular.data);
    pdf.registerFont(`${alias}-bold`, typeface.bold.data);
  }
  for (const boxes of slides) {
    pdf.addPage();
    pdf.rect(0, 0, width, height).fill(theme.background);
    pdf.rect(0, 0, 8, height).fill(theme.accent);
    if (theme.logo) {
      const { data, x, y, w, h } = theme.logo;
      pdf.image(data, x, y, { width: w, height: h });
    }
    for (const box of boxes) {
      const alias = `${aliases.get(box.typeface)}-${box.bold ? 'bold' : 'regular'}`;
      pdf.fillColor(box.color).font(alias).fontSize(box.size);
      for (const [index, line] of box.lines.entries()) {
        const x = box.right ? box.x + box.w - pdf.widthOfString(line) : box.x;
        const y = box.y + box.size + index * box.leading;
        pdf.text(line, x, y, { lineBreak: false, baseline: 'alphabetic' });
      }
    }
  }
  pdf.end();
  await pipeline(pdf, createWriteStream(path));
}

function escapeMarkup(text) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return text.replace(/[&<>"']/g, (char) => entities[char]);
}

export function writeHtml(path, theme, slides) {
  const aliases = typefaceAliases(theme);
  const fonts = [...aliases].flatMap(([typeface, alias]) => typeface.systemStack ? [] :
    [[400, typeface.regular], [700, typeface.bold]].map(([weight, { data, openType }]) => {
      const url = dataUrl(data, openType ? 'font/otf' : 'font/ttf');
      return `@font-face{font-family:${alias};font-weight:${weight};src:url(${url}) format('${openType ? 'opentype' : 'truetype'}');}`;
    })).join('\n');
  const logo = theme.logo
    ? `<image x="${theme.logo.x}" y="${theme.logo.y}" width="${theme.logo.w}" height="${theme.logo.h}" href="${dataUrl(theme.logo.data, theme.logo.mime)}"/>`
    : '';
  const title = (boxes) => escapeMarkup(boxes[0].lines.join(' '));
  const pages = slides.map((boxes, index) => {
    const lines = boxes.flatMap((box) => box.lines.map((line, i) => {
      const x = box.right ? box.x + box.w : box.x;
      const y = box.y + box.size + i * box.leading;
      const anchor = box.right ? 'end' : 'start';
      const family = box.typeface.systemStack ?? aliases.get(box.typeface);
      return `<text x="${x.toFixed(2)}" y="${y.toFixed(2)}" fill="${box.color}" font-size="${box.size}" font-weight="${box.bold ? 700 : 400}" font-family="${family}" text-anchor="${anchor}">${escapeMarkup(line)}</text>`;
    }));
    return `<section aria-label="Slide ${index + 1}: ${title(boxes)}"${index ? ' hidden' : ''}>
<svg viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
<rect width="${width}" height="${height}" fill="${theme.background}"/>
<rect width="8" height="${height}" fill="${theme.accent}"/>
${logo}
${lines.join('\n')}
</svg></section>`;
  });

  writeFileSync(path, `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title(slides[0])}</title>
<style>
${fonts}
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; align-content: center;
       gap: 1rem; background: #101820; color: white; font: 1rem system-ui; }
main { width: min(96vw, 160vh); margin: auto; }
svg { display: block; width: 100%; }
nav { display: flex; justify-content: center; align-items: center; gap: 1rem; }
button { font: inherit; padding: 0.45rem 0.85rem; }
</style>
<main>${pages.join('\n')}</main>
<nav aria-label="Slide controls">
  <button type="button" id="prev" disabled>Previous</button>
  <span id="position" aria-live="polite">1 / ${slides.length}</span>
  <button type="button" id="next"${slides.length === 1 ? ' disabled' : ''}>Next</button>
</nav>
<script>
const slides = Array.from(document.querySelectorAll("main section"));
const previous = document.getElementById("prev");
const next = document.getElementById("next");
const position = document.getElementById("position");
let index = 0;
function show(target) {
  if (target < 0 || target >= slides.length || target === index) return;
  slides[index].hidden = true;
  slides[target].hidden = false;
  index = target;
  previous.disabled = index === 0;
  next.disabled = index === slides.length - 1;
  position.textContent = (index + 1) + " / " + slides.length;
  if (next.disabled && document.activeElement === next) previous.focus();
  if (previous.disabled && document.activeElement === previous) next.focus();
}
previous.addEventListener("click", () => show(index - 1));
next.addEventListener("click", () => show(index + 1));
document.addEventListener("keydown", (event) => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const targets = { ArrowLeft: index - 1, ArrowRight: index + 1,
                    Home: 0, End: slides.length - 1 };
  if (Object.hasOwn(targets, event.key)) {
    event.preventDefault();
    show(targets[event.key]);
  }
});
</script>
</html>
`);
}
