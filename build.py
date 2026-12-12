"""Build an installable XPI using only the production source allowlist."""

import argparse
import base64
import hashlib
import io
import json
import re
import subprocess
import tarfile
import tempfile
from urllib.request import urlopen
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parent
FILES = (
    "manifest.json", "schema.json", "experiment.js", "settings.js",
    "auth.js", "roster.js", "profile.js", "profileSync.js", "transport.js", "offline.js", "p2p.js", "media.js", "transfers.js", "chats.js", "fileDialogs.js", "circles.js", "session.js",
    "conversations.js", "account.js", "statusMenu.js", "emoticon-catalog.json", "chatControls.js", "protocol.js",
    "protocol-icons/icon.png", "protocol-icons/icon32.png", "protocol-icons/icon48.png",
)

RUFFLE_SOURCE = "third_party/ruffle"


def release_version(tag):
    match = re.fullmatch(r"[vV]?([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})(?:-(alpha|beta|rc)\.([1-9][0-9]?))?", tag)
    if not match:
        raise ValueError("Use vMAJOR.MINOR.PATCH with an optional -alpha.N, -beta.N, or -rc.N (N from 1 to 99).")
    major, minor, patch, stage, serial = match.groups()
    rank = {"alpha": 100, "beta": 200, "rc": 300, None: 999}[stage] + int(serial or 0)
    return ".".join(str(int(part)) for part in (major, minor, patch, rank))


def ruffle_source_commit():
    entry = subprocess.check_output(["git", "ls-files", "--stage", "--", RUFFLE_SOURCE], text=True, cwd=ROOT)
    match = re.fullmatch(r"160000 ([a-f0-9]{40}) 0\tthird_party/ruffle\n", entry)
    if not match:
        raise ValueError("The Ruffle submodule commit must be pinned in Git.")
    return match[1]


def ruffle_files(source, version):
    loader = source.extractfile("package/ruffle.js").read().decode("utf-8")
    if f'commitHash:"{ruffle_source_commit()}"' not in loader or f'versionNumber:"{version}"' not in loader:
        raise ValueError("The published Ruffle runtime does not match the pinned source commit and version.")
    wasm = sorted(name.removeprefix("package/") for name in source.getnames()
                  if re.fullmatch(r"package/ruffle_web(?:-wasm_mvp)?_bg\.[A-Za-z0-9_-]+\.wasm", name))
    if len(wasm) != 2 or not all(name in loader for name in wasm):
        raise ValueError("The Ruffle loader must reference both packaged WASM modules.")
    return ("ruffle.js", *wasm, "LICENSE_APACHE", "LICENSE_MIT")


def verified_bundle(path, url, integrity):
    def matches(data):
        return "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode() == integrity

    if path.exists():
        bundle = path.read_bytes()
        if matches(bundle):
            return bundle
    with urlopen(url, timeout=30) as response:
        bundle = response.read(20 * 1024 * 1024 + 1)
    if not matches(bundle):
        raise ValueError(f"Unexpected package checksum for {path.name}")
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as staging:
        temporary = Path(staging.name)
        try:
            staging.write(bundle)
            staging.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)
    return bundle


def wink_assets():
    cache = ROOT / ".build" / "dependencies"
    cache.mkdir(parents=True, exist_ok=True)
    lock = json.loads((ROOT / "package-lock.json").read_text(encoding="utf-8"))["packages"]
    for package, folder in (("@ruffle-rs/ruffle", "ruffle"), ("libarchive.js", "cab")):
        version = lock["node_modules/" + package]["version"]
        version_pattern = r"[0-9]+\.[0-9]+\.[0-9]+"
        if package == "@ruffle-rs/ruffle":
            version_pattern += r"(?:-nightly\.[0-9]{4}\.[0-9]{2}\.[0-9]{2})?"
        if not re.fullmatch(version_pattern, version):
            raise ValueError(f"Unexpected version for {package}")
        filename = f"{package.split('/')[-1]}-{version}.tgz"
        url = f"https://registry.npmjs.org/{package}/-/{filename}"
        integrity = lock["node_modules/" + package]["integrity"]
        path = cache / url.rsplit("/", 1)[1]
        bundle = verified_bundle(path, url, integrity)
        with tarfile.open(fileobj=io.BytesIO(bundle), mode="r:gz") as source:
            metadata = json.load(source.extractfile("package/package.json"))
            if (metadata["name"], metadata["version"]) != (package, version):
                raise ValueError(f"Unexpected package identity for {folder}")
            files = (ruffle_files(source, version) if folder == "ruffle" else
                     ("dist/libarchive.js", "dist/worker-bundle.js", "dist/libarchive.wasm", "LICENSE"))
            for name in files:
                yield f'{folder}/{name.rsplit("/", 1)[-1]}', source.extractfile("package/" + name).read()


