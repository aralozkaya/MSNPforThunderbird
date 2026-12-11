"""Package the offline lifecycle probe from its explicit source list."""

import argparse
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "tests" / "provider"


def build(output, version):
    manifest = json.loads((SOURCE / "manifest.json").read_text(encoding="utf-8"))
    if version:
        manifest["version"] = version
    output.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        archive.writestr("manifest.json", json.dumps(manifest, indent=2) + "\n")
        for name in ("provider.js", "schema.json"):
            archive.write(SOURCE / name, name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", help="Override the version to exercise upgrades")
    parser.add_argument("--output", type=Path, default=ROOT / ".build" / "msnp-probe.xpi")
    args = parser.parse_args()
    build(args.output, args.version)
