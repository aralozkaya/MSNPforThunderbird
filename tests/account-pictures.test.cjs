"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");

const peer = "buddy@example.invalid";
const owner = "owner@example.invalid";
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup({requestObject, supportStorage = false, conflictAnswer, rejectStorageWrite = false,
                storedCopy, matches, rejectPresence = false, requestPassword, confirmLegacy, signIn, lookupLogins} = {}) {
  const authUrl = "https://example.invalid";
  const flags = {
    STATUS_AVAILABLE: 7, STATUS_UNAVAILABLE: 6, STATUS_AWAY: 5, STATUS_IDLE: 4, STATUS_OFFLINE: 1, STATUS_INVISIBLE: 2,
  };
  const calls = [];
  const passwords = [];
  const intervals = new Map();
  const prefs = new Map([["credentialOrigin", authUrl]]);
  const picture = new Uint8Array([1, 2, 3]);
  let remote = null;
  const nsIFileURL = {};
  const globalUserStatus = {getUserIcon: () => ({
    QueryInterface(interfaceId) {
      assert.equal(interfaceId, nsIFileURL);
      return {file: {path: "profile-icon.png"}};
    },
  })};
  const context = {
    URL, AbortController,
    atob,
    crypto: webcrypto,
    Ci: {imIStatusInfo: flags, prplIAccount: {NO_ERROR: 0, ERROR_AUTHENTICATION_FAILED: 4}, nsIFileURL},
    ChromeUtils: {importESModule(uri) {
      if (uri.endsWith("IMServices.sys.mjs")) return {IMServices:{core:{globalUserStatus}}};
      return {GenericAccountBuddyPrototype: {}, GenericAccountPrototype: {
        _init(protocol, account) {
          this.protocol = protocol;
          this.imAccount = account;
          this.name = account.name;
          this.prefs = {
            prefHasUserValue: key => prefs.has(key),
            getStringPref: (key, fallback) => prefs.get(key) ?? fallback,
            setStringPref: (key, value) => prefs.set(key, value),
            getBoolPref: (key, fallback) => prefs.get(key) ?? fallback,
            setBoolPref: (key, value) => prefs.set(key, value),
            getIntPref: (key, fallback) => prefs.get(key) ?? fallback,
            setIntPref: (key, value) => prefs.set(key, value),
            clearUserPref: key => prefs.delete(key),
          };
        },
        getBool: key => prefs.get(key) ?? key === "syncPicture",
        reportConnecting() { this.connecting = true; },
        reportConnected() { this.connecting = false; this.connected = true; },
        reportDisconnecting(reason) { this.imAccount.connectionErrorReason = reason; },
        reportDisconnected() { this.connected = false; this.connecting = false; },
        WARN(message) { calls.push(["warn", message]); },
      }};
    }},
    MsnpChatControls: {refresh() {}},
    MsnpSettings: {read: () => ({authUrl})},
    MsnpMedia: {descriptor: () => ({type:3}), base64: bytes => Buffer.from(bytes).toString("base64")},
    MsnpProfile: {
      cleared: () => false,
      matches: matches || (async (a, b) => a === b),
      snapshot: async () => ({profileId:"test", bytes:remote}),
      raster: bytes => ({bytes, dataURI:"data:image/png;base64,test"}),
      read: async () => ({profileId:"test", avatarUrl: remote && "https://example.invalid/avatar"}),
      readAvatar: async () => ({bytes: remote}),
      async setAvatar(options) {
        calls.push(["storage", options.bytes]);
        if (rejectStorageWrite) throw new Error("Storage write rejected");
        remote = storedCopy && options.bytes ? storedCopy : options.bytes;
        return remote;
      },
    },
    MsnpSession: class {
      constructor({password, onAuthenticated}) {
        passwords.push(password);
        this.signIn = async () => {
          await signIn?.(password);
          onAuthenticated();
        };
        this.chats = {async requestObject(name, descriptor, options) {
          calls.push(["download", name, descriptor, options.background]);
          return requestObject ? requestObject(descriptor) : picture;
        }};
        if (supportStorage) this.profileOptions = {url:"https://example.invalid/storage", ticket:"fixture"};
      }
      async connect() { await this.signIn(); }
      disconnect() {}
      async setPicture(bytes) {
        calls.push(["presence", bytes]);
        if (rejectPresence) throw new Error("Presence timed out");
      }
      async setDisplayName() {}
    },
    Services: {
      uuid: {generateUUID: () => "{mock}"},
      wm: {getMostRecentWindow: () => conflictAnswer !== undefined ? {} : null},
      prompt: {
        confirmEx(win, title, message) {
          if (title === "Use saved Messenger password?") return confirmLegacy(message);
          calls.push(["conflict"]);
          return conflictAnswer;
        },
        promptPassword(win, title, message, entry, label, remember) {
          entry.value = requestPassword(message, remember);
          return Boolean(entry.value);
        },
      },
      logins: {async searchLoginsAsync() {
        if (lookupLogins) return lookupLogins();
        return [{username: adapter.normalizedName, password: adapter.imAccount.password}];
      }},
    },
    IOUtils: {async read(path) { assert.equal(path,"profile-icon.png"); return picture; }},
    setTimeout,
    setInterval(callback, ms) { intervals.set(1,{callback,ms}); return 1; },
    clearInterval(id) { intervals.delete(id); },
  };
  vm.createContext(context);
  vm.runInContext(readFileSync("addon/profileSync.js","utf8"),context);
  vm.runInContext(readFileSync("addon/account.js","utf8"),context);
  const adapter = context.MsnpAccount({active:true,accounts:new Set()}, {id: "prpl-msnp18"}, {
    name:owner, connectionErrorReason:0, statusInfo:{statusType:flags.STATUS_AVAILABLE}, save() {},
  });
  adapter.buddies.set(peer,{setStatus() {}});
  adapter.contacts.set(peer,{avatarDescriptor:"picture-a", status:"NLN", listMask:1});
  return {adapter,calls,intervals,prefs,globalUserStatus,picture,passwords,profile:context.MsnpProfile,changeServer: bytes => {remote = bytes;}};
}

