"use strict";

this.msnp18 = class extends ExtensionCommon.ExtensionAPI {
  onStartup() {
    const scope = Cu.Sandbox(Services.scriptSecurityManager.getSystemPrincipal(), {
      sandboxName: "MSNP18 client",
      wantXrays: false,
      wantGlobalProperties: ["ChromeUtils", "fetch", "crypto", "DOMParser", "TextEncoder",
        "TextDecoder", "URL", "atob", "btoa", "AbortController"],
    });
    Object.assign(scope, { Services, Cc, Ci, Cr, Cu, IOUtils, PathUtils }, ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs"));
    scope.msnpProtocolIcons = this.extension.baseURI.resolve("protocol-icons/");
    const resources = Services.io.getProtocolHandler("resource").QueryInterface(Ci.nsIResProtocolHandler);
    resources.setSubstitution("msnp18-client", this.extension.rootURI);
    try {
      for (const name of ["settings", "auth", "roster", "profile", "profileSync", "transport", "offline", "p2p", "media", "transfers", "chats", "fileDialogs", "circles", "session", "conversations", "account", "statusMenu", "chatControls", "protocol"]) {
        Services.scriptloader.loadSubScript("resource://msnp18-client/" + name + ".js", scope, "UTF-8");
      }
    } finally {
      resources.setSubstitution("msnp18-client", null);
    }
    const decode = new scope.TextDecoder();
    scope.messengerEmoticons = JSON.parse(decode.decode(this.readPackaged("emoticon-catalog.json", 32 * 1024)));
    const hasArt = JSON.parse(decode.decode(this.readPackaged("emoticon-art.json", 16)));
    scope.messengerEmoticonArt = hasArt ? this.extension.baseURI.resolve("emoticon-art/") : "";
    scope.defaultWinks = JSON.parse(decode.decode(this.readPackaged("wink-defaults.json", 512 * 1024)));
    scope.readDefaultWink = entry => {
      if (!scope.defaultWinks.includes(entry)) throw new Error("Unknown default wink.");
      return this.readPackaged("default-winks/" + entry.file, 2 * 1024 * 1024);
    };
    this.winks = new Map();
    scope.msnpWinkPage = this.extension.baseURI.resolve("wink.html");
    scope.storeMsnpWink = bytes => {
      if (this.winks.size >= 4) throw new Error("Too many winks are opening.");
      const key = Services.uuid.generateUUID().toString().slice(1, -1);
      this.winks.set(key, scope.MsnpMedia.base64(bytes));
      scope.setTimeout(() => this.winks.delete(key), 20000);
      return key;
    };
    const path = this.extension.rootURI.resolve("wink.html");
    try {
      const channel = Services.io.newChannelFromURI(Services.io.newURI(path), null,
        Services.scriptSecurityManager.getSystemPrincipal(), null,
        Ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL, Ci.nsIContentPolicy.TYPE_OTHER);
      channel.open().close();
    } catch {
      scope.msnpWinkPage = null;
    }
    this.client = scope.MsnpProvider;
    this.client.start();
  }

  readPackaged(name, limit) {
    const uri = Services.io.newURI(this.extension.rootURI.resolve(name));
    const channel = Services.io.newChannelFromURI(uri, null,
      Services.scriptSecurityManager.getSystemPrincipal(), null,
      Ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL, Ci.nsIContentPolicy.TYPE_OTHER);
    const stream = Cc["@mozilla.org/binaryinputstream;1"].createInstance(Ci.nsIBinaryInputStream);
    stream.setInputStream(channel.open());
    try {
      const size = stream.available();
      if (!size || size > limit) throw new Error("The packaged wink asset has an invalid size.");
      const buffer = new ArrayBuffer(size);
      stream.readArrayBuffer(size, buffer);
      return new Uint8Array(buffer);
    } finally { stream.close(); }
  }

  onShutdown(appShutdown) {
    if (!appShutdown) {
      this.client?.stop();
    }
    this.client = null;
    this.winks?.clear();
  }

  getAPI(context) {
    return {msnp18: {takeWink: async key => {
      const player = this.extension.baseURI.resolve("wink.html");
      if (context.uri?.spec.split("#")[0] !== player) return null;
      const data = this.winks?.get(key) ?? null;
      this.winks?.delete(key);
      return data;
    }}};
  }
};
