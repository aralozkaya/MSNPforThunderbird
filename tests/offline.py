"""Exercise RSI using Thunderbird's XML and MIME codecs with a synthetic mailbox."""
import argparse
from pathlib import Path
import tempfile

from lifecycle import launch


def check(binary):
    root = Path(__file__).resolve().parents[1]
    auth = (root / "addon/auth.js").read_text(encoding="utf-8")
    offline = (root / "addon/offline.js").read_text(encoding="utf-8")
    fixture = (root / "tests/offline-fixture.js").read_text(encoding="utf-8")
    with tempfile.TemporaryDirectory() as temporary, launch(binary, Path(temporary)) as client:
        result = client.send("WebDriver:ExecuteAsyncScript", {
            "script": auth + "\n" + fixture + "\n" + offline + "\n" +
                      "run().then(() => arguments[0]('passed'), e => arguments[0](String(e)));",
            "args": [], "sandbox": "system", "newSandbox": True,
        })["value"]
        if result != "passed":
            raise AssertionError(result)
        print("Offline replay tests passed", *client.execute("version"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    check(parser.parse_args().binary.resolve())
