"use strict";

globalThis.MsnpProvider = (() => {
  const { GenericProtocolPrototype } = ChromeUtils.importESModule("resource:///modules/jsProtoHelper.sys.mjs");
  const { registerProtocol, unregisterProtocol } = ChromeUtils.importESModule("resource:///modules/imCore.sys.mjs");
  const { IMServices } = ChromeUtils.importESModule("resource:///modules/IMServices.sys.mjs");
  const { ExtensionSupport } = ChromeUtils.importESModule("resource:///modules/ExtensionSupport.sys.mjs");
  const registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
  const cid = Components.ID("{cf278278-25f5-4655-8c16-fe39b9b80762}");
  const contract = "@msnpforthunderbird.local/messenger;1";
  const listener = "msnp18-account-wizard";

  function command(name, helpString, action) {
    return {
      name, helpString,
      run(args, conversation) {
        const conv = conversation?.wrappedJSObject;
        if (!conv || !conv._account?.connected) return false;
        Promise.resolve().then(() => action(conv, args.trim())).catch(err =>
          conv.writeMessage("", err.message, { system: true, error: true }));
        return true;
      },
    };
  }
  const proto = {
    __proto__: GenericProtocolPrototype,
    name: "Windows Live Messenger (MSNP18)",
    normalizedName: "msnp18",
    usernameEmptyText: "Messenger email address",
    options: MsnpSettings.options,
    commands: [
      command("devices", "/devices lists this account’s signed-in Messenger devices.", c => {
        const session = c._account.session;
        const names = Array.from(session.devices, ([id, name]) => name + (id === session.device ? " (this device)" : ""));
        c.writeMessage("", names.join("\n"), {system: true, noLog: true});
      }),
      command("nudge", "/nudge sends a Messenger nudge.", (c) => MsnpConversations.channel(c).sendNudge(c.name)),
      command("invite", "/invite email invites a Messenger contact to this chat.", (c, email) => c._account.session.chats.invite(c.name, email)),
      command("block", "/block email blocks a Messenger contact.", (c, email) => c._account.session.setBlocked(email || c.name, true)),
      command("unblock", "/unblock email allows a Messenger contact.", (c, email) => c._account.session.setBlocked(email || c.name, false)),
    ],
    init(id) {
      GenericProtocolPrototype.init.call(this, id);
      this.registerCommands();
      provider.commandsRegistered = true;
    },
    getAccount(account) { return MsnpAccount(provider, this, account); },
  };
  const factory = {
    QueryInterface: ChromeUtils.generateQI(["nsIFactory"]),
    createInstance(iid) { return proto.QueryInterface(iid); },
  };
  const provider = {
    active: false, accounts: new Set(), commandsRegistered: false,
    start() {
      registrar.registerFactory(cid, proto.name, contract, factory);
      try {
        registerProtocol(proto.id, contract);
        ExtensionSupport.registerWindowListener(listener, {
          chromeURLs: ["chrome://messenger/content/chat/imAccountWizard.xhtml"],
          onLoadWindow(win) { win.document.addEventListener("command", MsnpSettings.selectPreset); },
          onUnloadWindow(win) { win.document.removeEventListener("command", MsnpSettings.selectPreset); },
        });
        this.active = true;
      } catch (error) {
        unregisterProtocol(proto.id);
        registrar.unregisterFactory(cid, factory);
        throw error;
      }
    },
    stop() {
      this.active = false;
      try {
        for (const account of this.accounts) {
          if (account.session) account.disconnect();
        }
        ExtensionSupport.unregisterWindowListener(listener);
        if (this.commandsRegistered) {
          for (const cmd of proto.commands) IMServices.cmd.unregisterCommand(cmd.name, proto.id);
        }
      } finally {
        unregisterProtocol(proto.id);
        registrar.unregisterFactory(cid, factory);
      }
    },
  };
  return provider;
})();
