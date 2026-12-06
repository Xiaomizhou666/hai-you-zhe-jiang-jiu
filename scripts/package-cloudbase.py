"""Build the CloudBase HTTP function ZIP with Python and FFmpeg (libx264)."""

import argparse
import hashlib
import os
import shutil
import stat
import struct
import subprocess
import tempfile
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
OUTPUT = ROOT / "outputs/cloudbase-release/hai-you-zhe-jiang-jiu-http.zip"
MEDIA_CACHE = ROOT / "work/cloudbase-media"
MEDIA_LIMIT = 5_000_000
VIDEOS = (
    "outputs/four-act-film/four-acts-landscape.mp4",
    "outputs/four-act-film/four-acts-portrait.mp4",
)
FILES = (
    "package.json",
    "server.mjs",
    "scripts/start.mjs",
    "src/experience.mjs",
    "src/retrieval.mjs",
    "src/sessions.mjs",
    "src/zhihu.mjs",
    "public/app.js",
    "public/experience.html",
    "public/favicon.svg",
    "public/home.css",
    "public/home.js",
    "public/index.html",
    "public/liukanshan-search-still.png",
    "public/liukanshan-search.svg",
    "public/style.css",
    *VIDEOS,
    "outputs/homepage-b-preview/media/desktop.jpg",
    "outputs/homepage-b-preview/media/mobile.jpg",
)

BOOTSTRAP = b"""#!/bin/bash
set -eu
cd "$(dirname "$0")"
export HOST=0.0.0.0 PORT=9000 NODE_ENV=production
exec /var/lang/node24/bin/node scripts/start.mjs
"""


def runtime_files():
    return tuple(name for name in FILES if name not in VIDEOS or os.path.lexists(ROOT / name))


def remove_missing_videos(stage, files):
    for name in VIDEOS:
        if name not in files:
            target = stage / name
            if target.resolve() != target:
                raise ValueError(f"Unexpected linked media path: {name}")
            target.unlink(missing_ok=True)


def web_video(path):
    if not path.is_file() or path.resolve() != path or not 0 < path.stat().st_size < MEDIA_LIMIT:
        return False
    # A fast-start MP4 stores its playback index before its media. Walking the
    # top-level box lengths also catches incomplete or unrelated cache files.
    size = path.stat().st_size
    boxes = []
    with path.open("rb") as stream:
        while stream.tell() < size:
            header = stream.read(8)
            if len(header) != 8:
                return False
            length, kind = struct.unpack(">I4s", header)
            if length < 8 or stream.tell() + length - 8 > size:
                return False
            boxes.append(kind)
            stream.seek(length - 8, os.SEEK_CUR)
    return boxes[:1] == [b"ftyp"] and b"moov" in boxes and b"mdat" in boxes and boxes.index(b"moov") < boxes.index(b"mdat")


def optimize_video(source):
    ffmpeg = shutil.which("ffmpeg") or next(
        (ROOT / ".tools/tomato-video-runtime/imageio_ffmpeg/binaries").glob("ffmpeg*.exe"), None)
    if not ffmpeg:
        raise RuntimeError("CloudBase media packaging requires FFmpeg with libx264.")
    # Keep the resolution, frame timing, and original AAC packets. Two-pass
    # encoding distributes the HTTP response byte budget over all four scenes.
    encoding = ["-c:v", "libx264", "-preset", "medium", "-b:v", "910k", "-pix_fmt", "yuv420p",
                "-threads", "4"]
    version = subprocess.check_output([ffmpeg, "-version"]).splitlines()[0]
    digest = hashlib.sha256(source.read_bytes() + version + repr(encoding).encode()).hexdigest()[:16]
    MEDIA_CACHE.mkdir(parents=True, exist_ok=True)
    cached = MEDIA_CACHE / f"{source.stem}-{digest}.mp4"
    if web_video(cached):
        return cached
    with tempfile.NamedTemporaryFile(dir=MEDIA_CACHE, suffix=".mp4", delete=False) as temp:
        encoded = Path(temp.name)
    stats_prefix = encoded.name + ".stats"
    try:
        command = [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", source,
                   "-map", "0:v:0", *encoding, "-passlogfile", MEDIA_CACHE / stats_prefix]
        subprocess.run([*command, "-pass", "1", "-an", "-f", "null", os.devnull], check=True)
        subprocess.run([*command, "-pass", "2", "-map", "0:a:0", "-c:a", "copy",
                        "-movflags", "+faststart", encoded], check=True)
        if not web_video(encoded):
            raise ValueError(f"Invalid CloudBase video size or fast-start layout: {source.name}")
        os.replace(encoded, cached)
    finally:
        encoded.unlink(missing_ok=True)
        for log in MEDIA_CACHE.glob(stats_prefix + "-*.log*"):
            log.unlink()
    return cached