def default_winks(catalog):
    if catalog is None:
        return [("wink-defaults.json", b"[]")]
    entries = json.loads((catalog / "catalog.json").read_text(encoding="utf-8"))
    if not isinstance(entries, list) or not 1 <= len(entries) <= 32:
        raise ValueError("Invalid default wink catalog")
    assets = []
    for entry in entries:
        name, filename, stamp = (entry[key] for key in ("name", "file", "stamp"))
        if (not re.fullmatch(r"[a-z0-9_]+[.](?:mct|cab)", filename)
                or not 1 <= len(name) <= 80 or not 1 <= len(stamp) <= 10000):
            raise ValueError("Invalid default wink entry")
        data = (catalog / filename).read_bytes()
        if (not data.startswith(b"MSCF") or len(data) > 2 * 1024 * 1024
                or hashlib.sha256(data).hexdigest() != entry["sha256"]):
            raise ValueError(f"Unexpected default wink archive: {filename}")
        assets.append(("default-winks/" + filename, data))
    index = json.dumps(entries, ensure_ascii=False).encode("utf-8")
    if len(index) > 512 * 1024:
        raise ValueError("The default wink catalog exceeds the add-on's 512 KiB limit")
    return [*assets, ("wink-defaults.json", index)]


def emoticon_art(directory):
    if directory is None:
        return [("emoticon-art.json", b"false")]
    catalog = json.loads((ROOT / "addon" / "emoticon-catalog.json").read_text(encoding="utf-8"))
    assets = []
    for _, _, name in catalog:
        source = directory / (name + "-static.svg")
        if not source.is_file():
            source = directory / (name + ".svg")
        assets.append(("emoticon-art/" + name + ".svg", source.read_bytes()))
    return [*assets, ("emoticon-art.json", b"true")]


def build(output, with_winks=False, catalog=None, artwork=None, version=None):
    contents = [(name, (ROOT / "addon" / name).read_bytes()) for name in FILES]
    if version is not None:
        manifest = json.loads(contents[0][1])
        manifest["version"] = version
        contents[0] = ("manifest.json", json.dumps(manifest).encode())
    contents.extend(default_winks(catalog))
    contents.extend(emoticon_art(artwork))
    if with_winks:
        contents.extend((name, (ROOT / "addon" / name).read_bytes())
                        for name in ("wink.html", "wink-player.js", "wink-cab.js"))
        contents.extend(wink_assets())
    output.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        for name, data in contents:
            archive.writestr(name, data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--with-winks", action="store_true", help="Bundle pinned Ruffle and CAB decoder")
    parser.add_argument("--output", type=Path, default=ROOT / ".build" / "msnp-for-thunderbird.xpi")
    parser.add_argument("--wink-catalog", type=Path, help="Directory containing the default wink archives and catalog.json")
    parser.add_argument("--emoticon-art", type=Path, help="Directory containing Msngr classic emoticon artwork")
    parser.add_argument("--release-tag", type=release_version, help="Generate the packaged manifest version from a GitHub tag")
    options = parser.parse_args()
    if options.wink_catalog is not None and not options.with_winks:
        parser.error("--wink-catalog requires --with-winks")
    build(options.output, options.with_winks, options.wink_catalog, options.emoticon_art, options.release_tag)
    print(options.output)
