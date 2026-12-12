"""Exercise notification-server framing, redirects and sign-in in a disposable Thunderbird profile."""

import argparse
import queue
import socketserver
import tempfile
import threading
from pathlib import Path

from lifecycle import launch


SCRIPT = r"""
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
  const circle = "00000000-0000-0000-0009-123456789012@live.com";
  const guid = circle.split("@")[0];
  let ownRole = "owner";
  const invitations = [];
  client.MsnpRoster = {
    fetchCircleMembers: async () => [
      {email:"local@example.invalid", accepted:true, role:ownRole},
      {email:"offline-member@example.invalid", accepted:true, role:"administrator"},
      {email:"invited@example.invalid", pending:true, role:"member"},
    ],
    inviteCircleMember: async ({guid: id}, email) => invitations.push([id, email]),
    fetchSnapshot: async () => ({
      contacts: [{email:"peer@example.invalid",listMask:3,networkId:1},
        {email:"blocked@example.invalid",listMask:5,networkId:1}],
      circles: [{email:circle,guid,networkId:9,state:"Accepted",name:"Test circle"}],
      circleTicket:"test circle",ownerName:"Test",
    }),
  };
  client.MsnpChats = class {close() {} receive() {}};
  let peer, blocked, group, session, groupText;
  let ended;
  const signout = new Promise(resolve => { ended = resolve; });
  try {
    session = new client.MsnpSession({
      username:"local@example.invalid", password:"synthetic", deviceId:"{12345678-1234-5678-1234-567812345678}",
      endpoints:{host:"127.0.0.1",port}, initialText:"Café",displayName:"Example alias",
      onContact: contact => {
        if (contact.email === "peer@example.invalid") peer = contact;
        if (contact.email === "blocked@example.invalid") blocked = contact;
        if (contact.email === circle) group = contact;
      },
      onChat: (kind, data) => {if (kind === "message") groupText = data.text;},
      onError: err => ended(err.code),
    });
    await session.connect();
    if (peer.status !== "AWY" || peer.text !== "héllo" || peer.name !== "12345" ||
        peer.extendedCapabilities !== 32 || peer.avatarDescriptor !== '<msnobj Type="3"/>') {
      throw new Error("Inbound UTF-8 presence or avatar metadata failed.");
    }
    if (blocked.status !== "FLN") throw new Error("Blocked contact marked online.");
    if (groupText !== "Test 📨") throw new Error("Missing Circle message.");
    await session.circles.refreshMembers(circle);
    if (group.status !== "NLN" || !group.canNudge || !group.participants.includes(peer.email) ||
        !group.participants.includes("offline-member@example.invalid") || group.participants.includes("invited@example.invalid")) {
      throw new Error("Circle availability, capability, or accepted membership missing.");
    }
    if (!group.canInvite || group.memberRoles.get("local@example.invalid") !== "owner" ||
        group.memberRoles.get("offline-member@example.invalid") !== "administrator" ||
        group.memberRoles.has("invited@example.invalid") || group.memberRoles.has(peer.email)) {
      throw new Error("Wrong Circle roles or permissions.");
    }
    ownRole = "member";
    let denied = false;
    try { await session.circles.invite(circle, "new@example.invalid"); }
    catch (error) { denied = error.message.includes("owners and administrators"); }
    if (!denied || group.canInvite || invitations.length) throw new Error("Invitation used a stale owner role.");
    ownRole = "administrator";
    if (await session.circles.invite(circle, "invited@example.invalid")) throw new Error("A pending invitation was sent twice.");
    if (!await session.circles.invite(circle, " New@example.invalid ") || !group.canInvite ||
        JSON.stringify(invitations) !== JSON.stringify([[guid, "new@example.invalid"]])) {
      throw new Error("Administrator could not invite a member.");
    }
    session.circles.sendText(circle, "Reply 📨");
    const routed = "1:peer@example.invalid;via=9:" + circle;
    const encoded = value => new TextEncoder().encode(value);
    session.receive({command:"UBX", args:[routed], payload:encoded("<Data><EndpointData><Capabilities>512:0</Capabilities></EndpointData></Data>")});
    if (group.canNudge || group.status !== "NLN") throw new Error("Incompatible endpoint allowed a nudge.");
    let refusedNudge = false;
    try { session.circles.sendNudge(circle); } catch { refusedNudge = true; }
    if (!refusedNudge) throw new Error("Unsupported nudge written to the notification connection.");
    session.receive({command:"FLN", args:[routed]});
    if (group.status !== "FLN" || peer.status !== "AWY") throw new Error("Circle and direct presence were not isolated.");
    let refusedText = false;
    try { session.circles.sendText(circle, "Unavailable"); } catch { refusedText = true; }
    if (!refusedText) throw new Error("A self-only Circle accepted a send.");
    session.receive({command:"NLN", args:["IDL", "1:member-only@example.invalid;via=9:" + circle, "Member", "2684354592:0", "0"]});
    if (group.status !== "NLN" || session.contacts.has("member-only@example.invalid")) {
      throw new Error("Circle-only presence leaked into the contact list.");
    }
    session.receive({command:"NFY", args:["DEL"], payload:encoded(
      "Routing: 1.0\r\nTo: 1:local@example.invalid\r\nFrom: 9:" + circle + "\r\n\r\nReliability: 1.0\r\nStream: 0\r\n\r\n" +
      "Notification: 1.0\r\nNotifNum: 2\r\nUri: /circle/roster(IM)/user(1:member-only@example.invalid)\r\n" +
      "NotifType: Partial\r\nContent-Type: application/circles+xml\r\nContent-Length: 0\r\n\r\n")});
    if (group.status !== "FLN" || group.participants.includes("member-only@example.invalid")) {
      throw new Error("Circle departure left a stale participant online.");
    }
    session.receive({command:"NFY", args:["DEL"], payload:encoded(
      "Routing: 1.0\r\nFrom: 9:" + circle + "\r\n\r\nReliability: 1.0\r\n\r\nNotification: 1.0\r\nUri: /circle\r\n\r\n")});
    if (session.circles.has(circle) || !group.removed || group.listMask) throw new Error("Circle deletion stayed visible.");
    await session.refreshContacts();
    if (!session.circles.has(circle) || group.removed || !(group.listMask & 1)) {
      throw new Error("A restored Circle still looked removed to the buddy list.");
    }
    const remote = "12345678-1234-5678-1234-567800000002";
    if (session.devices.get(remote) !== "Laptop") throw new Error("Remote endpoint missing.");
    for (const id of [session.device, "not-a-device", "12345678-1234-5678-1234-567800000001"]) {
      let rejected = false;
      try { await session.signOutDevice(id); } catch { rejected = true; }
      if (!rejected) throw new Error("Invalid device sign-out accepted.");
    }
    const pending = session.signOutDevice(remote);
    if (pending !== session.signOutDevice(remote)) throw new Error("Duplicate sign-out issued.");
    await pending;
    if (session.devices.has(remote)) throw new Error("Sign-out was reported before the endpoint left.");
    await session.setPresence("BSY", "☕");
    if (await signout !== "remote-signout") throw new Error("Remote sign-out did not disconnect.");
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
                body = self.rfile.read(int(args[-1])) if command in {"UUX", "QRY", "ADL", "SDG", "UUN"} else b""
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
                        circle = "00000000-0000-0000-0009-123456789012@live.com"
                        roster_xml = ("<circle><roster><id>IM</id><user><id>1:local@example.invalid</id></user>"
                                      "<user><id>1:peer@example.invalid</id></user></roster></circle>")
                        roster = (f"Routing: 1.0\r\nTo: 1:local@example.invalid\r\nFrom: 9:{circle}\r\n\r\n"
                                  "Reliability: 1.0\r\nStream: 0\r\n\r\nPublication: 1.0\r\nUri: /circle\r\n"
                                  "NotifType: Partial\r\nContent-Type: application/circles+xml\r\n"
                                  f"Content-Length: {len(roster_xml)}\r\n\r\n{roster_xml}").encode()
                        self.wfile.write(f"NFY PUT {len(roster)}\r\n".encode() + roster)
                        self.wfile.write(f"ILN {tx} BSY 1:peer@example.invalid;via=9:{circle} 1 Peer 2684354592:0 0\r\n".encode())
                        data = (f"Routing: 1.0\r\nTo: 9:{circle}\r\n"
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
                elif command == "UUN":
                    assert body == b"goawyplzthxbye"
                    assert args[1:3] == ["local@example.invalid;{12345678-1234-5678-1234-567800000002}", "4"]
                    reply = f"UUN {tx} OK\r\nUBX 1:local@example.invalid 0"
                elif command == "CHG":
                    assert verified_challenge
                    if not self.server.online:
                        data = "<Data><PSM>héllo</PSM></Data>".encode()
                        self.wfile.write(b"ILN 0 AWY 1:peer@example.invalid 12345 2684354560:32 %3Cmsnobj%20Type%3D%223%22%2F%3E\r\n")
                        self.wfile.write(b"NLN NLN 1:blocked@example.invalid Blocked 0:0 0\r\n")
                        self.wfile.write(b"FLN 1:peer@example.invalid;via=9:other@example.invalid\r\n")
                        self.wfile.write(f"UBX 1:peer@example.invalid {len(data)}\r\n".encode() + data[:10])
                        self.wfile.write(data[10:])
                        self_id = "12345678-1234-5678-1234-567812345678"
                        laptop_id = "12345678-1234-5678-1234-567800000002"
                        data = f'<Data><PrivateEndpointData id="{{{laptop_id}}}"><EpName>Laptop</EpName></PrivateEndpointData></Data>'.encode()
                        self.wfile.write(f"UBX 1:local@example.invalid {len(data)}\r\n".encode() + data)
                        for sender, id, action in [("peer", laptop_id, "4"), ("local", self_id, "8"), ("local", laptop_id, "1")]:
                            self.wfile.write(f"UBN {sender}@example.invalid;{{{id}}} {action} 14\r\ngoawyplzthxbye".encode())
                        self.server.online = True
                    else:
                        assert args[1] == "BSY"
                    reply = f"CHG {tx} {args[1]} 0:0 0"
                    if args[1] == "BSY":
                        reply += "\r\nUBN local@example.invalid;{12345678-1234-5678-1234-567800000003} 4 14\r\ngoawyplzthxbye"
                        self.wfile.write(reply.encode())
                        continue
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
