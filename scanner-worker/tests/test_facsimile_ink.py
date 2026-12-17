from pathlib import Path

import pytest
from PIL import Image, ImageChops

from scandocument.facsimile import apply_facsimile
from scandocument.models import FacsimilePlacement


@pytest.mark.parametrize("opacity", [1.0, 0.5])
def test_ink_preserves_type_paper_and_transparency(tmp_path: Path, opacity: float) -> None:
    sheet = Image.new("RGB", (100, 50), (225, 205, 190))
    sheet.putpixel((13, 5), (0, 0, 0))
    mark = Image.new("RGBA", (40, 20), (35, 70, 180, 255))
    mark.putpixel((4, 0), (239, 242, 255, 255))
    mark.putpixel((5, 0), (0, 0, 0, 0))
    mark.putpixel((6, 0), (0, 0, 0, 128))
    path = tmp_path / "test.png"
    mark.save(path)
    original = sheet.copy()
    result = apply_facsimile(sheet, FacsimilePlacement(
        path, x=.1, y=.1, width=.4, opacity=opacity, remove_light_background=True,
    ))
    assert result.getpixel((13, 5)) == (0, 0, 0)
    assert result.getpixel((14, 5)) == result.getpixel((15, 5)) == sheet.getpixel((14, 5))
    assert result.getpixel((16, 5)) == pytest.approx(tuple(v * (1 - 128 * opacity / 255) for v in (225, 205, 190)), abs=1)
    expected = tuple(p * (1 - opacity + opacity * c / 239) for p, c in zip((225, 205, 190), (35, 70, 180), strict=True))
    assert result.getpixel((10, 5)) == pytest.approx(expected, abs=1)
    assert ImageChops.difference(sheet, original).getbbox() is None


def test_preserve_original_background_when_requested(tmp_path: Path) -> None:
    path = tmp_path / "paper.png"
    Image.new("RGB", (20, 10), (255, 255, 255)).save(path)
    result = apply_facsimile(Image.new("RGB", (100, 50), "black"), FacsimilePlacement(
        path, x=0, y=0, width=.2, remove_light_background=False,
    ))
    assert result.getpixel((0, 0)) == (255, 255, 255)
    assert result.getpixel((20, 0)) == (0, 0, 0)


@pytest.mark.parametrize("position", [(0, 0), (.9, .82)])
def test_overlapping_rotated_ink_cannot_lighten_the_sheet(tmp_path: Path, position: tuple[float, float]) -> None:
    path = tmp_path / "mark.png"
    Image.new("RGB", (30, 50), (30, 80, 175)).save(path)
    placement = FacsimilePlacement(path, x=position[0], y=position[1], width=.3, rotation=38, remove_light_background=True)
    sheet = Image.new("RGB", (100, 100), (180, 180, 180))
    one = apply_facsimile(sheet, placement)
    two = apply_facsimile(one, placement)
    assert ImageChops.difference(one, two).getbbox()
    assert ImageChops.subtract(two, one).getbbox() is None
