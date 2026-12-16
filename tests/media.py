"""Verify MSNObject metadata, authorization, and P2P playback asset downloads in Thunderbird."""
from pathlib import Path
import sys
import tempfile

from lifecycle import launch
from soap import SETUP


TEST = r"""
(async () => {
  const from = "owner@example.invalid", to = "peer@example.invalid";
  const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT1kAAAAASUVORK5CYII="), c => c.charCodeAt(0));
  for (const version of [1, 2]) {
    const idA = "11111111-1111-1111-1111-111111111111", idB = "22222222-2222-2222-2222-222222222222";
    const sender = new MsnpTransfers({username:from, endpointId:idA, emit(){}});
    const receiver = new MsnpTransfers({username:to, endpointId:idB, emit(){}});
    const address = (email,id) => version === 1 ? email : email + ";{" + id + "}";
    const left = address(from,idA), right = address(to,idB);
    const a = {key:to,peer:to,members:new Set([to]),devices:new Map(version===2 ? [[to,right]] : [])};
    const b = {key:from,peer:from,members:new Set([from]),devices:new Map(version===2 ? [[from,left]] : [])};
    const route = (target, board, email, source, destination) => (_, data) => {
      setTimeout(() => target.receive(board,email,new Map([["p2p-src",source],["p2p-dest",destination]]),data), 0);
    };
    a.sendP2P = route(receiver,b,from,left,right);
    b.sendP2P = route(sender,a,to,right,left);
    try {
      const meta = MsnpMedia.descriptor(await sender.store.publish(2,png));
      let denied = false;
      try { await receiver.requestObject(b,meta); } catch { denied = true; }
      if (!denied) throw new Error("Unauthorized object served.");
      sender.store.authorize(meta,to);
      const result = await receiver.requestObject(b,meta);
      if (result.length !== png.length || result.some((byte,i)=>byte !== png[i]))
        throw new Error("Object bytes differ under P2P v" + version);
      let invalid = false;
      try { MsnpMedia.inspect(2,new TextEncoder().encode("<svg/>")); } catch { invalid = true; }
      if (!invalid) throw new Error("Untrusted media was accepted.");
    } finally {
      sender.boardClosed(a);
      receiver.boardClosed(b);
    }
  }
  const owner = "same@example.invalid";
  const id1 = "11111111-1111-1111-1111-111111111111", id2 = "22222222-2222-2222-2222-222222222222";
  const a = new MsnpTransfers({username:owner, endpointId:id1, emit(){}});
  const b = new MsnpTransfers({username:owner, endpointId:id2, emit(){}});
  const incoming = {key:to, peer:to, members:new Set([to])};
  const outgoing = {key:owner, peer:owner, members:new Set(), devices:new Map()};
  function relay(target, board, sourceId) {
    return (dest, packet) => setTimeout(() => target.receive(board, owner, new Map([
      ["p2p-src", owner + ";{" + sourceId + "}"], ["p2p-dest", dest]
    ]), packet), 0);
  }
  incoming.sendP2P = relay(b, outgoing, id1);
  outgoing.sendP2P = relay(a, incoming, id2);
  try {
    const gif = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAAKAAAALAAAAAABAAEAAAIBTCwAAAAAAQABAAACAUQAOw=="), c => c.charCodeAt(0));
    const meta = MsnpMedia.descriptor(await a.store.publish(3, gif, {pinPicture:true}));
    a.store.confirmPicture();
    const received = await b.requestObject(outgoing, meta, id1);
    if (MsnpMedia.base64(gif) !== MsnpMedia.base64(received)) throw new Error("Sibling GIF changed");
    a.store.confirmPicture();
    let denied = false;
    try { await b.requestObject(outgoing, meta, id1); } catch { denied = true; }
    if (!denied) throw new Error("Cleared picture was still served");
  } finally {
    a.boardClosed(incoming);
    b.boardClosed(outgoing);
  }
  const frames = [];
  const chat = new MsnpChats({username:from,endpointId:"00000000-0000-0000-0000-000000000001",emit(){}});
  chat.boardFor = async () => ({key:to,peer:to,send: async frame => frames.push(new TextDecoder().decode(frame))});
  const cab = new Uint8Array(36);
  cab.set(new TextEncoder().encode("MSCF"));
  new DataView(cab.buffer).setUint32(8,cab.length,true);
  const stamp = "A".repeat(2400);
  await chat.sendWink(to,cab,{name:"Bow",stamp});
  const encoded = frames.map(frame => frame.split("\r\n\r\n")[1]).join("");
  if (frames.length < 2 || !encoded.includes('Friendly="QgBvAHcAAAA="') ||
      !encoded.includes('stamp="' + stamp + '"')) throw new Error("Missing signed default wink metadata");
})()
"""

if __name__ == "__main__":
    binary = Path(sys.argv[1]).resolve(strict=True)
    addon = Path(__file__).resolve().parents[1] / "addon"
    sources = [(addon/name).read_text(encoding="utf-8") for name in ("p2p.js", "media.js", "transfers.js", "chats.js")]
    with tempfile.TemporaryDirectory(prefix="msnp-media-") as tmp, launch(binary, Path(tmp)) as client:
        result = client.send("WebDriver:ExecuteAsyncScript", {
            "script": SETUP, "args":[sources, TEST], "sandbox":"system", "newSandbox":True,
        })["value"]
        if result != "passed":
            raise AssertionError(result)
    print("MSNObject authorization and transfer passed for P2P v1 and v2.")
