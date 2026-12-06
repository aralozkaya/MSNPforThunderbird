"""Exercise a real Thunderbird switchboard socket against a synthetic peer."""
import argparse
from pathlib import Path
import socketserver
import tempfile
import threading

from lifecycle import launch


class SwitchboardPeer(socketserver.StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(20)
        try:
            while line := self.rfile.readline(8192):
                cmd, trid, *args = line.decode("utf-8").strip().split()
                body = self.rfile.read(int(args[-1])) if cmd == "MSG" else b""
                self.server.commands.append(cmd)
                if cmd == "USR":
                    self.wfile.write(f"USR {trid} OK owner@example.invalid Owner\r\n".encode())
                elif cmd == "CAL":
                    self.wfile.write(f"CAL {trid} RINGING 42\r\n".encode())
                    if args[0] != "owner@example.invalid":
                        self.wfile.write(f"JOI {args[0]} Peer\r\n".encode())
                elif cmd == "MSG":
                    if args[0] == "A":
                        self.wfile.write(f"ACK {trid}\r\n".encode())
                    self.wfile.write(f"MSG peer@example.invalid Peer {len(body)}\r\n".encode() + body)
                else:
                    raise AssertionError(f"Unexpected switchboard command {cmd}")
        except Exception as error:
            self.server.errors.append(error)


def check(binary):
    root = Path(__file__).resolve().parents[1]
    source = "\n".join((root / "addon" / name).read_text(encoding="utf-8")
                       for name in ("transport.js", "chats.js"))
    script = source + """
      const [port, done] = arguments;
      let chats;
      async function run() {
        const events = [];
        const peer = 'peer@example.invalid';
        const text = 'héllo 🐈 ' + '😺'.repeat(540);
        const wanted = ['message', 'typing', 'nudge', 'group'];
        let wake;
        const all = new Promise(resolve => { wake = resolve; });
        chats = new MsnpChats({username:'owner@example.invalid', endpointId:'20ef4cd5-2ae2-481a-9caf-b76d05b799ee',
          uuid: () => 'abababab-1234-1234-1234-123456789abc',
          requestNS: async () => ({command:'XFR',args:['10','SB','127.0.0.1:'+port,'CKI','simulated']}),
          emit(name, data) { events.push({name, data}); if (wanted.every(n => events.some(e => e.name === n))) wake(); }
        });
        await chats.sendText(peer, text);
        await chats.sendTyping(peer);
        await chats.sendNudge(peer);
        await chats.invite(peer, 'friend@example.invalid');
        await all;
        return events.length === wanted.length && events.find(e => e.name === 'message').data.text === text &&
          events.find(e => e.name === 'group').data.participants.includes('friend@example.invalid');
      }
      run().then(ok => { chats.close(); done(ok); }, e => {chats?.close(); done(String(e));});
    """
    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), SwitchboardPeer) as server:
        server.errors = []
        server.commands = []
        worker = threading.Thread(target=server.serve_forever)
        worker.start()
        try:
            with tempfile.TemporaryDirectory() as temporary, launch(binary, Path(temporary)) as client:
                result = client.send("WebDriver:ExecuteAsyncScript", {
                    "script": script, "args": [server.server_address[1]],
                    "sandbox": "system", "newSandbox": True,
                })["value"]
                if result is not True:
                    raise AssertionError(result)
                print("Native switchboard socket passed", *client.execute("version"))
        finally:
            server.shutdown()
            worker.join()
    if server.errors:
        raise server.errors[0]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    check(parser.parse_args().binary.resolve())