test("online avatars appear in the contact row on login, every ten minutes and on manual refresh", async () => {
  const {adapter,calls,intervals} = setup();
  adapter.startSession("fixture");
  await tick();
  assert.deepEqual(calls[0],["download",peer,"picture-a",true]);
  assert.equal(adapter.buddies.get(peer).buddyIconFilename,"data:image/png;base64,test");
  assert.equal(intervals.get(1).ms,600000);
  intervals.get(1).callback();
  await tick();
  await adapter.downloadAvatar(peer);
  assert.deepEqual(calls.filter(([kind]) => kind === "download").map(call => call[3]),[true,true,false]);
  adapter.disconnect();
  assert.equal(intervals.size,0);
});

test("an in-flight avatar is reused by manual refresh and discarded after disconnect", async () => {
  let deliver;
  const {adapter,calls,picture} = setup({requestObject: () => new Promise(resolve => {deliver=resolve;})});
  adapter.startSession("fixture");
  await tick();
  const manual = adapter.downloadAvatar(peer);
  adapter.disconnect();
  deliver(picture);
  await manual;
  assert.equal(calls.filter(([kind]) => kind === "download").length,1);
  assert.equal(adapter.buddies.get(peer).buddyIconFilename,undefined);
});

test("a native profile picture selection made offline publishes via storage and presence on login", async () => {
  const {adapter,calls,prefs,globalUserStatus,picture} = setup({supportStorage:true});
  adapter.queueGlobalPicture();
  assert.equal(prefs.get("pictureChosen"), true);
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  assert.deepEqual(calls.filter(call => call[0] !== "download"),[["storage",picture],["presence",picture]]);
  assert.ok(prefs.has("pictureSyncBaseline"));
  globalUserStatus.getUserIcon = () => null;
  adapter.queueGlobalPicture();
  await adapter.profileWrites;
  assert.deepEqual(calls.slice(-2),[["storage",null],["presence",null]]);
  adapter.disconnect();
});

