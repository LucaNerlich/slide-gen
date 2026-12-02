import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { parseArgs, TextDecoder } from 'node:util';
import MarkdownIt from 'markdown-it';
import { arrange, loadTheme, SlideOverflow, writeHtml, writePdf, writePowerPoint } from './rendering.js';

const markdown = new MarkdownIt('commonmark', { html: false });
const decoder = new TextDecoder('utf-8', { fatal: true });
const sourceExtensions = new Set(['.md', '.markdown', '.txt']);
const slideName = /^([0-9]+)(?:-[A-Za-z0-9][A-Za-z0-9_-]*)?\.md$/;

function directory(path, create = false) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) throw new Error(`${path}: directories must not be symlinks`);
  if (!entry && create) mkdirSync(path);
  else if (!entry?.isDirectory()) throw new Error(`${path}: expected a directory`);
  return path;
}

function readText(path) {
  return decoder.decode(readFileSync(path)).replace(/\r\n?/g, '\n');
}

function markdownTree(text) {
  const stack = [[]];
  for (const token of markdown.parse(text, {})) {
    if (token.nesting === -1) {
      stack.pop();
    } else {
      const node = {
        type: token.type.replace(/_open$/, ''),
        token,
        children: token.children ?? [],
      };
      stack.at(-1).push(node);
      if (token.nesting === 1) stack.push(node.children);
    }
  }
  return stack[0];
}

function inline(node, source = false) {
  if (node.type === 'text' || node.type === 'code_inline') return node.content;
  if (node.type === 'softbreak' || node.type === 'hardbreak') return ' ';
  if (node.type === 'image' && !source) {
    throw new Error('inline images are not supported; configure a brand logo in theme.json');
  }
  return (node.children ?? []).map((child) => inline(child, source)).join('');
}

function normalize(text) {
  return text.trim().replace(/\s+/g, ' ');
}

function parseSlide(text) {
  const [first, ...nodes] = markdownTree(text);
  if (first?.type !== 'heading' || first.token.tag !== 'h1') {
    throw new Error('start the slide with a # Title');
  }
  const title = normalize(inline(first));
  if (!title) throw new Error('the slide title cannot be empty');
  const blocks = [];
  for (const node of nodes) {
    if (node.type === 'paragraph' || (node.type === 'heading' && node.token.tag === 'h2')) {
      blocks.push({ text: normalize(inline(node)), heading: node.type === 'heading' });
    } else if (node.type === 'bullet_list' || node.type === 'ordered_list') {
      const start = Number(node.token.attrGet('start') ?? 1);
      for (const [index, item] of node.children.entries()) {
        if (item.children.length !== 1 || item.children[0].type !== 'paragraph') {
          throw new Error('use one paragraph per list item and no nested lists');
        }
        const marker = node.type === 'ordered_list' ? `${start + index}.` : '\u2022';
        blocks.push({ text: normalize(inline(item.children[0])), marker });
      }
    } else {
      throw new Error(`unsupported slide block: ${node.type} (${node.token.tag})`);
    }
  }
  if (blocks.some((block) => !block.text)) throw new Error('slide body blocks cannot be empty');
  return { title, blocks };
}

function sourceSections(path, text) {
  const extension = extname(path);
  let title = normalize(basename(path, extension).replace(/[_-]+/g, ' ')) || basename(path);
  if (extension.toLowerCase() === '.txt') {
    return text.trim() ? [[title, text.split(/\n\s*\n/).map(normalize).filter(Boolean)]] : [];
  }

  const sections = [];
  let paragraphs = [];
  let explicitHeading = false;
  function collect(node) {
    if (node.type === 'heading') {
      const heading = normalize(inline(node, true));
      if (heading) {
        if (paragraphs.length || explicitHeading) sections.push([title, paragraphs]);
        title = heading;
        paragraphs = [];
        explicitHeading = true;
      }
    } else if (['paragraph', 'fence', 'code_block'].includes(node.type)) {
      const content = normalize(node.type === 'paragraph' ? inline(node, true) : node.token.content);
      if (content) paragraphs.push(content);
    } else {
      node.children.forEach(collect);
    }
  }
  markdownTree(text).forEach(collect);
  if (paragraphs.length || explicitHeading) sections.push([title, paragraphs]);
  return sections;
}

