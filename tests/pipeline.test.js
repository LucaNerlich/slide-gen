import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import JSZip from 'jszip';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';

const cli = fileURLToPath(new URL('../slidegen.js', import.meta.url));
const exports = ['presentation.pptx', 'presentation.html', 'presentation.pdf'];
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jA3sAAAAASUVORK5CYII=', 'base64');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'slide-gen-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write(name, data) {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data);
      return path;
    },
    run(args, status = 0) {
      const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
      if (result.error) throw result.error;
      assert.equal(result.status, status, result.stdout + result.stderr);
      return result;
    },
  };
}

function snapshot(path, files = readdirSync(path, { recursive: true })) {
  return Object.fromEntries(files.filter((file) => statSync(join(path, file)).isFile())
    .map((file) => [file, readFileSync(join(path, file))]));
}

async function pptSlides(path) {
  const zip = await JSZip.loadAsync(readFileSync(path));
  const files = zip.file(/^ppt\/slides\/slide\d+\.xml$/).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  return Promise.all(files.map(async (file) =>
    new JSDOM(await file.async('string'), { contentType: 'text/xml' }).window.document));
}

function pptBackground(slide) {
  const background = slide.getElementsByTagName('p:bg')[0];
  return background.getElementsByTagName('a:srgbClr')[0].getAttribute('val');
}

function pptText(slide) {
  return [...slide.getElementsByTagName('p:txBody')].map((shape) => {
    const first = (tag) => shape.getElementsByTagName(tag)[0];
    return {
      lines: [...shape.getElementsByTagName('a:t')].map((node) => node.textContent),
      family: first('a:latin').getAttribute('typeface'),
      size: Number(first('a:rPr').getAttribute('sz')) / 100,
      bold: first('a:rPr').getAttribute('b') === '1',
    };
  });
}

function bundledFont(name) {
  return readFileSync(new URL(import.meta.resolve(`dejavu-fonts-ttf/ttf/${name}.ttf`)));
}

async function readPdf(t, path) {
  const task = getDocument({ data: new Uint8Array(readFileSync(path)), fontExtraProperties: true });
  t.after(() => task.destroy());
  return task.promise;
}

async function extractText(page) {
  return (await page.getTextContent()).items.map((item) => item.str).join(' ');
}

async function pdfFonts(page) {
  const ops = await page.getOperatorList();
  return ops.fnArray.flatMap((op, index) => {
    if (op !== OPS.setFont) return [];
    const [id, size] = ops.argsArray[index];
    return [`${page.commonObjs.get(id).name.replace(/^[A-Z]{6}\+/, '')}/${size}`];
  });
}

