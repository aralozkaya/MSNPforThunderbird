"use strict";

this.msnp18 = class extends ExtensionCommon.ExtensionAPI {
  onStartup() {
    const scope = Cu.Sandbox(Services.scriptSecurityManager.getSystemPrincipal(), {
      sandboxName: "MSNP18 client",
      wantXrays: false,
      wantGlobalProperties: ["ChromeUtils", "fetch", "crypto", "DOMParser", "TextEncoder",
        "TextDecoder", "URL", "atob", "btoa", "AbortController"],
    });
    Object.assign(scope, { Services, Cc, Ci, Cr, Cu }, ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs"));
    const resources = Services.io.getProtocolHandler("resource").QueryInterface(Ci.nsIResProtocolHandler);
    resources.setSubstitution("msnp18-client", this.extension.rootURI);
    try {
      for (const name of ["settings", "auth", "roster", "transport", "offline", "chats", "circles", "session", "conversations", "account", "protocol"]) {
        Services.scriptloader.loadSubScript("resource://msnp18-client/" + name + ".js", scope, "UTF-8");
      }
    } finally {
      resources.setSubstitution("msnp18-client", null);
    }
    this.client = scope.MsnpProvider;
    this.client.start();
  }

  onShutdown(appShutdown) {
    if (!appShutdown) {
      this.client?.stop();
    }
    this.client = null;
  }

  getAPI() { return {}; }
};
