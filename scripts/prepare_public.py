"""Stage a separate Windows source tree by inclusion, never by cleaning a private tree."""
from pathlib import Path
import json
import shutil
import uuid
import zipfile

from prepare_icon import icon
from prepare_grader import install_embed
import hashlib

ROOT = Path(__file__).resolve().parents[1]
FILES = (
    "src/community/arena.png", "README.ko.md", "assets/truth-dark.svg", "assets/truth-light.svg", "assets/truth-200.svg",
    "assets/comparison.png", "assets/setup.png", "assets/project.png", "assets/connect.png",
    "LICENSE", "CONTRIBUTING.md", ".github/pull_request_template.md", "SECURITY.md",
    "update-key.json", "build-release.cmd", "scripts/sign-release.ps1", "scripts/apply-update.ps1", "scripts/install.ps1.in",
    "NOTICE.txt", "release.json", "scripts/package_public.py", "scripts/install-public.cmd.in",
    ".gitignore", "build-public.cmd", "index.html", "package.json", "package-lock.json",
    "tsconfig.json", "src-tauri/build.rs", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock",
    "scripts/build.ps1", "scripts/prepare_public.py", "scripts/prepare_icon.py",
    "scripts/prepare_video.py", "scripts/public_notices.py", "scripts/prepare_grader.py", "scripts/topics.json", "scripts/lcb-index.json",
    "scripts/bootstrap.py", "grader/worker.py", "grader/isolate.py", "grader/wasi_runner.py",
    "grader/fetch_lcb.py", "grader/fetch_gpqa.py", "scripts/public-readme.md",
    "docs/community.md", "docs/video.md", "docs/release.md", "docs/packs.md", "docs/build.md", "docs/distribution.md", ".github/workflows/public-windows.yml",
)
CODE = ("scripts/upstream-notices/*.txt", "src/*.ts", "src/*.css", "src/community/*.mjs", "src/community/*.css", "src-tauri/src/*.rs", "src-tauri/capabilities/*.json")


def source_file(path: Path) -> Path:
    if not path.is_file() or path.resolve() != path:
        raise ValueError(f"Expected ordinary project file: {path.relative_to(ROOT)}")
    return path


def main():
    dest = ROOT / "artifacts" / ("public-" + uuid.uuid4().hex)
    dest.mkdir(exist_ok=False, parents=True)
    files = [ROOT / name for name in FILES]
    for pattern in CODE:
        files.extend(ROOT.glob(pattern))
    for path in files:
        output = dest / path.relative_to(ROOT)
        output.parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(source_file(path), output)

    config = json.loads(source_file(ROOT / "src-tauri/tauri.conf.json").read_text(encoding="utf-8-sig"))
    config["identifier"] = "io.bairedon.truthbench.public"
    config["productName"] = "Truth Benchmark Public"
    config["bundle"]["licenseFile"] = "../LICENSE"
    config["bundle"]["resources"] = {"../resources/": "resources/"}
    (dest / "src-tauri/tauri.conf.json").write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")
    shutil.copyfile(dest / "scripts/public-readme.md", dest / "README.md")

    # Snapshot source before fetching dependencies or generating any install resources.
    source = sorted(p for p in dest.rglob("*") if p.is_file())
    with zipfile.ZipFile(dest / "Truth-Benchmark-public-source.zip", "x", zipfile.ZIP_DEFLATED) as archive:
        for f in source:
            archive.write(f, f.relative_to(dest).as_posix())

    # Only the verified Python embed, our source and public ID metadata go into the installer.
    boot = dest / "resources/bootstrap"
    boot.mkdir(parents=True)
    files = install_embed(boot)
    for name in FILES:
        if name.startswith("grader/") or name in ("scripts/bootstrap.py", "scripts/prepare_grader.py", "scripts/prepare_video.py",
                                                 "scripts/topics.json", "scripts/lcb-index.json"):
            f = dest / name
            shutil.copyfile(f, boot / f.name)
            files.add(f.name)
    approved = {"bootstrap/" + name: hashlib.sha256((boot / name).read_bytes()).hexdigest()
                for name in sorted(files) if (boot / name).is_file()}
    (dest / "resource-manifest.json").write_text(json.dumps(approved), encoding="utf-8")
    icon(dest)
    print(dest.name)


if __name__ == "__main__":
    main()