test('exports edited Markdown in numeric order with case-specific branding and interactive HTML', async (t) => {
  const { root, write, run } = fixture(t);
  write('input/market/research/global/intro.md', '# Market update\n\nWe started the pilot.');
  write('input/market/research/global/results.txt', 'The pilot finished successfully.');
  write('input/market/brand/guidelines.md', '# Internal guide\n\nReference, not content.');
  write('input/market/brand/logo.png', png);
  const fonts = { regular: 'regular.ttf', bold: 'bold.ttf' };
  for (const [weight, face] of [['regular', 'DejaVuSans'], ['bold', 'DejaVuSans-Bold']]) {
    write(`input/market/brand/${fonts[weight]}`, bundledFont(face));
  }
  write('input/market/brand/theme.json', JSON.stringify({
    background: '#123456', accent: '#FFC46B', foreground: '#F4F7FA',
    footer: 'Market Team', logo: 'logo.png', fonts,
  }));
  write('input/support/nested/summary.md', '# Support update\n\nIndependent deck.');
  run(['draft', 'support']);
  run(['export', 'support']);
  const support = join(root, 'output/support');
  const baseline = snapshot(support);

  run(['draft', 'market']);
  const out = join(root, 'output/market');
  assert.deepEqual(readdirSync(join(out, 'slides')).sort(), ['0001.md', '0002.md']);
  assert.match(readFileSync(join(out, 'slides/0002.md'), 'utf8'), /The pilot finished/);
  renameSync(join(out, 'slides/0002.md'), join(out, 'slides/10-results.md'));
  unlinkSync(join(out, 'slides/0001.md'));
  const edited = write('output/market/slides/2-intro.md',
    '# Updated market review\n\n## Highlights\n\n- Edited **pilot** result: `15 < 17`.\n\n3. Numbered item.');
  const original = readFileSync(edited);
  run(['export', 'market']);
  assert.deepEqual(readFileSync(edited), original);
  assert.deepEqual(snapshot(support), baseline);

  const slides = await pptSlides(join(out, exports[0]));
  assert.equal(slides.length, 2);
  const [first, second] = slides;
  const editable = [...first.getElementsByTagName('p:txBody')].flatMap((shape) =>
    [...shape.getElementsByTagName('a:t')].map((node) => node.textContent));
  assert.ok(editable.includes('Updated market review'));
  assert.ok(editable.includes('Edited pilot result: 15 < 17.'));
  assert.ok(editable.includes('3.'));
  assert.match(second.documentElement.textContent, /The pilot finished successfully\./);
  assert.equal(first.getElementsByTagName('p:pic').length, 1);
  assert.equal(pptBackground(first), '123456');
  assert.equal(first.getElementsByTagName('a:latin')[0].getAttribute('typeface'), 'DejaVu Sans');
  assert.deepEqual(pptText(first).slice(0, 2).map(({ family, size }) => [family, size]), [
    ['DejaVu Sans', 44], ['DejaVu Sans', 25],
  ]);
  const [defaultSlide] = await pptSlides(join(support, exports[0]));
  assert.equal(pptBackground(defaultSlide), 'F5F7FA');
  assert.equal(pptText(defaultSlide)[0].family, 'Arial');

  const html = readFileSync(join(out, exports[1]), 'utf8');
  assert.match(html, /Edited pilot result: 15 &lt; 17\./);
  assert.match(html, /fill="#123456"/);
  assert.match(html, /data:image\/png;base64,/);
  assert.match(html, /data:font\/ttf;base64,/);
  assert.doesNotMatch(html, /Internal guide/);
  assert.doesNotMatch(readFileSync(join(support, exports[1]), 'utf8'), /Market Team/);

  const { window } = new JSDOM(html, { runScripts: 'dangerously' });
  t.after(() => window.close());
  const { document } = window;
  const [firstPage, secondPage] = document.querySelectorAll('main section');
  const previous = document.getElementById('prev');
  const next = document.getElementById('next');
  const position = document.getElementById('position');
  assert.equal(previous.disabled, true);
  assert.equal(secondPage.hidden, true);
  next.focus();
  next.click();
  assert.equal(firstPage.hidden, true);
  assert.equal(secondPage.hidden, false);
  assert.equal(next.disabled, true);
  assert.equal(position.textContent, '2 / 2');
  assert.equal(document.activeElement, previous);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Home' }));
  assert.equal(firstPage.hidden, false);
  assert.equal(position.textContent, '1 / 2');
  assert.equal(document.activeElement, next);

  const pdf = await readPdf(t, join(out, exports[2]));
  assert.equal(pdf.numPages, 2);
  const pdfFirst = await pdf.getPage(1);
  assert.deepEqual(pdfFirst.view, [0, 0, 960, 540]);
  assert.match(await extractText(pdfFirst), /Edited pilot result: 15 < 17\./);
  assert.match(await extractText(await pdf.getPage(2)), /The pilot finished successfully\./);
  const ops = await pdfFirst.getOperatorList();
  assert.ok(ops.fnArray.some((op) => [OPS.paintImageXObject, OPS.paintInlineImageXObject].includes(op)));
  assert.deepEqual(ops.argsArray[ops.fnArray.indexOf(OPS.setFillRGBColor)], ['#123456']);
  const defaultPdf = await readPdf(t, join(support, exports[2]));
  assert.doesNotMatch(await extractText(await defaultPdf.getPage(1)), /Market Team/);
});

