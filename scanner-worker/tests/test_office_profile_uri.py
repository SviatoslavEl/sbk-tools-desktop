from pathlib import PurePosixPath, PureWindowsPath

import pytest

from scandocument.office_engine import _office_profile_uri


@pytest.mark.parametrize(
    "profile,expected",
    [
        (PureWindowsPath(r"C:\Users\QA\office-profile"), "file:///C:/Users/QA/office-profile"),
        (PureWindowsPath(r"\\?\C:\Users\QA\office-profile"), "file:///C:/Users/QA/office-profile"),
        (
            PureWindowsPath(r"\\?\C:\Users\QA\Рабочая папка\office-profile"),
            "file:///C:/Users/QA/%D0%A0%D0%B0%D0%B1%D0%BE%D1%87%D0%B0%D1%8F%20"
            "%D0%BF%D0%B0%D0%BF%D0%BA%D0%B0/office-profile",
        ),
        (PureWindowsPath(r"\\server\share\office-profile"), "file://server/share/office-profile"),
        (PureWindowsPath(r"\\?\UNC\server\share\office-profile"), "file://server/share/office-profile"),
        (PureWindowsPath(r"\\?\unc\server\share\office-profile"), "file://server/share/office-profile"),
        (
            PureWindowsPath(r"\\?\UNC\server\Общая папка\office-profile"),
            "file://server/%D0%9E%D0%B1%D1%89%D0%B0%D1%8F%20%D0%BF%D0%B0%D0%BF%D0%BA%D0%B0/office-profile",
        ),
        (PurePosixPath("/private/tmp/office-profile"), "file:///private/tmp/office-profile"),
        (
            PurePosixPath("/private/tmp/QA профиль/office-profile"),
            "file:///private/tmp/QA%20%D0%BF%D1%80%D0%BE%D1%84%D0%B8%D0%BB%D1%8C/office-profile",
        ),
        (
            PureWindowsPath(r"\\?\C:\QA #100%\office-profile"),
            "file:///C:/QA%20%23100%25/office-profile",
        ),
    ],
)
def test_office_profile_uri_preserves_filesystem_path_and_encodes_uri(profile, expected):
    original = str(profile)
    assert _office_profile_uri(profile) == expected
    assert str(profile) == original


@pytest.mark.parametrize("profile", [PureWindowsPath("relative/profile"), PurePosixPath("relative/profile")])
def test_office_profile_uri_still_rejects_relative_profiles(profile):
    with pytest.raises(ValueError, match="relative"):
        _office_profile_uri(profile)


def test_deep_proposal_profiles_are_short_independent_and_cleaned(monkeypatch, tmp_path):
    from scandocument import office_engine

    cache = tmp_path / "Локальный кэш" / ("instance-" + "f" * 36)
    work = cache / "proposal-jobs" / ("a" * 36) / "office"
    work.mkdir(parents=True)
    source = work / "office-input.docx"
    source.write_bytes(b"synthetic")
    exe = tmp_path / "soffice"
    monkeypatch.setenv("SCANDOCUMENT_OFFICE_CACHE", str(cache))
    profiles = []

    def check(executable, job, sources, fmt, cancelled, profile):
        assert executable == exe and job == work and sources == [source] and fmt == "pdf"
        assert profile.is_dir() and profile.parent == cache and not list(profile.iterdir())
        assert len(str(profile)) < len(str(work / "office-profile")) - 50
        (profile / "settings").write_bytes(b"private")
        profiles.append(profile)
        if len(profiles) == 1:
            with pytest.raises(OSError, match="cancelled"):
                office_engine.run_office_conversion(exe, work, [source], "pdf")
            assert profile.is_dir() and not profiles[1].exists()
            return work / "office-output"
        raise OSError("cancelled")

    monkeypatch.setattr(office_engine, "_convert_in_profile", check)
    assert office_engine.run_office_conversion(exe, work, [source], "pdf") == work / "office-output"
    assert len(set(profiles)) == 2 and not any(p.exists() for p in profiles)
    assert source.read_bytes() == b"synthetic"


def test_invalid_profile_root_does_not_fall_back_to_shared_temp(monkeypatch, tmp_path):
    from scandocument import office_engine
    from scandocument.errors import DocxConversionError

    monkeypatch.setenv("SCANDOCUMENT_OFFICE_CACHE", "relative")
    with pytest.raises(DocxConversionError, match="профиля"):
        office_engine.run_office_conversion(tmp_path / "exe", tmp_path, [], "pdf")
    assert not list(tmp_path.iterdir())
