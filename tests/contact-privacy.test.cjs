"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

globalThis.MsnpCircles = class {};
require("../addon/session.js");

for (const retryBlocked of [true, false]) {
  test("a failed privacy update reconciles the current choice on " + (retryBlocked ? "Block" : "Unblock"), async () => {
    const email = "peer@example.invalid";
    let listMask = 3;
    const soap = [], wire = [];
    globalThis.MsnpRoster = {async membership({role, remove}) {
      const bit = role === "Block" ? 4 : 2;
      soap.push([role, Boolean(remove)]);
      listMask = remove ? listMask & ~bit : listMask | bit;
    }};
    const session = new MsnpSession({username:"owner@example.invalid", deviceId:"fixture"});
    session.connected = true;
    session.readRoster = async () => session.contacts.set(email, {listMask});
    let fail = true;
    session.publish = async (verb, [contact]) => {
      wire.push([verb, contact.listMask]);
      if (verb === "ADL" && fail) {
        fail = false;
        throw new Error("Notification update timed out");
      }
    };
    await assert.rejects(session.setBlocked(email, true), /timed out/);
    assert.deepEqual(soap, [["Allow", true], ["Block", false]]);
    if (!retryBlocked) listMask = 3; // A second client changed the SOAP membership.
    await session.setBlocked(email, retryBlocked);
    assert.deepEqual(soap, [["Allow", true], ["Block", false]]);
    assert.deepEqual(wire, [["RML", 2], ["ADL", 4],
      retryBlocked ? ["RML", 2] : ["RML", 4],
      retryBlocked ? ["ADL", 4] : ["ADL", 2]]);
    assert.equal(session.pendingPrivacyUpdates.size, 0);
  });
}