test('typography roles affect wrapping, embedded fonts, and editable text across all exports', async (t) => {
  const { root, write, run } = fixture(t);
  const brand = 'input/demo/brand';
  write(`${brand}/theme.json`, '{"title_size": 32, "body_size": 30}');
  write(`${brand}/assets/body.ttf`, bundledFont('DejaVuSerif'));
  write(`${brand}/assets/body-bold.ttf`, bundledFont('DejaVuSerif-Bold'));
  const config = `${brand}/typography.yaml`;
  write(config, `title:
  family: DejaVu Sans Mono
  size: 48
  fallback: Times New Roman
body:
  family: DejaVu Serif
  size: 20
  fonts:
    regular: assets/body.ttf
    bold: assets/body-bold.ttf
`);
  const title = 'W'.repeat(24);
  const markdown = `# ${title}\n\n## Subheading\n\n- Body copy`;
  const source = write('output/demo/slides/0001.md', markdown);
  const out = join(root, 'output/demo');
  assert.equal(run(['export', 'demo']).stderr, '');
  const [slide] = await pptSlides(join(out, exports[0]));
  assert.deepEqual(pptText(slide), [
    { lines: [title], family: 'DejaVu Sans Mono', size: 48, bold: true },
    { lines: ['Subheading'], family: 'DejaVu Serif', size: 20, bold: true },
    { lines: ['\u2022'], family: 'DejaVu Serif', size: 20, bold: false },
    { lines: ['Body copy'], family: 'DejaVu Serif', size: 20, bold: false },
    { lines: ['1 / 1'], family: 'DejaVu Serif', size: 12, bold: false },
  ]);

  const html = readFileSync(join(out, exports[1]), 'utf8');
  const { window } = new JSDOM(html);
  t.after(() => window.close());
  const nodes = [...window.document.querySelectorAll('svg text')];
  assert.deepEqual(nodes.map((node) => node.textContent), [title, 'Subheading', '\u2022', 'Body copy', '1 / 1']);
  assert.deepEqual(nodes.map((node) => node.getAttribute('font-size')), ['48', '20', '20', '20', '12']);
  const [titleFamily, bodyFamily] = nodes.map((node) => node.getAttribute('font-family'));
  assert.ok(titleFamily && bodyFamily && titleFamily !== bodyFamily);
  assert.ok(nodes.slice(1).every((node) => node.getAttribute('font-family') === bodyFamily));
  const embedded = new Map([...html.matchAll(/font-family:(SlideGen-\d+);font-weight:(\d+);src:url\(data:font\/ttf;base64,([A-Za-z0-9+/=]+)\)/g)]
    .map(([, family, weight, base64]) => [`${family}/${weight}`, Buffer.from(base64, 'base64')]));
  assert.deepEqual(embedded.get(`${titleFamily}/700`), bundledFont('DejaVuSansMono-Bold'));
  assert.deepEqual(embedded.get(`${bodyFamily}/700`), bundledFont('DejaVuSerif-Bold'));
  assert.deepEqual(embedded.get(`${bodyFamily}/400`), bundledFont('DejaVuSerif'));

  const pdf = await readPdf(t, join(out, exports[2]));
  const page = await pdf.getPage(1);
  const faces = await pdfFonts(page);
  for (const expected of ['DejaVuSansMono-Bold/48', 'DejaVuSerif-Bold/20', 'DejaVuSerif/20', 'DejaVuSerif/12']) {
    assert.ok(faces.includes(expected), faces.join(', '));
  }
  assert.match(await extractText(page), /Subheading.*Body copy/);

  write(config, 'title:\n  family: DejaVu Sans\n  size: 48\n');
  run(['export', 'demo']);
  const [wider] = await pptSlides(join(out, exports[0]));
  const [wrapped, inherited] = pptText(wider);
  assert.ok(wrapped.lines.length > 1, 'The same title at the same size wraps in the wider font');
  assert.equal(wrapped.lines.join(''), title);
  assert.deepEqual(inherited, { lines: ['Subheading'], family: 'Arial', size: 30, bold: true });
  assert.equal(readFileSync(source, 'utf8'), markdown);
});