test("a roaming change becomes an account override and does not change the global picture", async () => {
  const {adapter,calls,prefs,globalUserStatus,changeServer} = setup({supportStorage:true});
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  const incoming = new Uint8Array([4, 5, 6]);
  changeServer(incoming);
  adapter.refreshOwnPicture();
  await adapter.profileWrites;
  assert.equal(prefs.get("overridePicture"), "BAUG");
  assert.deepEqual(calls.at(-1), ["presence", incoming]);
  globalUserStatus.getUserIcon = () => null;
  adapter.queueGlobalPicture();
  await adapter.profileWrites;
  assert.deepEqual(calls.at(-1), ["presence", incoming]);
  await adapter.selectPicture(undefined);
  assert.equal(prefs.has("overridePicture"), false);
  assert.deepEqual(calls.slice(-2), [["storage", null], ["presence", null]]);
  adapter.disconnect();
});

test("a deferred conflict leaves both pictures intact and avoids repeating the prompt", async () => {
  const {adapter,calls,prefs,changeServer,picture} = setup({supportStorage:true, conflictAnswer: 2});
  changeServer(new Uint8Array([6]));
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  adapter.refreshOwnPicture();
  await adapter.profileWrites;
  assert.deepEqual(calls.filter(([kind]) => kind !== "download"), [["conflict"], ["presence", picture]]);
  assert.equal(prefs.has("overridePicture"), false);
  adapter.disconnect();
});

test("keeping the local picture resolves a conflict by uploading it once", async () => {
  const {adapter,calls,changeServer,picture} = setup({supportStorage:true, conflictAnswer: 0});
  changeServer(new Uint8Array([6]));
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  adapter.refreshOwnPicture();
  await adapter.profileWrites;
  assert.deepEqual(calls.filter(([kind]) => kind !== "download"),
    [["conflict"], ["storage", picture], ["presence", picture]]);
  adapter.disconnect();
});

test("disabling sync retains the local picture even when the server has another one", async () => {
  const {adapter,calls,changeServer,picture,prefs} = setup({supportStorage:true, conflictAnswer: 1});
  changeServer(new Uint8Array([6]));
  prefs.set("syncPicture", false);
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  assert.deepEqual(calls.filter(([kind]) => kind !== "download"), [["presence", picture]]);
  assert.equal(prefs.has("pictureSyncBaseline"), false);
  adapter.disconnect();
});

test("a service without roaming storage still advertises the native profile picture", async () => {
  const {adapter,calls,picture} = setup();
  adapter.queueGlobalPicture();
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  adapter.disconnect();
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  assert.deepEqual(calls.filter(call => call[0] !== "download"),[["presence",picture],["presence",picture]]);
  adapter.disconnect();
});

test("an unsaved replacement password is reused for a reconnect to the same origin", async () => {
  let prompts = 0;
  const {adapter,prefs,passwords} = setup({
    requestPassword(message, remember) { prompts++; assert.equal(remember.value, false); return "test replacement"; },
  });
  prefs.set("credentialOrigin", "");
  adapter.imAccount.password = "test previous";
  adapter.connect();
  await tick();
  adapter.disconnect();
  adapter.imAccount.connectionErrorReason = 0;
  adapter.connect();
  await tick();
  assert.deepEqual(passwords, ["test replacement", "test replacement"]);
  assert.equal(prompts, 1);
  assert.equal(adapter.imAccount.password, "test previous");
  adapter.disconnect();
});

