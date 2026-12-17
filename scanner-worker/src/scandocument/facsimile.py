from __future__ import annotations

from PIL import Image, ImageChops, ImageOps

from scandocument.models import FacsimilePlacement


# Match the preview's brightness(255 / 239). Light paper becomes white,
# the neutral color for multiply. Keep the existing PNG alpha unchanged.
_INK_CURVE = [min(255, round(channel * 255 / 239)) for channel in range(256)]
_INK_TABLE = _INK_CURVE * 3 + list(range(256))


def apply_facsimile(page: Image.Image, placement: FacsimilePlacement) -> Image.Image:
    base = page.convert("RGB")
    with Image.open(placement.image_path) as source:
        stamp = ImageOps.exif_transpose(source).convert("RGBA")

    target_width = max(8, round(base.width * max(0.02, min(0.95, placement.width))))
    target_height = max(4, round(stamp.height * target_width / max(1, stamp.width)))
    if placement.region is not None:
        _, _, region_width, region_height = placement.region
        scale = min(1.0, base.width * region_width / target_width, base.height * region_height / target_height)
        target_width = max(1, round(target_width * scale))
        target_height = max(1, round(target_height * scale))
    stamp = stamp.resize((target_width, target_height), Image.Resampling.LANCZOS)
    if placement.remove_light_background:
        stamp = stamp.point(_INK_TABLE)
    if placement.opacity < 1:
        alpha = stamp.getchannel("A").point(lambda value: round(value * max(0.05, placement.opacity)))
        stamp.putalpha(alpha)
    left = round(base.width * max(0.0, min(1.0, placement.x)))
    top = round(base.height * max(0.0, min(1.0, placement.y)))
    if placement.rotation:
        original_width, original_height = stamp.size
        stamp = stamp.rotate(-placement.rotation, expand=True, resample=Image.Resampling.BICUBIC)
        # x/y identify the unrotated top-left corner in the UI. Compensating
        # for Pillow's expanded bounding box keeps the visual centre fixed and
        # matches CSS transform-origin: center center.
        left += round((original_width - stamp.width) / 2)
        top += round((original_height - stamp.height) / 2)
    if placement.region is not None:
        rx, ry, rw, rh = placement.region
        region_left = round(base.width * rx)
        region_top = round(base.height * ry)
        region_right = round(base.width * (rx + rw))
        region_bottom = round(base.height * (ry + rh))
        region_pixel_width = max(1, region_right - region_left)
        region_pixel_height = max(1, region_bottom - region_top)
        if stamp.width > region_pixel_width or stamp.height > region_pixel_height:
            scale = min(region_pixel_width / stamp.width, region_pixel_height / stamp.height)
            stamp = stamp.resize(
                (max(1, round(stamp.width * scale)), max(1, round(stamp.height * scale))),
                Image.Resampling.LANCZOS,
            )
        # Rotated geometry is clamped too, so no ink escapes the user-selected area.
        left = max(region_left, min(left, region_right - stamp.width))
        top = max(region_top, min(top, region_bottom - stamp.height))
    # Work only on the intersection. Rotation can shift the stamp outside
    # the page; transparent corners and the cropped origin must stay aligned.
    x0, y0 = max(0, left), max(0, top)
    x1, y1 = min(base.width, left + stamp.width), min(base.height, top + stamp.height)
    if x0 >= x1 or y0 >= y1:
        return base
    if (x1 - x0, y1 - y0) != stamp.size:
        stamp = stamp.crop((x0 - left, y0 - top, x1 - left, y1 - top))
    color = stamp.convert("RGB")
    if placement.remove_light_background:
        color = ImageChops.multiply(base.crop((x0, y0, x1, y1)), color)
    base.paste(color, (x0, y0), stamp.getchannel("A"))
    return base
