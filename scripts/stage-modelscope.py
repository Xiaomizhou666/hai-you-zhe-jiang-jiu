"""Prepare the public ModelScope Docker source tree from the app's runtime allowlist."""

import argparse
import gzip
import hashlib
import io
import os
from pathlib import Path
import runpy
import shutil
import tarfile
import tempfile


ROOT = Path(__file__).resolve().parent.parent
STAGE = ROOT / "work/modelscope-release/jiangjiu"
DOCKERFILE = """FROM node:24-bookworm-slim
WORKDIR /home/user/app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=7860
COPY package.json server.mjs ./
COPY scripts/start.mjs ./scripts/
COPY src/ ./src/
COPY public/ ./public/
COPY outputs/ ./outputs/
USER node
EXPOSE 7860
CMD ["node", "scripts/start.mjs", "--modelscope"]
"""
README = """# 还有这讲究！？

写下你正准备做的事，例如“我想网购一条牛仔裤”。点“找找讲究”，查看知乎用户遇到过的具体情况、行动建议和原帖出处。你还可以补充自己的条件，或选中一条经历再找相关材料。

本作品使用知乎站内搜索与知乎直答。创空间所有者在设置中将 `ZHIHU_ACCESS_SECRET` 配为运行时密文，访客打开作品即可使用。应用以 Docker 运行，监听 `0.0.0.0:7860`。
"""


def web_upload(files):
    destination = STAGE.parent / "web-upload"
    if STAGE.resolve() != STAGE or destination.resolve() != destination:
        raise ValueError("Unexpected linked ModelScope directory")
    destination.mkdir(exist_ok=True)
    allowed = {"Dockerfile", "README.md", "app-source.tar.gz"}
    for path in destination.iterdir():
        if path.name not in allowed or path.resolve() != path or not path.is_file():
            raise ValueError(f"Unexpected web-upload entry: {path.name}")
    with tempfile.NamedTemporaryFile(dir=destination, delete=False) as pending:
        temp = Path(pending.name)
    try:
        with temp.open("wb") as output, gzip.GzipFile(filename="", fileobj=output, mode="wb", mtime=0) as gz:
            with tarfile.open(fileobj=gz, mode="w", format=tarfile.USTAR_FORMAT) as archive:
                for name in files:
                    path = STAGE / name
                    if path.resolve() != path or not path.is_file():
                        raise ValueError(f"Expected a regular ModelScope runtime file: {name}")
                    member = tarfile.TarInfo(name)
                    member.size = path.stat().st_size
                    member.mode = 0o644
                    with path.open("rb") as stream:
                        archive.addfile(member, stream)
        # Decompress through the gzip trailer (CRC), then verify every tar
        # entry, its Unix metadata, and its bytes against the source tree.
        with tarfile.open(fileobj=io.BytesIO(gzip.decompress(temp.read_bytes())), mode="r:") as archive:
            if archive.getnames() != list(files):
                raise ValueError("Unexpected archive contents")
            for member in archive:
                if not member.isfile() or member.mode != 0o644 or member.uid != 0 or member.gid != 0:
                    raise ValueError(f"Unexpected Unix metadata: {member.name}")
                source = STAGE / member.name
                if hashlib.sha256(archive.extractfile(member).read()).digest() != hashlib.sha256(source.read_bytes()).digest():
                    raise ValueError(f"Content mismatch: {member.name}")
        os.replace(temp, destination / "app-source.tar.gz")
    finally:
        temp.unlink(missing_ok=True)
    docker = (STAGE / "Dockerfile").read_text(encoding="utf-8")
    if docker != DOCKERFILE:
        raise ValueError("Refresh the source tree before creating the web upload")
    lines = [line for line in docker.splitlines() if not line.startswith("COPY ")]
    lines.insert(lines.index("USER node"), "ADD app-source.tar.gz ./")
    (destination / "Dockerfile").write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    shutil.copyfile(STAGE / "README.md", destination / "README.md")
    print(f"{destination} (3 files, {len(files)} archived runtime entries)")


def main():
    # This loads only the packager's functions and allowlist. Read runtime
    # sources from ROOT and optimized films from their source-keyed cache.
    release = runpy.run_path(str(ROOT / "scripts/package-cloudbase.py"))
    files = release["runtime_files"]()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--web-upload", action="store_true", help="package the existing verified source tree for three-file upload")
    if parser.parse_args().web_upload:
        web_upload(files)
        return
    generated = {"Dockerfile": DOCKERFILE, "README.md": README}
    allowed = set(release["FILES"]) | set(generated)
    directories = {parent for name in allowed for parent in Path(name).parents}
    if STAGE.resolve() != STAGE:
        raise ValueError("Unexpected link in ModelScope staging path")
    STAGE.mkdir(parents=True, exist_ok=True)
    for item in STAGE.rglob("*"):
        name = item.relative_to(STAGE)
        if item.resolve() != item or not (
            (item.is_dir() and name in directories) or (item.is_file() and name.as_posix() in allowed)
        ):
            raise ValueError(f"Unexpected staging entry: {name}")
    release["remove_missing_videos"](STAGE, files)
    for name in files:
        source = ROOT / name
        if source.resolve() != source or not source.is_file():
            raise ValueError(f"Expected a regular runtime file: {name}")
        if source.suffix == ".mp4":
            source = release["optimize_video"](source)
        target = STAGE / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    for name, content in generated.items():
        (STAGE / name).write_text(content, encoding="utf-8", newline="\n")
    print(f"{STAGE} ({len(files) + len(generated)} files)")


if __name__ == "__main__":
    main()
