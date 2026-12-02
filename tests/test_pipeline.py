import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE
from pypdf import PdfReader

CLI = Path(__file__).resolve().parents[1] / "slidegen.py"
FILES = ("presentation.pptx", "presentation.html", "presentation.pdf")


class PipelineTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def write(self, name, text):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def cli(self, *args, status=0):
        result = subprocess.run(
            [sys.executable, str(CLI), *args], cwd=self.root, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, status, result.stdout + result.stderr)
        return result

    def snapshot(self, directory):
        return {p.relative_to(directory): p.read_bytes() for p in directory.rglob("*") if p.is_file()}

    def test_branded_edit_and_isolation(self):
        self.write("input/market/research/global/intro.md", "# Market update\n\nWe started the pilot.")
        self.write("input/market/research/global/results.txt", "The pilot finished successfully.")
        self.write("input/market/brand/guidelines.md", "# Internal guide\n\nReference, not content.")
        logo = self.root / "input/market/brand/logo.png"
        Image.new("RGBA", (80, 32), (240, 150, 90, 255)).save(logo)
        self.write("input/market/brand/theme.json", json.dumps({
            "background": "#123456", "accent": "#FFC46B", "foreground": "#F4F7FA",
            "footer": "Market Team", "logo": "logo.png",
        }))
        self.write("input/support/nested/summary.md", "# Support update\n\nIndependent deck.")
        self.cli("draft", "support")
        self.cli("export", "support")
        support = self.root / "output/support"
        baseline = self.snapshot(support)

        self.cli("draft", "market")
        out = self.root / "output/market"
        self.assertEqual(len(list((out / "slides").glob("*.md"))), 2)
        self.assertIn("The pilot finished", (out / "slides/0002.md").read_text())
        (out / "slides/0002.md").rename(out / "slides/10-results.md")
        (out / "slides/0001.md").unlink()
        edited = self.write(
            "output/market/slides/2-intro.md",
            "# Updated market review\n\n## Highlights\n\n- Edited **pilot** result: `15 < 17`.",
        )
        edited_bytes = edited.read_bytes()
        self.cli("export", "market")
        self.assertEqual(edited.read_bytes(), edited_bytes)
        self.assertEqual(self.snapshot(support), baseline)

        ppt = Presentation(out / FILES[0])
        self.assertEqual(len(ppt.slides), 2)
        editable = [shape.text for shape in ppt.slides[0].shapes if shape.has_text_frame]
        self.assertIn("Updated market review", editable)
        self.assertIn("Edited pilot result: 15 < 17.", editable)
        self.assertTrue(any(shape.shape_type == MSO_SHAPE_TYPE.PICTURE for shape in ppt.slides[0].shapes))
        self.assertEqual(str(ppt.slides[0].background.fill.fore_color.rgb), "123456")
        default = Presentation(support / FILES[0])
        self.assertEqual(str(default.slides[0].background.fill.fore_color.rgb), "F5F7FA")

        html = (out / FILES[1]).read_text(encoding="utf-8")
        self.assertIn("Updated market review", html)
        self.assertIn("Edited pilot result: 15 &lt; 17.", html)
        self.assertIn('fill="#123456"', html)
        self.assertIn("data:image/png;base64,", html)
        self.assertNotIn("Internal guide", html)
        self.assertNotIn("Market Team", (support / FILES[1]).read_text(encoding="utf-8"))

        pdf = PdfReader(out / FILES[2])
        self.assertEqual(len(pdf.pages), 2)
        self.assertIn("Edited pilot result: 15 < 17.", pdf.pages[0].extract_text())
        self.assertIn("The pilot finished successfully.", pdf.pages[1].extract_text())
        self.assertEqual((pdf.pages[0].mediabox.width, pdf.pages[0].mediabox.height), (960, 540))
        self.assertTrue(pdf.pages[0].images)
        rgb = next(operands for operands, operator in pdf.pages[0].get_contents().operations
                   if operator == b"rg")
        self.assertEqual([round(float(value) * 255) for value in rgb], [0x12, 0x34, 0x56])
        self.assertNotIn("Market Team", PdfReader(support / FILES[2]).pages[0].extract_text())

    def test_unknown_sources_are_reported_and_notes_are_drafted(self):
        self.write("input/demo/nested/workbook.xlsx", "placeholder for an unsupported workbook")
        run = self.cli("draft", "demo", "--inventory-only")
        self.assertIn("nested/workbook.xlsx.md", run.stderr)
        out = self.root / "output/demo"
        self.assertFalse((out / "slides").exists())
        run = self.cli("draft", "demo", status=1)
        self.assertIn("no draftable sources", run.stderr)
        self.write("input/demo/nested/workbook.xlsx.md", "# Workbook findings\n\nOne region qualified.")
        self.cli("draft", "demo")
        records = {record["path"]: record for record in json.loads((out / "inventory.json").read_text())}
        self.assertEqual(records["nested/workbook.xlsx"]["status"], "covered-by-notes")
        self.assertIn("One region qualified.", (out / "slides/0001.md").read_text())

    def test_failed_export_and_redraft_leave_existing_files_intact(self):
        self.write("input/demo/source.md", "# Launch\n\nShort summary.")
        self.cli("draft", "demo")
        self.cli("export", "demo")
        out = self.root / "output/demo"
        before = {name: (out / name).read_bytes() for name in FILES}
        edited = "# Launch\n\n" + "\n\n".join(f"New paragraph {number}." for number in range(24))
        slide = self.write("output/demo/slides/0001.md", edited)
        self.assertIn("already exists", self.cli("draft", "demo", status=1).stderr)
        self.assertIn("too tall", self.cli("export", "demo", status=1).stderr)
        self.assertEqual(slide.read_text(), edited)
        self.assertEqual({name: (out / name).read_bytes() for name in FILES}, before)

    def test_long_draft_spans_slides_and_keeps_source_order(self):
        text = "\n\n".join(f"Finding {number}." for number in range(1, 25))
        self.write("input/demo/deep/nested/summary.txt", text)
        self.cli("draft", "demo")
        self.cli("export", "demo")
        pages = PdfReader(self.root / "output/demo" / FILES[2]).pages
        self.assertGreater(len(pages), 1)
        combined = "\n".join(page.extract_text() for page in pages)
        positions = [combined.index(f"Finding {number}.") for number in range(1, 25)]
        self.assertEqual(positions, sorted(positions))

    def test_brand_asset_cannot_escape_case(self):
        self.write("input/demo/source.md", "# Source\n\nContent.")
        self.write("input/sibling/private.png", "outside the case")
        self.write("input/demo/brand/theme.json", '{"logo": "../../sibling/private.png"}')
        run = self.cli("draft", "demo", status=1)
        self.assertIn("inside brand/", run.stderr)
        self.assertFalse((self.root / "output/demo/slides").exists())
