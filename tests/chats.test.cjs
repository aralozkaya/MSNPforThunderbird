"use strict";

const assert = require("node:assert/strict");
const {test} = require("node:test");
require("../addon/transport.js");
require("../addon/chats.js");

const me = "owner@example.invalid";
const peer = "peer@example.invalid";
const friend = "friend@example.invalid";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup(override = {}) {
  const events = [];
  const ns = [];
  const writes = [];
  const uuids = ["test-group", "test-message"];
  let remote;
  const chats = new MsnpChats({
    username: me, endpointId: "CLIENT-GUID", uuid: () => uuids.shift(),
    emit(name, data) { events.push({name, ...data}); },
    async requestNS(command, args) {
      ns.push({command, args});
      return {command: "XFR", args: ["4", "SB", "example.invalid:1864", "CKI", "fake"]};
    },
    sendNS(command, args, payload, onError) { ns.push({command, args, payload, onError}); },
    async connectSocket(options) {
      remote = options;
      return {
        async request(command, args, payload) {
          writes.push({command, args, payload});
          if (command === "ANS") remote.onFrame({command: "IRO", args: ["1", "1", "1", peer, "Peer"]});
          if (command === "CAL" && args[0] !== me) {
            if (override.calError) throw Object.assign(new Error("Denied"), {code: override.calError});
            remote.onFrame({command: "JOI", args: [args[0], "Buddy"]});
          }
          if (command === "MSG") return {command: override.nak ? "NAK" : "ACK", args: ["12"]};
          return {command, args: ["1", "OK"]};
        },
        dispatch(command, args, payload) { writes.push({command, args, payload}); },
        close() { remote.onClose(); },
      };
    },
  });
  const incoming = (command, args, payload = null) => remote.onFrame({command, args, payload});
  return {chats, ns, events, writes, incoming};
}

test("concurrent messages use one authenticated board and deliver each Unicode body", async () => {
  const {chats, ns, writes, events, incoming} = setup();
  await Promise.all([chats.sendText(peer, "héllo 😺"), chats.sendText(peer, "two")]);
  assert.equal(ns.length, 1);
  assert.deepEqual(writes.map(frame => frame.command), ["USR", "CAL", "CAL", "MSG", "MSG"]);
  assert.deepEqual(writes[0].args, [me + ";{CLIENT-GUID}", "fake"]);
  assert.deepEqual(writes.slice(1, 3).map(frame => frame.args[0]), [me, peer]);
  for (const frame of writes.slice(3)) incoming("MSG", [peer, "Peer"], frame.payload);
  assert.deepEqual(events.map(event => event.text), ["héllo 😺", "two"]);
  await chats.sendTyping(peer);
  await chats.sendTyping(peer);
  await chats.sendNudge(peer);
  for (const frame of writes.slice(5)) incoming("MSG", [peer, "Peer"], frame.payload);
  assert.deepEqual(events.slice(2).map(event => event.name), ["typing", "nudge"]);
  chats.close();
});

test("byte-sized chunks reassemble text even when a UTF-8 character spans frames", async () => {
  const {chats, writes, incoming, events} = setup();
  const text = "a" + "🐈".repeat(750);
  await chats.sendText(peer, text);
  const frames = writes.filter(frame => frame.command === "MSG");
  assert.equal(frames.length, 3);
  for (const frame of frames) {
    assert.ok(frame.payload.length <= 1664);
    incoming("MSG", [peer], frame.payload);
  }
  assert.equal(events.length, 1);
  assert.equal(events[0].text, text);
  chats.close();
});

test("incoming ANS and IRO, duplicate device joins, group transition, invite and leave", async () => {
  const {chats, writes, incoming, events} = setup();
  chats.receive({command: "RNG", args: ["42", "example.invalid:1864", "CKI", "fake", peer, "Peer"]});
  await tick();
  assert.deepEqual(writes[0], {command: "ANS", args: [me + ";{CLIENT-GUID}", "fake", "42"], payload: undefined});
  incoming("JOI", [peer + ";{device}"]);
  assert.equal(events.length, 0);
  await chats.invite(peer, friend);
  const [group] = events;
  assert.equal(group.name, "group");
  assert.equal(group.previous, peer);
  assert.deepEqual(group.participants, [peer, friend]);
  incoming("BYE", [friend + ";{device}"]);
  assert.equal(events.length, 1);
  incoming("BYE", [friend]);
  assert.deepEqual(events[1].participants, [peer]);
  await chats.sendText(group.conversation, "ok");
  chats.leave(group.conversation);
  await assert.rejects(chats.sendText(group.conversation, "late"), /ended/);
});

test("UUM offline fallback only on CAL 217 before submission", async () => {
  const {chats, ns, events} = setup({calError: 217});
  await chats.sendText(peer, "offline 🐈");
  const send = ns.find(frame => frame.command === "UUM");
  assert.deepEqual(send.args, [peer, "1", "1"]);
  assert.ok(decoder.decode(send.payload).endsWith("\r\n\r\noffline 🐈"));
  send.onError(new Error("Rejected"));
  assert.equal(events[0].name, "chatError");
  await assert.rejects(chats.sendText(peer, "🐈".repeat(301), {offline: true}), /1200 UTF-8 bytes/);
  const denied = setup({nak: true});
  await assert.rejects(denied.chats.sendText(peer, "test"), /rejected/);
  assert.equal(denied.ns.filter(frame => frame.command === "UUM").length, 0);
  const timeout = setup({calError: 911});
  await assert.rejects(timeout.chats.sendText(peer, "test"), /Denied/);
  assert.equal(timeout.ns.filter(frame => frame.command === "UUM").length, 0);
  chats.close();
  denied.chats.close();
  timeout.chats.close();
});

test("unified text received through the notification server preserves sender", () => {
  const {chats, events} = setup();
  chats.receive({command: "UBM", args: [peer, "1", "1"],
    payload: encoder.encode("MIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\nhello")});
  assert.deepEqual(events[0], {name: "message", sender: peer, conversation: peer, text: "hello", offline: false});
  chats.close();
});
