"""Check a packaged add-on in a disposable Thunderbird profile."""

import argparse
import base64
import json
import socket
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
    parser.add_argument("--live-env", type=Path, help="External CrossTalk test account for live sign-in over TLS")
    parser.add_argument("--peer", help="Authorized online Messenger account for the live exchange")
    parser.add_argument("--peer-media", action="store_true", help="Exchange test image assets with the authorized peer")
    parser.add_argument("--xpi", type=Path, default=ROOT / ".build" / "msnp-for-thunderbird.xpi")
    parser.add_argument("--default-winks", action="store_true", help="Verify the packaged default-wink picker")
    parser.add_argument("--no-winks", action="store_true", help="Verify the lightweight build omits wink actions")
    parser.add_argument("--wink-fixture", type=Path, help="Local Messenger wink CAB for player verification")
    args = parser.parse_args()
    if args.peer_media and not args.peer:
        parser.error("--peer-media requires --peer")
    if args.peer and not args.live_env:
        parser.error("--peer requires --live-env")
    binary = args.binary.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="msnp-runtime-") as work, socket.socket() as notification:
        # Hold synthetic notification connections open so start-up sign-in can be inspected.
        notification.bind(("127.0.0.1", 0))
        notification.listen()
        profile = Path(work)
        with launch(binary, profile) as client:
            print(execute(client, "install", str(args.xpi.resolve(strict=True))), flush=True)
            print(execute(client, "wizard", notification.getsockname()[1]), flush=True)
            fixture = base64.b64encode(args.wink_fixture.read_bytes()).decode() if args.wink_fixture else None
            if args.default_winks or fixture:
                client.send("WebDriver:SetTimeouts", {"script": 180000})
                client.connection.settimeout(185)
            print(execute(client, "open-chat", fixture, args.default_winks, args.no_winks), flush=True)
            print(execute(client, "group-chat"), flush=True)
            print(execute(client, "account-settings"), flush=True)
            if args.live_env:
                client.send("WebDriver:SetTimeouts", {"script": 180000})
                client.connection.settimeout(185)
                result = execute(client, "live", *live_credentials(args.live_env), args.peer, args.peer_media)
                print(json.dumps(result), flush=True)
                if not result["connected"]:
                    raise SystemExit(1)
                if args.peer:
                    fields = ("sent", "emoticonRequested") if args.peer_media else ("sent", "reply", "nudge", "fileAccepted")
                    if not all(result.get(field) for field in fields):
                        raise SystemExit(1)
            execute(client, "enable-autologin")
        with launch(binary, profile) as client:
            print(execute(client, "restore"), flush=True)