test("a saved password is tried first, then a rejected password is replaced after acceptance", async () => {
  const prompts = [];
  const {adapter,prefs,passwords} = setup({
    requestPassword(message, remember) { prompts.push(message); remember.value = true; return "replacement"; },
    signIn: password => {
      if (password === "rejected") throw Object.assign(new Error("Fault"), {code: "auth"});
    },
  });
  adapter.imAccount.password = "rejected";
  adapter.connect();
  await tick();
  assert.deepEqual(passwords, ["rejected", "replacement"]);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /rejected your sign-in/);
  assert.equal(adapter.imAccount.password, "replacement");
  assert.equal(prefs.get("credentialOrigin"), "https://example.invalid");
  adapter.disconnect();
  adapter.connect();
  await tick();
  assert.deepEqual(passwords, ["rejected", "replacement", "replacement"]);
  assert.equal(prompts.length, 1);
  adapter.disconnect();
});

test("changing the sign-in origin asks for that origin's password", async () => {
  const {adapter,prefs,passwords} = setup({requestPassword: (message, remember) => {
    assert.match(message, /https:\/\/example\.invalid/);
    remember.value = false;
    return "other service password";
  }});
  prefs.set("credentialOrigin", "https://old.example.invalid");
  adapter.imAccount.password = "old service password";
  adapter.connect();
  await tick();
  assert.deepEqual(passwords, ["other service password"]);
  assert.equal(adapter.imAccount.password, "old service password");
  adapter.disconnect();
});

test("a legacy password is reused only after authorizing its configured origin", async () => {
  let choice = 2;
  let confirmations = 0;
  const {adapter,prefs,passwords} = setup({confirmLegacy(message) {
    assert.match(message, /https:\/\/example\.invalid/);
    confirmations++;
    return choice;
  }});
  prefs.delete("credentialOrigin");
  adapter.imAccount.password = "legacy password";
  adapter.connect();
  assert.deepEqual(passwords, []);
  assert.equal(prefs.has("credentialOrigin"), false);
  choice = 0;
  adapter.connect();
  await tick();
  assert.equal(prefs.get("credentialOrigin"), "https://example.invalid");
  adapter.disconnect();
  adapter.connect();
  await tick();
  assert.deepEqual(passwords, ["legacy password", "legacy password"]);
  assert.equal(confirmations, 2);
  adapter.disconnect();
});

test("choosing a new password for a legacy account never submits the unbound password", async () => {
  const {adapter,prefs,passwords} = setup({confirmLegacy: () => 1, requestPassword: () => "current service password"});
  prefs.delete("credentialOrigin");
  adapter.imAccount.password = "old service password";
  adapter.connect();
  await tick();
  assert.deepEqual(passwords, ["current service password"]);
  assert.equal(prefs.get("credentialOrigin"), "");
  adapter.disconnect();
});

test("a password rejected during reconnect loses its binding even if the save completed in flight", async () => {
  let finishSave, rejectReconnect;
  const saving = new Promise(resolve => { finishSave = resolve; });
  const reconnecting = new Promise((resolve, reject) => { rejectReconnect = reject; });
  let requests = 0;
  let prompts = 0;
  const {adapter,prefs,passwords} = setup({
    requestPassword(message, remember) { remember.value = true; return ++prompts === 1 ? "replacement" : ""; },
    lookupLogins: () => saving,
    signIn: () => ++requests === 2 ? reconnecting : undefined,
  });
  prefs.set("credentialOrigin", "");
  adapter.connect();
  await tick();
  adapter.disconnect();
  adapter.connect();
  finishSave([{username: adapter.normalizedName, password: "replacement"}]);
  await tick();
  assert.equal(prefs.get("credentialOrigin"), "https://example.invalid");
  rejectReconnect(Object.assign(new Error("Fault"), {code: "auth"}));
  await tick();
  assert.deepEqual(passwords, ["replacement", "replacement"]);
  assert.equal(prefs.get("credentialOrigin"), "");
  assert.equal(prompts, 2);
});

