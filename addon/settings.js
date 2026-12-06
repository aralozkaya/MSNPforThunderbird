"use strict";

globalThis.MsnpSettings = (() => {
  const presets = {
    crosstalk: {
      rsiUrl: "https://ms.msgrsvcs.ctsrv.xyz/rsi/rsi.asmx",
      host: "ms.msgrsvcs.ctsrv.xyz",
      authUrl: "https://ctas.login.ugnet.xyz/RST.srf",
      rosterUrl: "https://ctsvcs.addressbook.ugnet.xyz/abservice/abservice.asmx",
    },
    escargot: {
      rsiUrl: "https://ds.escargot.nina.chat/rsi/rsi.asmx",
      host: "ds.escargot.nina.chat",
      authUrl: "https://ds.escargot.nina.chat/RST.srf",
      rosterUrl: "https://ds.escargot.nina.chat/abservice/abservice.asmx",
    },
    custom: { rsiUrl: "", host: "", authUrl: "", rosterUrl: "" },
  };
  const fields = {
    host: "Notification server",
    rsiUrl: "Offline inbox URL (HTTPS, optional)",
    authUrl: "Sign-in URL (HTTPS)",
    rosterUrl: "Address book URL (HTTPS)",
  };
  const options = {
    preset: { label: "Service preset", default: "crosstalk",
      listValues: { crosstalk: "CrossTalk", escargot: "Escargot", custom: "Custom" } },
    receiveOffline: { label: "Retrieve queued offline messages", default: true },
    port: { label: "Notification server port", default: 1863 },
    tls: { label: "Connect to the notification server using TLS", default: false },
  };
  for (const [key, label] of Object.entries(fields)) {
    options[key] = { label, default: presets.crosstalk[key] };
  }

  function read(account) {
    const config = { port: account.getInt("port"), tls: account.getBool("tls") };
    for (const key of Object.keys(fields)) {
      config[key] = account.getString(key).trim();
    }
    if (!config.host || /[\s/?#@]/.test(config.host) || config.port < 1 || config.port > 65535) {
      throw new Error("Enter a notification server and a port between 1 and 65535.");
    }
    for (const key of ["authUrl", "rosterUrl", "rsiUrl"]) {
      if (key === "rsiUrl" && !config[key]) continue;
      let url;
      try { url = new URL(config[key]); } catch {}
      if (url?.protocol !== "https:" || url.username || url.password) {
        throw new Error("Enter a valid HTTPS address for " + fields[key] + ".");
      }
    }
    return config;
  }

  // The native wizard builds advanced fields from getOptions(). Its list option
  // has no on-change callback, so fill those existing fields on preset selection.
  function selectPreset(event) {
    const menu = event.target.closest?.("menulist");
    if (menu?.id !== "prpl-msnp18-preset") return;
    const values = presets[menu.value];
    if (!values) return;
    const doc = menu.ownerDocument;
    for (const [key, value] of Object.entries(values)) {
      doc.getElementById("prpl-msnp18-" + key).value = value;
    }
    doc.getElementById("prpl-msnp18-port").value = 1863;
    doc.getElementById("prpl-msnp18-tls").checked = false;
  }

  return { options, read, selectPreset };
})();
