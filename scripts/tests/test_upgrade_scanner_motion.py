"""Synthetic two-page PDFs for the installed PNG movement oracle. No app or user files."""
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
import unittest

from PIL import Image, ImageDraw
from pypdf import PdfReader, PdfWriter, Transformation


scanner = runpy.run_path(str(Path(__file__).with_name("upgrade_scanner.py")))


class StampMotionTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name).resolve()
        self.reference = self.save("reference", 328)

    def save(self, name, x, *, top=792, width=472, duplicate=False):
        path = self.folder / f"{name}.pdf"
        pages = []
        for index, color in enumerate(((226, 30, 29), (25, 186, 29))):
            page = Image.new("RGB", (800, 1100), "white")
            draw = ImageDraw.Draw(page)
            draw.rectangle((80, 80, 300, 300), fill=color)
            if index or duplicate:
                draw.rectangle((x, top, x + width - 1, top + 188), fill=(175, 14, 195))
            pages.append(page)
        pages[0].save(path, save_all=True, append_images=pages[1:], resolution=200, quality=88)
        return path

    def test_one_step_after_add_and_switch(self):
        before = self.reference
        for name, left in (("Добавлено", 320), ("Переход", 312)):
            after = self.save(name, left)
            proof = scanner["stamp_motion"](before, after)
            self.assertTrue(proof["singleMove"])
            self.assertEqual(proof["deltaPx"], 8)
            self.assertEqual(proof["deltaX"], .01)
            self.assertAlmostEqual(proof["moved"]["xPt"], left / 800 * 288)
            self.assertAlmostEqual(proof["moved"]["topPt"], 285.12)
            before = after

    def test_no_step_unshifted_arrow_extra_step_and_single_pixel_errors(self):
        for left in (328, 326, 321, 319, 312):
            with self.subTest(left=left):
                result = self.save(f"wrong-{left}", left)
                self.assertFalse(scanner["stamp_motion"](self.reference, result)["singleMove"])

    def test_wrong_direction_vertical_move_or_resize(self):
        before = self.save("left", 312)
        for options in ({}, {"top": 800}, {"width": 462}):
            with self.subTest(options=options):
                result = self.save("invalid", 320, **options)
                reference = self.reference if options else before
                self.assertFalse(scanner["stamp_motion"](reference, result)["singleMove"])

    def test_identical_jpeg_with_changed_pdf_position_is_rejected(self):
        target = self.save("valid", 320)
        writer = PdfWriter(clone_from=PdfReader(target))
        writer.pages[1].add_transformation(Transformation().translate(2.88, 0))
        changed = self.folder / "transformed.pdf"
        writer.write(changed)
        with self.assertRaisesRegex(AssertionError, "transform"):
            scanner["stamp_motion"](self.reference, changed)

    def test_duplicate_on_other_page_fails(self):
        with self.assertRaisesRegex(ValueError, "second page only"):
            scanner["stamp_motion"](self.reference, self.save("duplicate", 320, duplicate=True))


if __name__ == "__main__":
    unittest.main()
