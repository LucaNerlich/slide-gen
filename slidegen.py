import argparse
import json
import re
import sys
import textwrap
from pathlib import Path
from tempfile import TemporaryDirectory

from markdown_it import MarkdownIt
from markdown_it.tree import SyntaxTreeNode

from rendering import (
    Block, Slide, SlideOverflow, Theme, arrange, load_theme,
    write_html, write_pdf, write_powerpoint,
)

MARKDOWN = MarkdownIt("commonmark", {"html": False})
TEXT_SUFFIXES = {".md", ".markdown", ".txt"}
SLIDE_NAME = re.compile(r"([0-9]+)(?:-[A-Za-z0-9][A-Za-z0-9_-]*)?\.md")


def directory(path: Path, *, create: bool = False) -> Path:
    if path.is_symlink():
        raise ValueError(f"{path}: directories must not be symlinks")
    if create:
        path.mkdir(exist_ok=True)
    if not path.is_dir():
        raise ValueError(f"{path}: expected a directory")
    return path


def inline(node: SyntaxTreeNode, *, source: bool = False) -> str:
    if node.type in {"text", "code_inline"}:
        return node.content
    if node.type in {"softbreak", "hardbreak"}:
        return " "
    if node.type == "image" and not source:
        raise ValueError("inline images are not supported; configure a brand logo in theme.json")
    return "".join(inline(child, source=source) for child in node.children)


def inline_block(node: SyntaxTreeNode) -> str:
    return " ".join(inline(node).split())


def parse_slide(text: str) -> Slide:
    nodes = SyntaxTreeNode(MARKDOWN.parse(text)).children
    if not nodes or nodes[0].type != "heading" or nodes[0].tag != "h1":
        raise ValueError("start the slide with a # Title")
    title = inline_block(nodes[0])
    if not title:
        raise ValueError("the slide title cannot be empty")
    blocks = []
    for node in nodes[1:]:
        if node.type == "paragraph" or (node.type == "heading" and node.tag == "h2"):
            blocks.append(Block(inline_block(node), heading=node.type == "heading"))
        elif node.type in {"bullet_list", "ordered_list"}:
            start = int(node.attrs.get("start", 1))
            for index, item in enumerate(node.children, start):
                if len(item.children) != 1 or item.children[0].type != "paragraph":
                    raise ValueError("use one paragraph per list item and no nested lists")
                marker = f"{index}." if node.type == "ordered_list" else "\u2022"
                blocks.append(Block(inline_block(item.children[0]), marker=marker))
        else:
            raise ValueError(f"unsupported slide block: {node.type} ({node.tag})")
    if any(not block.text for block in blocks):
        raise ValueError("slide body blocks cannot be empty")
    return Slide(title, tuple(blocks))


def source_sections(path: Path, text: str) -> list[tuple[str, list[str]]]:
    title = " ".join(re.sub(r"[_-]+", " ", path.stem).split()) or path.name
    if path.suffix.lower() == ".txt":
        paragraphs = [" ".join(part.split()) for part in re.split(r"\n\s*\n", text)]
        return [(title, [part for part in paragraphs if part])] if text.strip() else []

    sections = []
    paragraphs = []
    explicit_heading = False

    def collect(node: SyntaxTreeNode) -> None:
        nonlocal title, paragraphs, explicit_heading
        if node.type == "heading":
            heading = " ".join(inline(node, source=True).split())
            if heading:
                if paragraphs or explicit_heading:
                    sections.append((title, paragraphs))
                title, paragraphs, explicit_heading = heading, [], True
        elif node.type in {"paragraph", "fence", "code_block"}:
            content = inline(node, source=True) if node.type == "paragraph" else node.content
            if content.strip():
                paragraphs.append(" ".join(content.split()))
        else:
            for child in node.children:
                collect(child)

    collect(SyntaxTreeNode(MARKDOWN.parse(text)))
    if paragraphs or explicit_heading:
        sections.append((title, paragraphs))
    return sections


def inventory(root: Path, out: Path) -> list[tuple[Path, list[tuple[str, list[str]]]]]:
    records: dict[str, dict[str, str]] = {}
    sources = []
    for path in sorted(root.rglob("*"), key=lambda item: item.relative_to(root).as_posix()):
        rel = path.relative_to(root)
        name = rel.as_posix()
        if path.is_symlink():
            records[name] = {"status": "needs-notes", "reason": "symlink was not followed"}
        elif path.is_dir():
            continue
        elif rel.parts[0] == "brand":
            records[name] = {"status": "brand", "reason": "design reference, not slide content"}
        elif not path.is_file() or path.suffix.lower() not in TEXT_SUFFIXES:
            records[name] = {"status": "needs-notes", "reason": "not a supported text source"}
        else:
            try:
                text = path.read_text(encoding="utf-8-sig")
            except UnicodeDecodeError:
                records[name] = {"status": "needs-notes", "reason": "not valid UTF-8"}
                continue
            sections = source_sections(rel, text)
            if sections:
                sources.append((rel, sections))
                records[name] = {"status": "source"}
            else:
                records[name] = {"status": "empty", "reason": "no draftable text"}

    for name, record in records.items():
        if record["status"] == "needs-notes":
            notes = name + ".md"
            record["notes"] = notes
            if records.get(notes, {}).get("status") == "source":
                record["status"] = "covered-by-notes"
            else:
                print(f"Review {name!r}: {record['reason']}; add notes at {notes!r}.", file=sys.stderr)
    report = [{"path": name, **record} for name, record in records.items()]
    with TemporaryDirectory(dir=out) as temporary:
        path = Path(temporary) / "inventory.json"
        path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        path.replace(out / path.name)
    print(f"Source inventory: {out / 'inventory.json'}")
    return sources