test("cancelling the replacement prompt leaves the account disconnected after one rejection", async () => {
  const {adapter,prefs,passwords} = setup({
    requestPassword: () => null,
    signIn: () => { throw Object.assign(new Error("Authentication failed"), {code: "auth"}); },
  });
  adapter.imAccount.password = "rejected";
  adapter.connect();
  await tick();
  assert.deepEqual(passwords, ["rejected"]);
  assert.equal(adapter.session, null);
  assert.equal(adapter.imAccount.connectionErrorReason, 4);
  assert.equal(prefs.get("credentialOrigin"), "");
});

test("a notification negotiation failure leaves the saved password available for another connection", async () => {
  let needsRetry = true;
  const {adapter,prefs,passwords} = setup({signIn: () => {
    if (needsRetry) throw Object.assign(new Error("MSNP server returned error 911."), {code: 911});
  }});
  adapter.imAccount.password = "saved password";
  adapter.connect();
  await tick();
  assert.deepEqual(passwords, ["saved password"]);
  assert.equal(adapter.session, null);
  assert.equal(adapter.imAccount.connectionErrorReason, 4);
  assert.equal(prefs.get("credentialOrigin"), "https://example.invalid");
  needsRetry = false;
  adapter.connect();
  await tick();
  assert.deepEqual(passwords, ["saved password", "saved password"]);
  assert.equal(adapter.connected, true);
  adapter.disconnect();
});

test("a rejected storage write still advertises the local picture without recording a baseline", async () => {
  const {adapter,calls,picture,prefs} = setup({supportStorage:true, rejectStorageWrite:true});
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  assert.deepEqual(calls.filter(([kind]) => kind === "presence"), [["presence", picture]]);
  assert.equal(prefs.has("pictureSyncBaseline"), false);
  adapter.disconnect();
});

test("the picture sync error identifies both failed storage and presence updates", async () => {
  const {adapter,calls,prefs} = setup({supportStorage:true, rejectStorageWrite:true, rejectPresence:true});
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  assert.match(calls.find(([kind]) => kind === "warn")[1], /Storage write rejected.*Presence timed out/);
  assert.equal(prefs.has("pictureSyncBaseline"), false);
  adapter.disconnect();
});

test("a confirmed thumbnail preserves the original across polls and reconnects", async () => {
  const storedCopy = new Uint8Array([7, 8, 9]);
  const {adapter, calls, picture, changeServer} = setup({supportStorage: true, storedCopy});
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  adapter.refreshOwnPicture();
  await adapter.profileWrites;
  adapter.disconnect();
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  assert.deepEqual(calls.filter(([kind]) => ["presence", "storage"].includes(kind)),
    [["storage", picture], ["presence", picture], ["presence", picture]]);
  changeServer(null);
  adapter.refreshOwnPicture();
  await adapter.profileWrites;
  assert.deepEqual(calls.at(-1), ["presence", null]);
  adapter.disconnect();
});

test("a sibling's original survives logout when storage holds its static frame", async () => {
  const original = new Uint8Array([7, 8, 9]);
  const tile = new Uint8Array([4, 5, 6]);
  const {adapter, calls, prefs, changeServer, globalUserStatus} = setup({supportStorage: true,
    matches: (a, b) => a === original && b === tile});
  globalUserStatus.getUserIcon = () => null;
  changeServer(tile);
  adapter.startSession("fixture");
  adapter.session.siblingPicture = async () => original;
  adapter.session.ownAnnouncement = {descriptor: "picture"};
  await tick();
  await adapter.profileWrites;
  adapter.session.siblingPicture = async () => undefined;
  adapter.refreshOwnPicture();
  await adapter.profileWrites;
  assert.equal(prefs.get("overridePicture"), "BwgJ");
  assert.deepEqual(calls.filter(([kind]) => ["presence", "storage", "conflict"].includes(kind)), [["presence", original]]);
  adapter.disconnect();
});

