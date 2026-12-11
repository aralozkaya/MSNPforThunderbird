"""Run Thunderbird's native account lifecycle against a synthetic probe XPI."""

import argparse
import contextlib
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time


class Marionette:
    def __init__(self, connection):
        self.connection = connection
        self.stream = connection.makefile("rb")
        self.sequence = 0
        if self.receive().get("marionetteProtocol") != 3:
            raise RuntimeError("Expected Marionette protocol 3")

    def receive(self):
        length = bytearray()
        while (char := self.stream.read(1)) != b":":
            if not char or not char.isdigit() or len(length) > 9:
                raise ConnectionError("Invalid Marionette packet")
            length.extend(char)
        return json.loads(self.stream.read(int(length)))

    def send(self, command, parameters):
        self.sequence += 1
        packet = json.dumps([0, self.sequence, command, parameters]).encode()
        self.connection.sendall(str(len(packet)).encode() + b":" + packet)
        response = self.receive()
        kind, number, error, value = response
        if (kind, number) != (1, self.sequence):
            raise ConnectionError("Unexpected Marionette response")
        if error:
            raise RuntimeError(f"{command}: {error['message']}")
        return value

    def execute(self, operation, *args):
        source = "\n".join(Path(__file__).with_name(name).read_text(encoding="utf-8")
                           for name in ("wizard.js", "lifecycle.js"))
        args = [operation, *args]
        result = self.send("WebDriver:ExecuteAsyncScript", {
            "script": source, "args": args, "sandbox": "system", "newSandbox": True,
        })["value"]
        if "error" in result:
            raise RuntimeError(f"{operation}: {result['error']}")
        return result["value"]


@contextlib.contextmanager
def launch(binary, profile):
    with socket.socket() as reserve:
        reserve.bind(("127.0.0.1", 0))
        port = reserve.getsockname()[1]
    prefs = {
        "marionette.port": port,
        "mail.shell.checkDefaultClient": False,
        "mail.provider.suppress_dialog_on_startup": True,
        "mail.winsearch.firstRunDone": True,
        "datareporting.policy.dataSubmissionEnabled": False,
        "app.update.auto": False,
    }
    (profile / "user.js").write_text("".join(
        f"user_pref({json.dumps(key)}, {json.dumps(value)});\n"
        for key, value in prefs.items()
    ), encoding="utf-8")
    env = os.environ | {"MOZ_NO_REMOTE": "1", "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS": "1", "MOZ_HEADLESS": "1", "MOZ_CRASHREPORTER_DISABLE": "1"}
    proc = subprocess.Popen([str(binary), "-no-remote", "-profile", str(profile),
                             "-marionette", "-remote-allow-system-access"],
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                            env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    client = None
    try:
        until = time.monotonic() + 45
        while time.monotonic() < until and proc.poll() is None:
            try:
                connection = socket.create_connection(("127.0.0.1", port), timeout=0.5)
                break
            except OSError:
                time.sleep(0.2)
        else:
            raise RuntimeError(f"Marionette did not start (exit={proc.poll()})")
        with connection:
            connection.settimeout(60)
            client = Marionette(connection)
            client.send("WebDriver:NewSession", {"capabilities": {"alwaysMatch": {}}})
            client.send("Marionette:SetContext", {"value": "chrome"})
            try:
                yield client
            finally:
                client.send("Marionette:Quit", {"flags": ["eForceQuit"]})
                proc.wait(timeout=20)
    finally:
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=15)
        if client:
            client.stream.close()


def exercise(binary, profile, initial, upgrade):
    checks = []

    def record(name, snapshot, expected):
        failures = {key: {"expected": value, "actual": snapshot.get(key)}
                    for key, value in expected.items() if snapshot.get(key) != value}
        checks.append((name, failures))
        print(json.dumps({"step": name, "observed": snapshot, "differences": failures}), flush=True)

    with launch(binary, profile) as client:
        print("Thunderbird", *client.execute("version"), flush=True)
        if client.execute("install", str(initial)) != "1.0":
            raise RuntimeError("Failed to install probe version 1.0")
        account_id = client.execute("create")
        saved = {"count": 1, "accountId": account_id, "alias": "Lifecycle test"}
        v1 = {"installedVersion": "1.0", "active": True, "accountProtocol": "MSNP lifecycle probe 1.0",
              "binding": True, "listed": 1}
        v2 = v1 | {"installedVersion": "1.1", "accountProtocol": "MSNP lifecycle probe 1.1"}
        record("wizard", client.execute("snapshot"), saved | v1 | {"connected": True})

    with launch(binary, profile) as client:
        online = client.execute("snapshot")
        deadline = time.monotonic() + 8
        while online["binding"] and not online["connected"] and time.monotonic() < deadline:
            time.sleep(0.25)
            online = client.execute("snapshot")
        record("cold-auto-on", online, saved | v1 | {"connected": True, "autologin": True})
        client.execute("autologin", False)

    with launch(binary, profile) as client:
        record("cold-auto-off", client.execute("snapshot"), saved | v1 | {"connected": False, "autologin": False})
        client.execute("connect")
        record("manual-connect", client.execute("snapshot"), saved | v1 | {"connected": True})
        client.execute("enabled", False)
        record("disable", client.execute("snapshot"), saved | {"active": False, "connected": False, "listed": 0})
        client.execute("enabled", True)
        client.execute("connect")
        record("re-enable", client.execute("snapshot"), saved | v1 | {"connected": True})
        client.execute("enabled", False)

    with launch(binary, profile) as client:
        record("start-disabled", client.execute("snapshot"), saved | {"active": False, "binding": False, "listed": 0})
        client.execute("enabled", True)
        client.execute("connect")
        record("enable-after-disabled-start", client.execute("snapshot"), saved | v1 | {"connected": True})

    with launch(binary, profile) as client:
        client.execute("connect")
        record("recovery-after-restart", client.execute("snapshot"), saved | v1 | {"connected": True})
        if client.execute("install", str(upgrade)) != "1.1":
            raise RuntimeError("Failed to install probe version 1.1")
        client.execute("connect")
        record("update", client.execute("snapshot"), saved | v2 | {"connected": True})
    with launch(binary, profile) as client:
        client.execute("connect")
        record("updated-after-restart", client.execute("snapshot"), saved | v2 | {"connected": True})

    return not any(failures for _, failures in checks)


if __name__ == "__main__":
    from build_probe import build

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="msnp-probe-") as work:
        base = Path(work)
        profile = base / "profile"
        profile.mkdir()
        initial, upgrade = base / "1.0.xpi", base / "1.1.xpi"
        build(initial, "1.0")
        build(upgrade, "1.1")
        passed = exercise(args.binary.resolve(strict=True), profile, initial, upgrade)
    raise SystemExit(0 if passed else 1)
