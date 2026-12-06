"""Exercise notification-server framing, redirects and sign-in in a disposable Thunderbird profile."""

import argparse
import queue
import socketserver
import tempfile
import threading
from pathlib import Path

from lifecycle import launch


SCRIPT = """
const [sources, port, done] = arguments;
(async () => {
  const client = Cu.Sandbox(Services.scriptSecurityManager.getSystemPrincipal(), {
    wantXrays: false, wantGlobalProperties: ["DOMParser", "TextEncoder", "TextDecoder", "AbortController", "btoa"]
  });
  Object.assign(client, {Cc, Ci, ChromeUtils}, ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs"));
  for (const source of sources) Cu.evalInSandbox(source, client);
  client.MsnpAuth = {authenticate: async ({nonce}) => {
    if (nonce !== "nonce") throw new Error("Wrong challenge");
    return {ticket: "test-ticket", proof: "test-proof", contactsTicket: "roster"};
  }};
  const circle = "00000000-0000-0000-0009-123456789012@example.invalid";
  client.MsnpRoster = {fetchSnapshot: async () => ({
    contacts: [{email:"peer@example.invalid",listMask:3,networkId:1}],
    circles: [{email:circle,networkId:9,state:"Accepted",name:"Test circle"}],
    circleTicket:"test circle",ownerName:"Test",
  })};
  client.MsnpChats = class {close() {} receive() {}};
  let status, text, session, groupText;
  try {
    session = new client.MsnpSession({
      username:"local@example.invalid", password:"synthetic", deviceId:"{12345678-1234-5678-1234-567812345678}",
      endpoints:{host:"127.0.0.1",port}, initialText:"Café",displayName:"Example alias",
      onContact: contact => {if (contact.networkId === 1) {status = contact.status; text = contact.text;}},
      onChat: (kind, data) => {if (kind === "message") groupText = data.text;},
    });
    await session.connect();
    if (status !== "AWY" || text !== "héllo") throw new Error("Inbound UTF-8 presence failed: "+status+" "+text);
    if (groupText !== "Test 📨") throw new Error("Missing Circle message.");
    session.circles.sendText(circle, "Reply 📨");
    await session.setPresence("BSY", "☕");
    return true;
  } finally { session?.disconnect(); }
})().then(result => done({result}), error => done({error:String(error), stack:error.stack}));
"""


class Peer(socketserver.StreamRequestHandler):
    def handle(self):
        try:
            self.request.settimeout(15)
            verified_challenge = False
            while line := self.rfile.readline():
                command, *args = line.rstrip(b"\r\n").decode().split(" ")
                tx = args[0] if args else ""
                body = self.rfile.read(int(args[-1])) if command in {"UUX", "QRY", "ADL", "SDG"} else b""
                if command == "VER":
                    assert args[1:] == ["MSNP18", "CVR0"]
                    reply = f"VER {tx} MSNP18"
                elif command == "CVR":
                    reply = f"CVR {tx} 14.0.8117.0416"
                elif command == "USR" and args[2] == "I":
                    if self.server.redirect:
                        self.server.redirect = False
                        reply = f"XFR {tx} NS 127.0.0.1:{self.server.server_address[1]} 0"
                    else:
                        reply = f"USR {tx} SSO S test-policy nonce"
                elif command == "USR" and args[1] == "SHA":
                    assert args[2:] == ["A", "dGVzdCBjaXJjbGU="]
                    reply = f"USR {tx} OK local@example.invalid 1 0"
                elif command == "USR":
                    assert args[1:] == ["SSO", "S", "test-ticket", "test-proof", "12345678-1234-5678-1234-567812345678"]
                    reply = f"USR {tx} OK local@example.invalid 1 0\r\nCHL 0 49712575236804373782"
                elif command == "QRY":
                    assert body == b"d78756ae3aadc55b0452eb3ebf038fa6"
                    verified_challenge = True
                    reply = f"QRY {tx}"
                elif command == "ADL":
                    assert b'l="3"' in body
                    if b't="9"' in body:
                        data = ("Routing: 1.0\r\nTo: 9:00000000-0000-0000-0009-123456789012@example.invalid\r\n"
                                "From: 1:peer@example.invalid\r\n\r\nReliability: 1.0\r\n\r\nMessaging: 1.0\r\n"
                                "Message-Type: Text\r\nContent-Length: 9\r\n\r\nTest 📨").encode()
                        self.wfile.write(f"SDG 0 {len(data)}\r\n".encode() + data)
                    else:
                        assert b'n="peer"' in body
                    reply = f"ADL {tx} OK"
                elif command == "SDG":
                    assert body.endswith("Reply 📨".encode()) and b"Content-Length: 10\r\n" in body
                    continue
                elif command == "PRP":
                    assert args[1:] == ["MFN", "Example%20alias"]
                    reply = f"PRP {tx} MFN Example%20alias"
                elif command == "UUX":
                    if b"<PSM>" in body:
                        wanted = "☕" if self.server.online else "Café"
                        assert wanted in body.decode()
                    reply = f"UUX {tx} 0"
                elif command == "CHG":
                    assert verified_challenge
                    if not self.server.online:
                        data = "<Data><PSM>héllo</PSM></Data>".encode()
                        self.wfile.write(b"NLN AWY 1:peer@example.invalid Peer 0:0 0\r\n")
                        self.wfile.write(f"UBX 1:peer@example.invalid {len(data)}\r\n".encode() + data[:10])
                        self.wfile.write(data[10:])
                        self.server.online = True
                    else:
                        assert args[1] == "BSY"
                    reply = f"CHG {tx} {args[1]} 0:0 0"
                elif command == "OUT":
                    return
                else:
                    raise ValueError("Unexpected test command " + command)
                self.wfile.write((reply + "\r\n").encode())
        except Exception as error:
            self.server.errors.put(error)


def exercise(binary):
    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Peer) as server:
        server.redirect = True
        server.online = False
        server.errors = queue.Queue()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory(prefix="msnp-local-") as profile, launch(binary, Path(profile)) as client:
                addon = Path(__file__).resolve().parents[1] / "addon"
                args = [[(addon / (name + ".js")).read_text(encoding="utf-8") for name in ("transport", "circles", "session")], server.server_address[1]]
                receipt = client.send("WebDriver:ExecuteAsyncScript", {
                    "script": SCRIPT, "args": args, "newSandbox": True, "sandbox": "system",
                })["value"]
                if not server.errors.empty():
                    raise server.errors.get()
                if receipt.get("result") is not True:
                    raise RuntimeError(receipt)
        finally:
            server.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    exercise(parser.parse_args().binary.resolve(strict=True))
    print("Passed local MSNP18 notification session.")

