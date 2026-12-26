"""Instrument only a disposable copy of the real NSIS template for Windows CI."""
from __future__ import annotations

from pathlib import Path
import re
import struct
import sys


def require_gui(image: bytes, name: str) -> None:
    # PE32 and PE32+ share this offset in the optional header.
    if image[:2] != b"MZ" or len(image) < 64:
        raise ValueError(f"{name}: missing DOS header")
    pe = struct.unpack_from("<I", image, 0x3C)[0]
    optional = pe + 24
    if image[pe:pe + 4] != b"PE\0\0" or optional + 70 > len(image):
        raise ValueError(f"{name}: missing PE header")
    if struct.unpack_from("<H", image, optional)[0] not in (0x10B, 0x20B):
        raise ValueError(f"{name}: missing PE optional header")
    subsystem = struct.unpack_from("<H", image, optional + 68)[0]
    if subsystem != 2:
        raise ValueError(f"{name}: expected GUI subsystem 2, got {subsystem}")


def instrument(template: str) -> str:
    # Skip pages requiring user input. Leave MUI_PAGE_INSTFILES and all install
    # commands intact so the real MUI control runs outside silent mode.
    template = template.replace(
        'OutFile "SBK-Tools-Fast-Setup.exe"',
        'OutFile "progress-probe.exe"\nAutoCloseWindow true',
    )
    if 'OutFile "progress-probe.exe"' not in template:
        raise ValueError("Missing test output path")
    template = re.sub(
        r"(?m)^!insertmacro MUI_PAGE_(?:WELCOME|LICENSE|DIRECTORY|COMPONENTS|FINISH)\b",
        r"!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipProbePage\n\g<0>",
        template,
    )
    # Sample the actual Win32 control (GWL_STYLE, PBS_MARQUEE) at each stage.
    # No screenshot, desktop focus, keyboard input or timing guess is needed.
    template, count = re.subn(
        r'(?m)^  DetailPrint "[1-4] из 4\.[^"\n]*"',
        r"\g<0>\n  Call ProbeProgressStyle",
        template,
    )
    if count != 4:
        raise ValueError(f"Expected four visible install stages, got {count}")
    return template + r"""
Function SkipProbePage
  Abort
FunctionEnd

Function ProbeProgressStyle
  Push $8
  Push $9
  System::Call 'user32::GetWindowLongW(p $mui.InstFilesPage.ProgressBar, i -16) i.r8'
  IntOp $8 $8 & 0x08
  FileOpen $9 "$TEMP\progress-styles.txt" a
  FileSeek $9 0 END
  FileWrite $9 "$8$\r$\n"
  FileClose $9
  Pop $9
  Pop $8
FunctionEnd
"""


def main(stage: Path) -> None:
    installer = (stage / "SBK-Tools-Fast-Setup.exe").read_bytes()
    helper = (stage / "sbk-installed-extractor.exe").read_bytes()
    require_gui(installer, "NSIS installer")
    require_gui(helper, "installed extractor")
    if helper not in installer:
        raise ValueError("The tested extractor is not embedded in the fixture installer")
    template = (stage / "windows-installed.nsi").read_text(encoding="utf-8")
    (stage / "progress-probe.nsi").write_text(instrument(template), encoding="utf-8")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