def add_file(archive, name, content, permissions):
    # Set Unix metadata explicitly when building on Windows; ZIP defaults
    # to 1980-01-01 here so identical source bytes rebuild identically.
    info = zipfile.ZipInfo(name)
    info.create_system = 3
    info.external_attr = (stat.S_IFREG | permissions) << 16
    archive.writestr(info, content, compress_type=zipfile.ZIP_DEFLATED)


def stage_aiworks_videos(stage):
    stage = stage.absolute()
    if stage.resolve() != stage or stage.parent != ROOT / "work/aiworks-release" or not stage.is_dir():
        raise ValueError("Expected an existing AI Works staging directory.")
    files = runtime_files()
    remove_missing_videos(stage, files)
    for name in VIDEOS:
        if name not in files:
            continue
        original = ROOT / name
        if original.resolve() != original or not original.is_file():
            raise ValueError(f"Expected a regular project file: {name}")
        target = stage / name
        if target.resolve() != target:
            raise ValueError(f"Unexpected linked media path: {name}")
        target.parent.mkdir(parents=True, exist_ok=True)
        source = optimize_video(original)
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as temp:
            temporary = Path(temp.name)
        try:
            shutil.copyfile(source, temporary)
            os.replace(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)


def verify(path, files):
    with zipfile.ZipFile(path) as archive:
        if archive.namelist() != ["scf_bootstrap", *files]:
            raise ValueError("Unexpected ZIP contents")
        corrupt = archive.testzip()
        if corrupt is not None:
            raise ValueError(f"CRC mismatch: {corrupt}")
        for info in archive.infolist():
            mode = 0o755 if info.filename == "scf_bootstrap" else 0o644
            if info.create_system != 3 or info.external_attr >> 16 != (stat.S_IFREG | mode):
                raise ValueError(f"Unexpected POSIX permissions: {info.filename}")
            if info.filename.endswith(".mp4") and not 0 < info.file_size < MEDIA_LIMIT:
                raise ValueError(f"Invalid CloudBase video size: {info.filename}")
        startup = archive.read("scf_bootstrap")
        if startup != BOOTSTRAP or b"\r" in startup or not startup.endswith(b"\n"):
            raise ValueError("Invalid scf_bootstrap contents or line endings")


def main():
    files = runtime_files()
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=OUTPUT.parent, suffix=".tmp", delete=False) as temp:
        temporary = Path(temp.name)
    try:
        with zipfile.ZipFile(temporary, "w") as archive:
            add_file(archive, "scf_bootstrap", BOOTSTRAP, 0o755)
            for name in files:
                source = ROOT / name
                if source.resolve() != source or not source.is_file():
                    raise ValueError(f"Expected a regular project file: {name}")
                if source.suffix == ".mp4":
                    source = optimize_video(source)
                add_file(archive, name, source.read_bytes(), 0o644)
        verify(temporary, files)
        os.replace(temporary, OUTPUT)
    finally:
        temporary.unlink(missing_ok=True)
    with OUTPUT.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    print(OUTPUT)
    print(f"{len(files) + 1} files, {OUTPUT.stat().st_size} bytes, SHA-256 {digest}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stage-aiworks-videos", type=Path, metavar="DIR",
                        help="copy only the two web-optimized films into an AI Works staging directory")
    args = parser.parse_args()
    if args.stage_aiworks_videos is None:
        main()
    else:
        stage_aiworks_videos(args.stage_aiworks_videos)