test('default typography uses separate portable fallbacks when Adobe Clean is unavailable', async (t) => {
  const { root, write, run } = fixture(t);
  write('input/demo/source.md', '# Title\n\nBody');
  run(['draft', 'demo']);
  const out = join(root, 'output/demo');
  const { stderr } = run(['export', 'demo']);
  assert.match(stderr, /title font "Adobe Clean" is unavailable; using Arial \(DejaVu Sans in PDF\)/);
  assert.match(stderr, /body font "Adobe Clean" is unavailable; using Arial \(DejaVu Sans in PDF\)/);
  const [base] = await pptSlides(join(out, exports[0]));
  assert.deepEqual(pptText(base).slice(0, 2).map(({ family, size, bold }) => [family, size, bold]), [
    ['Arial', 44, true], ['Arial', 25, false],
  ]);
  const basePdf = await readPdf(t, join(out, exports[2]));
  assert.deepEqual((await pdfFonts(await basePdf.getPage(1))).slice(0, 2), ['DejaVuSans-Bold/44', 'DejaVuSans/25']);
  assert.match(readFileSync(join(out, exports[1]), 'utf8'), /font-family="'Arial', sans-serif"/);

  write('input/demo/brand/typography.yaml', [
    'title:', '  fallback: Times New Roman',
    'body:', '  family: Local Body Sans', '  fallback: Courier New', '  size: 22', '',
  ].join('\n'));
  const fallback = run(['export', 'demo']);
  assert.match(fallback.stderr, /title font "Adobe Clean" is unavailable; using Times New Roman \(DejaVu Serif in PDF\)/);
  assert.match(fallback.stderr, /body font "Local Body Sans" is unavailable; using Courier New \(DejaVu Sans Mono in PDF\)/);
  const [overridden] = await pptSlides(join(out, exports[0]));
  assert.deepEqual(pptText(overridden).slice(0, 2).map(({ family, size }) => [family, size]), [
    ['Times New Roman', 44], ['Courier New', 22],
  ]);
  const html = readFileSync(join(out, exports[1]), 'utf8');
  assert.match(html, /font-family="'Times New Roman', serif"/);
  assert.match(html, /font-family="'Courier New', monospace"/);
  const pdf = await readPdf(t, join(out, exports[2]));
  assert.deepEqual((await pdfFonts(await pdf.getPage(1))).slice(0, 2), ['DejaVuSerif-Bold/44', 'DejaVuSansMono/22']);
});

test('a size-only or family-only typography override inherits the rest of the legacy theme', async (t) => {
  const { root, write, run } = fixture(t);
  const brand = 'input/demo/brand';
  write(`${brand}/theme.json`, '{"title_size": 32, "body_size": 21, "fonts":{"regular":"Regular.ttf","bold":"Bold.ttf"}}');
  write(`${brand}/Regular.ttf`, bundledFont('DejaVuSans'));
  write(`${brand}/Bold.ttf`, bundledFont('DejaVuSans-Bold'));
  write(`${brand}/typography.yaml`, 'title:\n  family: DejaVu Serif\nbody:\n  size: 26\n');
  write('output/demo/slides/0001.md', '# Title\n\nBody');
  run(['export', 'demo']);
  const [slide] = await pptSlides(join(root, 'output/demo', exports[0]));
  assert.deepEqual(pptText(slide).slice(0, 2).map(({ family, size }) => [family, size]), [
    ['DejaVu Serif', 32], ['DejaVu Sans', 26],
  ]);
});

test('invalid typography fails before changing existing exports', (t) => {
  const { root, write, run } = fixture(t);
  const brand = 'input/demo/brand';
  write(`${brand}/Regular.ttf`, bundledFont('DejaVuSans'));
  write(`${brand}/Bold.ttf`, bundledFont('DejaVuSans-Bold'));
  write(`${brand}/invalid.ttf`, 'not a font');
  write('input/sibling/font.ttf', bundledFont('DejaVuSans'));
  symlinkSync('../../sibling/font.ttf', join(root, brand, 'alias.ttf'), 'file');
  write('output/demo/slides/0001.md', '# Title\n\nBody');
  run(['export', 'demo']);
  const out = join(root, 'output/demo');
  const before = snapshot(out, exports);
  const checks = [
    ['title: [\n', /flow sequence/i],
    ['title:\n  family: DejaVu Sans\n  family: DejaVu Serif\n', /keys must be unique/i],
    ['title: &type { size: 42 }\nbody: *type\n', /alias/i],
    ['title: { size: "42" }\n', /title\.size must be an integer/],
    ['body: { size: 37 }\n', /body\.size must be an integer between 16 and 36/],
    ['body: { fallback: Unknown System Font }\n', /body\.fallback must name a supported system or bundled font family/],
    ['title: { family: Demo, fonts: { regular: missing.ttf, bold: Bold.ttf } }\n', /title\.fonts\.regular must reference an existing file inside brand/],
    ['title: { family: Demo, fonts: { regular: alias.ttf, bold: Bold.ttf } }\n', /title\.fonts\.regular must reference an existing file inside brand/],
    ['title: { family: Demo, fonts: { regular: invalid.ttf, bold: Bold.ttf } }\n', /title\.fonts\.regular: .*Unknown font format/],
    ['title: { family: Demo, fonts: { regular: Regular.ttf, bold: Bold.ttf } }\n', /title\.family must match the supplied font files \(DejaVu Sans\)/],
  ];
  for (const [yaml, message] of checks) {
    write(`${brand}/typography.yaml`, yaml);
    const { stderr } = run(['export', 'demo'], 1);
    assert.match(stderr, /brand[/\\]typography\.yaml:/);
    assert.match(stderr, message);
  }
  assert.deepEqual(snapshot(out, exports), before);
});

