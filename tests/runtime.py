"""Check a packaged add-on in a disposable Thunderbird profile."""

import argparse
import json
import tempfile
from pathlib import Path

from lifecycle import launch

ROOT = Path(__file__).resolve().parents[1]


def execute(client, operation, *args):
    script = Path(__file__).with_suffix(".js").read_text(encoding="utf-8")
    result = client.send("WebDriver:ExecuteAsyncScript", {
        "script": script, "args": [operation, *args], "sandbox": "system", "newSandbox": True,
    })["value"]
    if result.get("failure"):
        raise RuntimeError(result["failure"])
    return result


def live_credentials(path):
    values = {}
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        key, sep, value = line.partition("=")
        if sep and key in {"email", "pass"}:
            values[key] = value.strip().strip("\"'")
    return values["email"], values["pass"]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--live-env", type=Path, help="External CrossTalk test account, live sign-in only")
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="msnp-runtime-") as work:
        profile = Path(work)
        with launch(binary, profile) as client:
            print(execute(client, "install", str(ROOT / ".build" / "msnp-for-thunderbird.xpi")), flush=True)
            print(execute(client, "wizard"), flush=True)
            print(execute(client, "open-chat"), flush=True)
            if args.live_env:
                client.send("WebDriver:SetTimeouts", {"script": 110000})
                result = execute(client, "live", *live_credentials(args.live_env))
                print(json.dumps(result), flush=True)
                if not result["connected"]:
                    raise SystemExit(1)
        with launch(binary, profile) as client:
            print(execute(client, "restore"), flush=True)
