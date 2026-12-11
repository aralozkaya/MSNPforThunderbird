"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
require("../addon/p2p.js");
require("../addon/transfers.js");

for (const version of [1, 2]) {
  test("switchboard relay transfers bytes using P2P v" + version, async () => {
    const left = "sender@example.invalid", right = "receiver@example.invalid";
    const leftId = "11111111-1111-1111-1111-111111111111", rightId = "22222222-2222-2222-2222-222222222222";
    const local = (name, id) => version === 2 ? name + ";{" + id + "}" : name;
    const from = local(left, leftId), to = local(right, rightId);
    const pending = [], received = [], events = [];
    const send = new MsnpTransfers({username: left, endpointId: leftId, emit: (name, data) => events.push([name,data])});
    const receive = new MsnpTransfers({username: right, endpointId: rightId, emit: (name, data) => events.push([name,data])});
    const boardA = {key:right, peer:right, members:new Set([right]), devices:new Map(version === 2 ? [[right,to]] : [])};
    const boardB = {key:left, peer:left, members:new Set([left]), devices:new Map()};
    boardA.sendP2P = (_, bytes) => pending.push(() => receive.receive(boardB,left,new Map([["p2p-src",from],["p2p-dest",to]]),bytes));
    boardB.sendP2P = (_, bytes) => pending.push(() => send.receive(boardA,right,new Map([["p2p-src",to],["p2p-dest",from]]),bytes));
    const flush = async () => {
      for (let i = 0; i < 30; i++) {
        while (pending.length) pending.shift()();
        await new Promise(resolve => setImmediate(resolve));
      }
    };
    const data = Buffer.from("Unicode 🌐 file data".repeat(300));
    const token = id => events.findLast(([kind,state]) => kind === "fileOffer" && state.id === id)[1].offerToken;
    try {
      await assert.rejects(send.offer(boardA, {name:"empty.txt",size:0}), /empty file/);
      await send.offer(boardA, {name:"example.txt",size:data.length,read:async (offset,count)=>data.subarray(offset,offset+count)});
      await flush();
      const offer = events.find(([name]) => name === "fileOffer")?.[1];
      assert.ok(offer);
      const live = receive.calls.get(offer.id);
      await receive.control(live.bridge, {
        id: offer.id, first: "BYE MSNMSGR:" + to + " MSNSLP/1.0", session: live.session + 1,
        headers: new Map([["to", "<msnmsgr:" + to + ">"], ["from", "<msnmsgr:" + from + ">"]]),
      });
      assert.equal(receive.calls.get(offer.id), live);
      let finished = false;
      let staleAborted = false;
      await assert.rejects(receive.accept(offer.id, {abort:async()=>{staleAborted=true;}}, Symbol()), /invitation has ended/);
      assert.equal(staleAborted, true);
      await receive.accept(offer.id, {
        write:async bytes=>received.push(Buffer.from(bytes)),finish:async()=>{finished=true;},abort:async()=>{},
      }, offer.offerToken);
      await flush();
      assert.equal(finished,true);
      assert.deepEqual(Buffer.concat(received),data);
      assert.ok(events.some(([name,state])=>name==="fileState" && state.outgoing && state.status==="complete"));
      const declined = await send.offer(boardA, {
        name:"decline.txt", size:data.length, read:async () => assert.fail("Read before peer accepted"),
      });
      await flush();
      await receive.cancel(declined, token(declined));
      await flush();
      assert.ok(events.some(([name,state])=>name==="fileState" && state.id===declined &&
        state.outgoing && state.status==="declined"));

      const rejected = await send.offer(boardA, {
        name:"write-failure.txt", size:data.length, read:async (offset,count)=>data.subarray(offset,offset+count),
      });
      await flush();
      await receive.accept(rejected, {
        write: async () => {},
        finish: async () => { throw new Error("Destination disappeared"); },
        abort: async () => { throw new Error("Cleanup failed"); },
      }, token(rejected));
      await flush();
      const terminal = id => events.filter(([kind,state]) => kind === "fileState" && state.id === id);
      assert.ok(terminal(rejected).some(([,state])=>state.outgoing && state.status === "delivery unconfirmed"));
      assert.ok(terminal(rejected).some(([,state])=>!state.outgoing && state.status === "failed"));

      const racing = await send.offer(boardA, {
        name:"saving.txt", size:data.length, read:async (offset,count)=>data.subarray(offset,offset+count),
      });
      await flush();
      let release;
      await receive.accept(racing, {
        write: async () => {},
        finish: () => new Promise(resolve => { release = resolve; }),
        abort: async () => assert.fail("A finalizing file should never be removed"),
      }, token(racing));
      await flush();
      assert.equal(typeof release, "function");
      const cancel = receive.cancel(racing, token(racing));
      release();
      await cancel;
      await flush();
      assert.ok(terminal(racing).some(([,state])=>!state.outgoing && state.status === "complete"));
      assert.ok(!terminal(racing).some(([,state])=>state.status === "cancelled"));
    } finally {
      send.boardClosed(boardA);
      receive.boardClosed(boardB);
    }
  });
}

test("an old file offer cannot be accepted or remove a replacement", async () => {
  globalThis.Ci = {nsIFilePicker:{}};
  globalThis.MsnpChatControls = {refresh() {}};
  require("../addon/fileDialogs.js");
  const conv = {offers:new Map(), writeMessage() {}};
  const old = {id:"fixture", name:"old.txt", status:"transferring", offerToken:Symbol()};
  const replacement = {...old, name:"new.txt", status:"offered", offerToken:Symbol()};
  MsnpFileDialogs.handle(conv, "fileState", old);
  MsnpFileDialogs.handle(conv, "fileOffer", replacement);
  MsnpFileDialogs.handle(conv, "fileState", {...old, status:"cancelled"});
  assert.equal(conv.offers.get("fixture"), replacement);
  await assert.rejects(MsnpFileDialogs.accept(conv, "fixture", old.offerToken), /no longer pending/);
  MsnpFileDialogs.handle(conv, "fileState", {...replacement, status:"cancelled"});
  assert.equal(conv.offers.size, 0);
});
