"""Build an installable XPI using only the production source allowlist."""

from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parent
FILES = (
    "manifest.json", "schema.json", "experiment.js", "settings.js",
    "auth.js", "roster.js", "transport.js", "offline.js", "chats.js", "circles.js", "session.js",
    "conversations.js", "account.js", "protocol.js",
)


def build(output):
    contents = [(name, (ROOT / "addon" / name).read_bytes()) for name in FILES]
    output.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        for name, data in contents:
            archive.writestr(name, data)


if __name__ == "__main__":
    target = ROOT / ".build" / "msnp-for-thunderbird.xpi"
    build(target)
    print(target)
