"use strict";

globalThis.MsnpProvider = (() => {
  const { GenericProtocolPrototype } = ChromeUtils.importESModule("resource:///modules/jsProtoHelper.sys.mjs");
  const { registerProtocol, unregisterProtocol } = ChromeUtils.importESModule("resource:///modules/imCore.sys.mjs");
  const { ExtensionSupport } = ChromeUtils.importESModule("resource:///modules/ExtensionSupport.sys.mjs");
  const registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
  const cid = Components.ID("{cf278278-25f5-4655-8c16-fe39b9b80762}");
  const contract = "@msnpforthunderbird.local/messenger;1";
  const listener = "msnp18-account-wizard";
  const observedEditors = new Map();
  const observedWizards = new Map();
  function onGlobalPicture() {
    for (const account of provider.accounts) account.queueGlobalPicture();
  }

  function onGlobalDisplayName() {
    for (const account of provider.accounts) {
      if (!account.imAccount.alias?.trim()) account.refreshDisplayName();
    }
  }

  function onAliasChanged(subject) {
    if (subject?.protocol?.id === "prpl-msnp18") subject.prplAccount?.wrappedJSObject?.refreshDisplayName();
  }

  function bindWizardCredential(win) {
    const wizard = win.accountWizard;
    if (wizard?.proto?.id !== proto.id) return;
    const origin = MsnpSettings.authOrigin(win.document.getElementById(proto.id + "-authUrl").value);
    // Thunderbird creates the account before it saves the wizard's advanced settings.
    const bind = account => {
      if (account.protocol.id === proto.id && account.name === wizard.username) {
        clearTimeout(timeout);
        Services.obs.removeObserver(bind, "account-added");
        account.prplAccount.wrappedJSObject.prefs.setStringPref("credentialOrigin", origin);
      }
    };
    Services.obs.addObserver(bind, "account-added");
    const timeout = setTimeout(() => Services.obs.removeObserver(bind, "account-added"), 0);
  }

  function onAccountDocument(doc) {
    doc = doc.document;
    if (!doc?.documentURI.endsWith("/am-im.xhtml") || !doc.documentURI.startsWith("chrome://")) return;
    doc.addEventListener("command", MsnpSettings.selectPreset, true);
    const removeEditor = MsnpSettings.attachEditor(doc);
    const cleanup = () => {
      doc.removeEventListener("command", MsnpSettings.selectPreset, true);
      removeEditor();
    };
    observedEditors.set(doc, cleanup);
    doc.defaultView.addEventListener("pagehide", () => {
      cleanup();
      observedEditors.delete(doc);
    }, {once: true});
  }

  const proto = {
    __proto__: GenericProtocolPrototype,
    name: "Windows Live Messenger (MSNP18)",
    normalizedName: "msnp18",
    iconBaseURI: msnpProtocolIcons,
    usernameEmptyText: "Messenger email address",
    passwordOptional: true,
    options: MsnpSettings.options,
    getAccount(account) { return MsnpAccount(provider, this, account); },
  };
  const factory = {
    QueryInterface: ChromeUtils.generateQI(["nsIFactory"]),
    createInstance(iid) { return proto.QueryInterface(iid); },
  };
  const provider = {
    active: false, accounts: new Set(),
    start() {
      registrar.registerFactory(cid, proto.name, contract, factory);
      try {
        registerProtocol(proto.id, contract);
        ExtensionSupport.registerWindowListener(listener, {
          chromeURLs: ["chrome://messenger/content/chat/imAccountWizard.xhtml"],
          onLoadWindow(win) {
            const doc = win.document;
            const hint = () => win.queueMicrotask(() => MsnpSettings.wizardHint(doc));
            const bind = () => bindWizardCredential(win);
            doc.addEventListener("command", MsnpSettings.selectPreset);
            doc.addEventListener("pageshow", hint, true);
            doc.addEventListener("wizardfinish", bind, true);
            observedWizards.set(win, () => {
              doc.removeEventListener("command", MsnpSettings.selectPreset);
              doc.removeEventListener("pageshow", hint, true);
              doc.removeEventListener("wizardfinish", bind, true);
              doc.getElementById("msnp-alias-hint")?.remove();
            });
          },
          onUnloadWindow(win) {
            observedWizards.get(win)?.();
            observedWizards.delete(win);
          },
        });
        Services.obs.addObserver(onAliasChanged, "account-updated");
        Services.obs.addObserver(onGlobalPicture, "user-icon-changed");
        Services.obs.addObserver(onGlobalDisplayName, "user-display-name-changed");
        Services.obs.addObserver(onAccountDocument, "chrome-document-global-created");
        this.active = true;
        MsnpStatusMenu.start();
        MsnpChatControls.start();
      } catch (error) {
        unregisterProtocol(proto.id);
        registrar.unregisterFactory(cid, factory);
        throw error;
      }
    },
    stop() {
      this.active = false;
      MsnpStatusMenu.stop();
      MsnpChatControls.stop();
      try {
        for (const account of this.accounts) {
          if (account.session) account.disconnect();
        }
        Services.obs.removeObserver(onAliasChanged, "account-updated");
        Services.obs.removeObserver(onGlobalPicture, "user-icon-changed");
        Services.obs.removeObserver(onGlobalDisplayName, "user-display-name-changed");
        Services.obs.removeObserver(onAccountDocument, "chrome-document-global-created");
        for (const cleanup of observedEditors.values()) cleanup();
        for (const cleanup of observedWizards.values()) cleanup();
        observedWizards.clear();
        observedEditors.clear();
        ExtensionSupport.unregisterWindowListener(listener);
      } finally {
        unregisterProtocol(proto.id);
        registrar.unregisterFactory(cid, factory);
      }
    },
  };
  return provider;
})();