def draft_section(title: str, paragraphs: list[str], theme: Theme) -> list[Slide]:
    blocks = []
    result = []
    arrange(Slide(title), theme)
    for paragraph in paragraphs:
        for part in textwrap.wrap(paragraph, width=150, break_long_words=False, break_on_hyphens=False):
            block = Block(part)
            try:
                arrange(Slide(title, (*blocks, block)), theme)
            except SlideOverflow:
                if not blocks:
                    raise
                result.append(Slide(title, tuple(blocks)))
                blocks = []
                arrange(Slide(title, (block,)), theme)
            blocks.append(block)
    result.append(Slide(title, tuple(blocks)))
    return result


def markdown_text(text: str) -> str:
    text = re.sub(r"([\\`*_\[\]<>#&])", r"\\\1", text)
    return re.sub(r"^([-+=~]|[0-9]+[.)])", lambda match: match[0][:-1] + "\\" + match[0][-1], text)


def draft(root: Path, out: Path, inventory_only: bool) -> None:
    sources = inventory(root, out)
    if inventory_only:
        return
    target = out / "slides"
    if target.exists() or target.is_symlink():
        raise ValueError(f"{target}: already exists; edit existing slides instead")
    theme = load_theme(root / "brand")
    slides = []
    for path, sections in sources:
        for title, paragraphs in sections:
            try:
                slides.extend(draft_section(title, paragraphs, theme))
            except ValueError as exc:
                raise ValueError(f"{root / path} ({title}): {exc}") from exc
    if not slides:
        raise ValueError("no draftable sources; add UTF-8 text or companion notes listed in the inventory")
    with TemporaryDirectory(dir=out) as temporary:
        staging = Path(temporary) / "slides"
        staging.mkdir()
        for index, slide in enumerate(slides, 1):
            title = f"# {markdown_text(slide.title)}"
            text = "\n\n".join([title, *(markdown_text(block.text) for block in slide.blocks)])
            (staging / f"{index:04}.md").write_text(text + "\n", encoding="utf-8")
        staging.rename(target)
    print(f"Drafted {len(slides)} slide(s) in {target}")


def export(root: Path, out: Path) -> None:
    theme = load_theme(root / "brand")
    source = directory(out / "slides")
    paths = {}
    for path in sorted(source.glob("*.md")):
        name = SLIDE_NAME.fullmatch(path.name)
        if not name or int(name[1]) < 1:
            raise ValueError(f"{path}: use a positive numeric slide filename such as 0001.md")
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"{path}: slides must be regular files")
        number = int(name[1])
        if number in paths:
            raise ValueError(f"{path}: duplicate slide number (also used by {paths[number].name})")
        paths[number] = path
    if not paths:
        raise ValueError(f"{source}: no Markdown slides; run draft or add numbered slides")

    slides = []
    for index, (_, path) in enumerate(sorted(paths.items()), 1):
        try:
            slide = parse_slide(path.read_text(encoding="utf-8-sig"))
            slides.append(arrange(slide, theme, index, len(paths)))
        except ValueError as exc:
            raise ValueError(f"{path}: {exc}") from exc

    writers = {"pptx": write_powerpoint, "html": write_html, "pdf": write_pdf}
    targets = {ext: out / f"presentation.{ext}" for ext in writers}
    for path in targets.values():
        if path.is_dir():
            raise ValueError(f"{path}: export path is a directory")
    with TemporaryDirectory(dir=out) as temporary:
        for ext, writer in writers.items():
            writer(Path(temporary) / targets[ext].name, theme, slides)
        for path in targets.values():
            (Path(temporary) / path.name).replace(path)
    print(f"Exported {len(slides)} slide(s) to {out}/presentation.{{pptx,html,pdf}}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Draft and export one local Markdown slide deck.")
    commands = parser.add_subparsers(dest="command", required=True)
    draft_command = commands.add_parser("draft", help="inventory sources and draft numbered Markdown slides")
    draft_command.add_argument("case", help="immediate folder name under input/")
    draft_command.add_argument("--inventory-only", action="store_true", help="list sources without creating slides")
    commands.add_parser("export", help="render editable PowerPoint, HTML and PDF from Markdown").add_argument(
        "case", help="immediate folder name under input/"
    )
    args = parser.parse_args(argv)
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", args.case):
        parser.error("case must use letters, digits, hyphens or underscores and start with a letter or digit")
    try:
        root = directory(directory(Path("input")) / args.case)
        out = directory(directory(Path("output"), create=True) / args.case, create=True)
        if args.command == "draft":
            draft(root, out, args.inventory_only)
        else:
            export(root, out)
    except (OSError, ValueError) as exc:
        print(f"slide-gen: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