test("a rejected removal retains the saved original and its presence", async () => {
  const {adapter, calls, prefs, changeServer, picture} = setup({supportStorage: true, rejectStorageWrite: true});
  await adapter.selectPicture(picture);
  changeServer(picture);
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  await adapter.selectPicture(null);
  assert.equal(prefs.get("overridePicture"), "AQID");
  assert.equal(calls.filter(([kind]) => kind === "presence").length, 1);
  assert.deepEqual(calls.find(([kind]) => kind === "storage"), ["storage", null]);
  adapter.disconnect();
});

test("an explicit clear with an unreadable storage snapshot keeps the original and presence", async () => {
  const {adapter, profile, picture, calls, prefs} = setup({supportStorage:true});
  await adapter.selectPicture(picture);
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  profile.snapshot = async () => { throw new Error("snapshot unavailable"); };
  await adapter.selectPicture(null);
  assert.equal(prefs.get("overridePicture"), "AQID");
  assert.deepEqual(calls.filter(([kind]) => kind === "presence").map(([, bytes]) => Array.from(bytes)), [[1, 2, 3]]);
  adapter.disconnect();
});

test("a stale sibling cannot hide a confirmed roaming deletion", async () => {
  const {adapter, picture, changeServer, prefs, calls} = setup({supportStorage:true});
  await adapter.selectPicture(picture);
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  changeServer(null);
  adapter.session.siblingPicture = async () => picture;
  adapter.session.ownAnnouncement = {descriptor:"old picture"};
  adapter.refreshOwnPicture();
  await adapter.profileWrites;
  assert.equal(prefs.get("overridePicture"), "");
  assert.deepEqual(calls.at(-1), ["presence", null]);
  adapter.disconnect();
});

test("a new edit cancels the sibling download and retries only presence after storage succeeds", async () => {
  const tile = new Uint8Array([7]);
  const {adapter, prefs, calls} = setup({supportStorage:true, storedCopy:tile});
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  adapter.session.ownAnnouncement = {descriptor:"sibling"};
  adapter.session.siblingPicture = async (_, __, signal) => {
    started();
    await new Promise(resolve => signal.addEventListener("abort", resolve, {once:true}));
  };
  adapter.refreshOwnPicture();
  await waiting;
  const original = new Uint8Array([9]);
  adapter.session.setPicture = async () => { throw new Error("presence failed"); };
  await adapter.selectPicture(original);
  assert.equal(prefs.get("overridePicture"), "CQ==");
  delete adapter.session.siblingPicture;
  delete adapter.session.setPicture;
  const writes = calls.filter(([kind]) => kind === "storage").length;
  adapter.refreshOwnPicture();
  await adapter.profileWrites;
  assert.equal(calls.filter(([kind]) => kind === "storage").length, writes);
  assert.deepEqual(Array.from(calls.at(-1)[1]), [9]);
  adapter.disconnect();
});

test("large originals use a complete legacy preview and honor a downgrade clear or replacement", async () => {
  const {adapter, prefs, profile, calls} = setup();
  const large = new Uint8Array(800 * 1024).fill(2);
  profile.raster = (bytes, original) => ({bytes: original ? bytes : new Uint8Array([3])});
  await adapter.selectPicture(large);
  assert.equal(prefs.get("overridePicture"), "Aw==");
  adapter.startSession("fixture");
  await tick();
  await adapter.profileWrites;
  assert.equal(calls.find(([kind]) => kind === "presence")[1].length, large.length);
  for (const legacy of ["", "BA=="]) {
    prefs.set("overridePicture", legacy);
    adapter.refreshOwnPicture();
    await adapter.profileWrites;
    const selected = calls.at(-1)[1];
    assert.equal(selected ? Buffer.from(selected).toString("base64") : "", legacy);
  }
  adapter.disconnect();
});
