"""Collect published license files for a fresh public staging tree only."""
import json
import hashlib
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]


def notices(package: Path):
    for f in sorted(package.iterdir()):
        if f.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE", "COPYRIGHT")):
            if f.is_file() and not f.is_symlink():
                yield f
            elif f.is_dir() and not f.is_symlink():
                yield from (p for p in sorted(f.rglob("*")) if p.is_file() and p.resolve().is_relative_to(f))


def main():
    root = ROOT / "resources"
    conf = json.loads((ROOT / "src-tauri/tauri.conf.json").read_text(encoding="utf-8-sig"))
    if conf["identifier"] != "io.bairedon.truthbench.public":
        raise RuntimeError("This helper is only for the public staging tree.")
    approved = json.loads((ROOT / "resource-manifest.json").read_text(encoding="utf-8"))
    files = {p.relative_to(root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
             for p in root.rglob("*") if p.is_file() and p != root / "THIRD-PARTY-NOTICES.txt"}
    if not approved or files != approved or any(not k.startswith("bootstrap/") for k in files):
        raise RuntimeError("Unexpected files in the public resource tree.")
    sections = [(ROOT / "LICENSE").read_text(encoding="utf-8"), "Truth Benchmark Public\nThird-party notices for dependencies in the Windows build graph.",
                "CPython 3.13.17 Windows embeddable package. Only the isolated Python search path was configured.",
                (root / "bootstrap/LICENSE.txt").read_text(encoding="utf-8")]
    missing = []

    def include_notice(title, source):
        notice = source.read_text(encoding="utf-8-sig").strip() if source.is_file() else ""
        if notice:
            sections.append(notice)
        else:
            missing.append(f"{title}\nExpected {source.name}")

    upstream = ROOT / "scripts" / "upstream-notices"
    for title, filename in (
        ("NSIS 3.13 including its LZMA module\n"
         "Source code: https://sourceforge.net/projects/nsis/files/NSIS%203/3.13/", "nsis-3.13.txt"),
        ("NSIS 3.13 Modern UI 2", "nsis-modern-ui-3.13.txt"),
        ("nsis_tauri_utils 0.6.1  MIT", "nsis_tauri_utils-0.6.1.txt"),
    ):
        sections.append("\n\n" + "=" * 72 + "\n" + title)
        include_notice(title, upstream / filename)

    def add(title, directory):
        sections.append("\n\n" + "=" * 72 + "\n" + title)
        paths = [p for p in notices(directory) if p.stat().st_size]
        if not paths:
            key = directory.name
            # These three crates share a workspace license; use the matching release.
            if key == "webview2-com-sys-0.39.1":
                key = "webview2-com-0.39.1"
            include_notice(title, upstream / (key + ".txt"))
        for path in paths:
            sections.append(path.relative_to(directory).as_posix() + "\n" +
                            path.read_text(encoding="utf-8-sig", errors="replace").strip())

    app = json.loads((ROOT / "package.json").read_text(encoding="utf-8-sig"))
    for name in sorted(app["dependencies"]):
        folder = ROOT / "node_modules" / name
        info = json.loads((folder / "package.json").read_text(encoding="utf-8-sig"))
        add(f"{name} {info['version']}  {info.get('license', '')}\nhttps://www.npmjs.com/package/{name}", folder)
    metadata = json.loads(subprocess.check_output([
        "cargo", "metadata", "--format-version", "1", "--locked",
        "--filter-platform", "x86_64-pc-windows-msvc"
    ], cwd=ROOT / "src-tauri"))
    for pkg in metadata["packages"]:
        if pkg["source"]:
            name, version = pkg["name"], pkg["version"]
            license_id = pkg["license"] or ""
            title = f"{name} {version}  {license_id}\nhttps://crates.io/crates/{name}/{version}"
            if "MPL-2.0" in license_id:
                title += ("\nThe source code of this component is available under the Mozilla Public "
                          "License 2.0. Download the source archive for this version at\n"
                          f"https://crates.io/api/v1/crates/{name}/{version}/download")
            add(title, Path(pkg["manifest_path"]).parent)
    if missing:
        report = "\n\n".join(missing)
        (ROOT / "notice-review.txt").write_text(report, encoding="utf-8")
        raise RuntimeError(f"Missing third-party notices ({len(missing)}). See notice-review.txt.\n{report}")
    (root / "THIRD-PARTY-NOTICES.txt").write_text("\n\n".join(sections), encoding="utf-8")


if __name__ == "__main__":
    main()