test('inventory reports unsupported sources and drafts their adjacent notes', (t) => {
  const { root, write, run } = fixture(t);
  write('input/demo/nested/workbook.xlsx', 'placeholder for an unsupported workbook');
  write('input/demo/nested/invalid.md', Buffer.from([0xff, 0xfe, 0x00]));
  write('input/sibling/private.md', '# Not part of this case');
  symlinkSync('../../sibling/private.md', join(root, 'input/demo/nested/private.md'), 'file');
  const result = run(['draft', 'demo', '--inventory-only']);
  assert.match(result.stderr, /nested\/workbook\.xlsx\.md/);
  assert.match(result.stderr, /not valid UTF-8/);
  assert.match(result.stderr, /symlink was not followed/);
  const out = join(root, 'output/demo');
  assert.equal(existsSync(join(out, 'slides')), false);
  assert.match(run(['draft', 'demo'], 1).stderr, /no draftable sources/);

  write('input/demo/nested/workbook.xlsx.md', '# Workbook findings\n\nOne region qualified.');
  run(['draft', 'demo']);
  const records = JSON.parse(readFileSync(join(out, 'inventory.json'), 'utf8'));
  assert.equal(records.find(({ path }) => path === 'nested/workbook.xlsx').status, 'covered-by-notes');
  assert.match(readFileSync(join(out, 'slides/0001.md'), 'utf8'), /One region qualified\./);
});

test('failed export and redraft leave existing Markdown and exports intact', (t) => {
  const { root, write, run } = fixture(t);
  write('input/demo/source.md', '# Launch\n\nShort summary.');
  run(['draft', 'demo']);
  run(['export', 'demo']);
  const out = join(root, 'output/demo');
  const before = snapshot(out, exports);
  const edited = `# Launch\n\n${Array.from({ length: 24 }, (_, i) => `New paragraph ${i}.`).join('\n\n')}`;
  const slide = write('output/demo/slides/0001.md', edited);
  assert.match(run(['draft', 'demo'], 1).stderr, /already exists/);
  assert.match(run(['export', 'demo'], 1).stderr, /too tall/);
  assert.equal(readFileSync(slide, 'utf8'), edited);
  assert.deepEqual(snapshot(out, exports), before);

  write('output/demo/slides/1-duplicate.md', '# Duplicate');
  assert.match(run(['export', 'demo'], 1).stderr, /duplicate slide number/);
  assert.deepEqual(snapshot(out, exports), before);
});

test('a long draft spans slides without changing source order', async (t) => {
  const { root, write, run } = fixture(t);
  const findings = Array.from({ length: 24 }, (_, i) => `Finding ${i + 1}.`);
  write('input/demo/deep/nested/summary.txt', `\uFEFF${findings.join('\r\n\r\n')}`);
  run(['draft', 'demo']);
  run(['export', 'demo']);
  const pdf = await readPdf(t, join(root, 'output/demo/presentation.pdf'));
  assert.ok(pdf.numPages > 1);
  const pages = await Promise.all(Array.from({ length: pdf.numPages }, (_, i) => pdf.getPage(i + 1)));
  const text = (await Promise.all(pages.map(extractText))).join(' ');
  assert.deepEqual(text.match(/Finding \d+\./g), findings);
});

test('a brand asset cannot escape its case even through a symlink', (t) => {
  const { root, write, run } = fixture(t);
  write('input/demo/source.md', '# Source\n\nContent.');
  write('input/sibling/private.png', png);
  write('input/demo/brand/theme.json', '{"logo": "../../sibling/private.png"}');
  assert.match(run(['draft', 'demo'], 1).stderr, /inside brand\//);
  const alias = join(root, 'input/demo/brand/alias.png');
  symlinkSync('../../sibling/private.png', alias, 'file');
  write('input/demo/brand/theme.json', '{"logo": "alias.png"}');
  assert.match(run(['draft', 'demo'], 1).stderr, /inside brand\//);
  assert.equal(existsSync(join(root, 'output/demo/slides')), false);
});