function* sourceEntries(root, prefix = '') {
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) yield* sourceEntries(root, name);
    else yield [name, entry];
  }
}

function inventory(root, out) {
  const records = new Map();
  const sources = [];
  const entries = new Map(sourceEntries(root));
  const names = [...entries.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  for (const name of names) {
    const entry = entries.get(name);
    if (entry.isSymbolicLink()) {
      records.set(name, { status: 'needs-notes', reason: 'symlink was not followed' });
    } else if (name === 'brand' || name.startsWith('brand/')) {
      records.set(name, { status: 'brand', reason: 'design reference, not slide content' });
    } else if (!entry.isFile() || !sourceExtensions.has(extname(name).toLowerCase())) {
      records.set(name, { status: 'needs-notes', reason: 'not a supported text source' });
    } else {
      let text;
      try {
        text = readText(join(root, name));
      } catch (error) {
        if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
        records.set(name, { status: 'needs-notes', reason: 'not valid UTF-8' });
        continue;
      }
      const sections = sourceSections(name, text);
      if (sections.length) {
        sources.push([name, sections]);
        records.set(name, { status: 'source' });
      } else {
        records.set(name, { status: 'empty', reason: 'no draftable text' });
      }
    }
  }

  for (const [name, record] of records) {
    if (record.status !== 'needs-notes') continue;
    record.notes = `${name}.md`;
    if (records.get(record.notes)?.status === 'source') {
      record.status = 'covered-by-notes';
    } else {
      console.error(`Review ${JSON.stringify(name)}: ${record.reason}; add notes at ${JSON.stringify(record.notes)}.`);
    }
  }
  const report = [...records].map(([path, record]) => ({ path, ...record }));
  const target = join(out, 'inventory.json');
  const temporary = mkdtempSync(join(out, '.slidegen-'));
  try {
    const path = join(temporary, 'inventory.json');
    writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
    renameSync(path, target);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  console.log(`Source inventory: ${target}`);
  return sources;
}

function* paragraphParts(paragraph) {
  let line = '';
  let length = 0;
  for (const word of paragraph.split(' ')) {
    const wordLength = [...word].length;
    if (line && length + 1 + wordLength > 150) {
      yield line;
      line = '';
      length = 0;
    }
    length += line ? 1 + wordLength : wordLength;
    line = line ? `${line} ${word}` : word;
  }
  if (line) yield line;
}

function draftSection(title, paragraphs, theme) {
  let blocks = [];
  const result = [];
  arrange({ title, blocks }, theme);
  for (const paragraph of paragraphs) {
    for (const text of paragraphParts(paragraph)) {
      const block = { text };
      try {
        arrange({ title, blocks: [...blocks, block] }, theme);
      } catch (error) {
        if (!(error instanceof SlideOverflow) || !blocks.length) throw error;
        result.push({ title, blocks });
        blocks = [];
        arrange({ title, blocks: [block] }, theme);
      }
      blocks.push(block);
    }
  }
  result.push({ title, blocks });
  return result;
}

function markdownText(text) {
  return text.replace(/[\\`*_[\]<>#&]/g, '\\$&')
    .replace(/^(?:[-+=~]|[0-9]+[.)])/, (match) => `${match.slice(0, -1)}\\${match.at(-1)}`);
}

function draft(root, out, inventoryOnly) {
  const sources = inventory(root, out);
  if (inventoryOnly) return;
  const target = join(out, 'slides');
  if (lstatSync(target, { throwIfNoEntry: false })) {
    throw new Error(`${target}: already exists; edit existing slides instead`);
  }
  const theme = loadTheme(join(root, 'brand'));
  const slides = sources.flatMap(([path, sections]) => sections.flatMap(([title, paragraphs]) => {
    try {
      return draftSection(title, paragraphs, theme);
    } catch (error) {
      throw new Error(`${join(root, path)} (${title}): ${error.message}`, { cause: error });
    }
  }));
  if (!slides.length) {
    throw new Error('no draftable sources; add UTF-8 text or companion notes listed in the inventory');
  }
  const temporary = mkdtempSync(join(out, '.slidegen-'));
  try {
    const staging = join(temporary, 'slides');
    mkdirSync(staging);
    for (const [index, { title, blocks }] of slides.entries()) {
      const text = [`# ${markdownText(title)}`, ...blocks.map((block) => markdownText(block.text))].join('\n\n');
      writeFileSync(join(staging, `${String(index + 1).padStart(4, '0')}.md`), `${text}\n`);
    }
    renameSync(staging, target);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  console.log(`Drafted ${slides.length} slide(s) in ${target}`);
}

async function exportDeck(root, out) {
  const theme = loadTheme(join(root, 'brand'));
  const source = directory(join(out, 'slides'));
  const paths = new Map();
  for (const name of readdirSync(source).filter((entry) => entry.endsWith('.md')).sort()) {
    const path = join(source, name);
    const match = slideName.exec(name);
    if (!match || BigInt(match[1]) < 1n) {
      throw new Error(`${path}: use a positive numeric slide filename such as 0001.md`);
    }
    if (!lstatSync(path).isFile()) throw new Error(`${path}: slides must be regular files`);
    const number = BigInt(match[1]);
    if (paths.has(number)) {
      throw new Error(`${path}: duplicate slide number (also used by ${basename(paths.get(number))})`);
    }
    paths.set(number, path);
  }
  if (!paths.size) throw new Error(`${source}: no Markdown slides; run draft or add numbered slides`);
  const numbers = [...paths.keys()].sort((a, b) => a < b ? -1 : 1);
  const slides = numbers.map((number, index) => {
    const path = paths.get(number);
    try {
      return arrange(parseSlide(readText(path)), theme, index + 1, paths.size);
    } catch (error) {
      throw new Error(`${path}: ${error.message}`, { cause: error });
    }
  });

  const writers = [['presentation.pptx', writePowerPoint], ['presentation.html', writeHtml], ['presentation.pdf', writePdf]];
  for (const [name] of writers) {
    const path = join(out, name);
    if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`${path}: export path is a directory`);
    }
  }
  const temporary = mkdtempSync(join(out, '.slidegen-'));
  try {
    for (const [name, write] of writers) await write(join(temporary, name), theme, slides);
    for (const [name] of writers) renameSync(join(temporary, name), join(out, name));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  console.log(`Exported ${slides.length} slide(s) to ${out}/presentation.{pptx,html,pdf}`);
}

const usage = `Draft and export one local Markdown slide deck.

Usage:
  node slidegen.js draft <case> [--inventory-only]
  node slidegen.js export <case>

The case is an immediate folder name under input/.`;

async function main([command, ...args]) {
  let values;
  let caseName;
  try {
    if (['-h', '--help'].includes(command)) {
      console.log(usage);
      return 0;
    }
    if (command !== 'draft' && command !== 'export') throw new Error('expected draft or export');
    const parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        ...(command === 'draft' && { 'inventory-only': { type: 'boolean' } }),
      },
    });
    values = parsed.values;
    if (values.help) {
      console.log(usage);
      return 0;
    }
    [caseName] = parsed.positionals;
    if (parsed.positionals.length !== 1) throw new Error('expected one case name');
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(caseName)) {
      throw new Error('case must use letters, digits, hyphens or underscores and start with a letter or digit');
    }
  } catch (error) {
    console.error(`slide-gen: ${error.message}\n\n${usage}`);
    return 2;
  }
  try {
    const root = directory(join(directory('input'), caseName));
    const out = directory(join(directory('output', true), caseName), true);
    if (command === 'draft') draft(root, out, values['inventory-only']);
    else await exportDeck(root, out);
    return 0;
  } catch (error) {
    console.error(`slide-gen: ${error.message}`);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
