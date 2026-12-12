"use strict";

globalThis.MsnpSettings = (() => {
  const presets = {
    crosstalk: {
      storageUrl: "https://cts.storage.ugnet.xyz/storageservice/SchematizedStore.asmx",
      rsiUrl: "https://ms.msgrsvcs.ctsrv.xyz/rsi/rsi.asmx",
      host: "ms.msgrsvcs.ctsrv.xyz",
      authUrl: "https://ctas.login.ugnet.xyz/RST.srf",
      rosterUrl: "https://ctsvcs.addressbook.ugnet.xyz/abservice/abservice.asmx",
    },
    escargot: {
      storageUrl: "https://ds.escargot.nina.chat/storageservice/SchematizedStore.asmx",
      rsiUrl: "https://ds.escargot.nina.chat/rsi/rsi.asmx",
      host: "ds.escargot.nina.chat",
      authUrl: "https://ds.escargot.nina.chat/RST.srf",
      rosterUrl: "https://ds.escargot.nina.chat/abservice/abservice.asmx",
    },
    custom: { storageUrl: "", rsiUrl: "", host: "", authUrl: "", rosterUrl: "" },
  };
  const fields = {
    host: "Notification server",
    rsiUrl: "Offline inbox URL (HTTPS, optional)",
    storageUrl: "Profile storage URL (HTTPS, optional)",
    authUrl: "Sign-in URL (HTTPS)",
    rosterUrl: "Address book URL (HTTPS)",
  };
  const options = {
    preset: { label: "Service preset", default: "crosstalk",
      listValues: { crosstalk: "CrossTalk", escargot: "Escargot", custom: "Custom" } },
    syncPicture: { label: "Sync the profile picture with other Messenger clients", default: true },
    receiveOffline: { label: "Retrieve queued offline messages", default: true },
    port: { label: "Notification server port", default: 1863 },
    tls: { label: "Use TLS for sign-in and chat connections", default: true },
    allowPlaintext: { label: "Allow unencrypted sign-in and chat for legacy servers (exposes tickets and messages)", default: false },
  };
  for (const [key, label] of Object.entries(fields)) {
    options[key] = { label, default: presets.crosstalk[key] };
  }

  function authOrigin(value) {
    try { return MsnpSoap.endpoint(value.trim(), "/RST.srf").origin; }
    catch { return ""; }
  }

  function read(account) {
    const config = { port: account.getInt("port"), tls: account.getBool("tls") };
    for (const key of Object.keys(fields)) {
      config[key] = account.getString(key).trim();
    }
    if (!config.host || /[\s/?#@]/.test(config.host) || config.port < 1 || config.port > 65535) {
      throw new Error("Enter a notification server and a port between 1 and 65535.");
    }
    if (!config.tls && !account.getBool("allowPlaintext")) {
      throw new Error("TLS is required unless you explicitly allow unencrypted sign-in and chat in Account Settings.");
    }
    for (const key of ["authUrl", "rosterUrl", "rsiUrl", "storageUrl"]) {
      if (["rsiUrl", "storageUrl"].includes(key) && !config[key]) continue;
      let url;
      try { url = new URL(config[key]); } catch {}
      if (url?.protocol !== "https:" || url.username || url.password || (key === "authUrl" && url.hash)) {
        throw new Error("Enter a valid HTTPS address for " + fields[key] + ".");
      }
    }
    return config;
  }

  // The native wizard builds advanced fields from getOptions(). Its list option
  // has no on-change callback, so fill those existing fields on preset selection.
  function selectPreset(event) {
    const menu = event.target.closest?.("menulist");
    const doc = menu?.ownerDocument;
    const wizard = menu?.id === "prpl-msnp18-preset";
    const accountEditor = menu?.id === "server.preset" && doc?.getElementById("server.rsiUrl");
    if (!wizard && !accountEditor) return;
    const values = presets[menu.value];
    if (!values) return;
    const prefix = wizard ? "prpl-msnp18-" : "server.";
    for (const [key, value] of Object.entries({...values, port: 1863})) {
      doc.getElementById(prefix + key).value = value;
    }
  }

  function explainAlias(doc, field) {
    if (!field || doc.getElementById("msnp-alias-hint")) return;
    const hint = doc.createElementNS("http://www.w3.org/1999/xhtml", "p");
    hint.id = "msnp-alias-hint";
    hint.textContent = "Optional. A blank alias uses the display name from Instant messaging status.";
    (field.closest("#aliasBox") || field).after(hint);
    field.setAttribute("aria-describedby", hint.id);
  }

  function wizardHint(doc) {
    if (doc.getElementById("prpl-msnp18-syncPicture")) explainAlias(doc, doc.getElementById("alias"));
    else doc.getElementById("msnp-alias-hint")?.remove();
  }

  function attachEditor(doc) {
    const win = doc.defaultView;
    const html = tag => doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
    let currentAdapter;
    let describe;
    function removePictureSettings() {
      currentAdapter?.prefs.removeObserver("overridePicture", describe);
      currentAdapter = null;
      doc.getElementById("msnp-identity-settings")?.remove();
    }
    function install() {
      const adapter = win.account?.account?.prplAccount?.wrappedJSObject;
      if (!doc.getElementById("server.syncPicture") || !adapter) {
        removePictureSettings();
        doc.getElementById("msnp-alias-hint")?.remove();
        return;
      }
      explainAlias(doc, doc.getElementById("server.alias"));
      if (currentAdapter === adapter) return;
      removePictureSettings();
      const group = html("fieldset");
      group.id = "msnp-identity-settings";
      const heading = html("legend");
      heading.textContent = "Messenger profile picture";
      const status = html("p");
      status.setAttribute("role", "status");
      describe = () => {
        status.textContent = !adapter.prefs.prefHasUserValue("overridePicture")
          ? "Using the picture from Instant messaging status."
          : adapter.prefs.getStringPref("overridePicture", "") ? "Using a picture for this account only." : "This account has no profile picture.";
      };
      function action(label, id, run) {
        const button = html("button");
        button.id = id;
        button.type = "button";
        button.textContent = label;
        button.addEventListener("click", async () => {
          button.disabled = true;
          try {
            if (win.account?.account?.id === adapter.imAccount.id) await run();
          } catch (error) {
            status.textContent = error.message;
          } finally { button.disabled = false; }
        });
        return button;
      }
      describe();
      group.append(heading, status,
        action("Use default picture", "msnp-profile-default", () => adapter.selectPicture(undefined)),
        action("Override picture…", "msnp-profile-override", async () => {
          const bytes = await MsnpFileDialogs.chooseBytes("Choose a picture for this Messenger account", 1024 * 1024);
          if (bytes && win.account?.account?.id === adapter.imAccount.id) await adapter.selectPicture(bytes);
        }),
        action("Use no picture", "msnp-profile-none", () => adapter.selectPicture(null)));
      doc.getElementById("protoSpecific").after(group);
      currentAdapter = adapter;
      adapter.prefs.addObserver("overridePicture", describe);
    }
    const observer = new win.MutationObserver(install);
    const start = () => {
      const grid = doc.getElementById("protoSpecific");
      if (grid) observer.observe(grid, {childList:true});
      install();
    };
    if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", start, {once:true});
    else start();
    return () => {
      doc.removeEventListener("DOMContentLoaded", start);
      observer.disconnect();
      removePictureSettings();
      doc.getElementById("msnp-alias-hint")?.remove();
    };
  }

  return { options, read, authOrigin, selectPreset, wizardHint, attachEditor };
})();
