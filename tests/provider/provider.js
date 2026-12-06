"use strict";

const { GenericAccountPrototype, GenericProtocolPrototype } =
  ChromeUtils.importESModule("resource:///modules/jsProtoHelper.sys.mjs");
const { registerProtocol, unregisterProtocol } =
  ChromeUtils.importESModule("resource:///modules/imCore.sys.mjs");

const protocolId = "prpl-msnp18probe";
const contractId = "@example.invalid/msnp18probe;1";
const classId = Components.ID("{2023e9d9-ec81-4125-a321-81aec8b792d2}");
const registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);

this.msnpProbe = class extends ExtensionCommon.ExtensionAPI {
  onStartup() {
    const accounts = new Set();
    const version = this.extension.version;
    const instance = this;
    const accountPrototype = {
      __proto__: GenericAccountPrototype,
      connect() {
        if (!instance.active) {
          throw Components.Exception("Provider unloaded", Cr.NS_ERROR_NOT_AVAILABLE);
        }
        this.reportConnecting();
        this.reportConnected();
      },
      disconnect() {
        this.reportDisconnecting(Ci.prplIAccount.NO_ERROR, "");
        this.reportDisconnected();
      },
      unInit() {
        accounts.delete(this);
      },
      remove() {
        this.unInit();
      },
    };
    const protocol = {
      __proto__: GenericProtocolPrototype,
      name: "MSNP lifecycle probe " + version,
      normalizedName: "msnp18probe",
      noPassword: true,
      getAccount(imAccount) {
        const account = Object.create(accountPrototype);
        account._init(this, imAccount);
        accounts.add(account);
        return account;
      },
    };
    this.factory = {
      QueryInterface: ChromeUtils.generateQI(["nsIFactory"]),
      createInstance(iid) {
        return protocol.QueryInterface(iid);
      },
    };
    registrar.registerFactory(classId, protocol.name, contractId, this.factory);
    try {
      registerProtocol(protocolId, contractId);
    } catch (error) {
      registrar.unregisterFactory(classId, this.factory);
      throw error;
    }
    this.accounts = accounts;
    this.active = true;
  }

  onShutdown(isAppShutdown) {
    if (!this.active || isAppShutdown) {
      return;
    }
    this.active = false;
    try {
      for (const account of this.accounts) {
        if (account.connected || account.connecting) {
          account.disconnect();
        }
      }
    } finally {
      this.accounts.clear();
      unregisterProtocol(protocolId);
      registrar.unregisterFactory(classId, this.factory);
    }
  }

  getAPI() {
    return {};
  }
};
