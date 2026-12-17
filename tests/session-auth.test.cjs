"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

globalThis.MsnpCircles = class {};
require("../addon/session.js");

for (const rejectProof of [false, true]) {
  test("MSNP 911 during " + (rejectProof ? "proof submission rejects credentials" : "negotiation keeps its protocol error"), async () => {
    let ticketRequests = 0;
    globalThis.MsnpAuth = {async authenticate() {
      ticketRequests++;
      return {ticket: "synthetic-ticket", proof: "synthetic-proof"};
    }};
    globalThis.MsnpTransport = {async connect() {
      return {
        close() {},
        send() {},
        async request(command, args) {
          if (command === "VER") return {args: ["1", "MSNP18"]};
          if (command === "CVR") return {};
          assert.equal(command, "USR");
          if (rejectProof && args[1] === "I") return {command, args: ["3", "SSO", "S", "MBI", "nonce"]};
          assert.equal(args[1], rejectProof ? "S" : "I");
          throw Object.assign(new Error("MSNP server returned error 911."), {code: 911});
        },
      };
    }};
    const session = new MsnpSession({username: "owner@example.invalid", password: "fixture", deviceId: "fixture",
      endpoints: {host: "messenger.example.invalid", port: 1863, tls: true, authUrl: "https://login.example.invalid"}});
    await assert.rejects(session.connect(), {code: rejectProof ? "auth" : 911});
    assert.equal(ticketRequests, rejectProof ? 1 : 0);
  });
}

test("only another known endpoint can announce an own-picture removal", async () => {
  const username = "self@example.invalid";
  const deviceId = "11111111-1111-1111-1111-111111111111";
  const other = "22222222-2222-2222-2222-222222222222";
  const session = new MsnpSession({username, deviceId});
  const presence = (source, object) => session.receive({command:"NLN", args:["NLN", source, "Self", "0:0", object]});
  presence(username, "0");
  presence(username + ";{" + deviceId + "}", "0");
  presence(username + ";bad", "0");
  assert.equal(session.ownAnnouncement, undefined);
  presence(username + ";{" + other + "}", "0");
  assert.equal(await session.siblingPicture(), undefined);
  session.devices.set(other, "Laptop");
  assert.equal(await session.siblingPicture(), null);
  assert.equal(session.contacts.size, 0);
});
