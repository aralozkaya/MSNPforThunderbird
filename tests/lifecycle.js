const [operation, ...parameters] = arguments;
const done = parameters.pop();
const { IMServices } = ChromeUtils.importESModule("resource:///modules/IMServices.sys.mjs");
const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
const id = "prpl-msnp18probe";
const addonId = "msnp-lifecycle-probe@example.invalid";

async function run() {
  if (operation === "version") {
    return [Services.appinfo.version, Services.appinfo.appBuildID];
  }
  if (operation === "install") {
    const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    file.initWithPath(parameters[0]);
    const install = await AddonManager.getInstallForFile(file);
    await install.install();
    return (await AddonManager.getAddonByID(addonId)).version;
  }
  if (operation === "enabled") {
    const addon = await AddonManager.getAddonByID(addonId);
    await (parameters[0] ? addon.enable() : addon.disable());
    return addon.isActive;
  }
  IMServices.core.init();
  if (operation === "create") {
    return createProbeAccount();
  }
  const accounts = IMServices.accounts.getAccounts().filter(acc => acc.protocol.id === id);
  const account = accounts[0];
  if (operation === "autologin") {
    account.autoLogin = parameters[0];
    account.save();
    return account.autoLogin;
  }
  if (operation === "connect") {
    try {
      account.connect();
      return null;
    } catch (ex) {
      return ex.message;
    }
  }
  if (operation === "snapshot") {
    const protocol = IMServices.core.getProtocolById(id);
    const addon = await AddonManager.getAddonByID(addonId);
    return {
      installedVersion: addon.version,
      active: addon.isActive,
      listed: IMServices.core.getProtocols().filter(proto => proto.id === id).length,
      lookup: protocol?.name ?? null,
      count: accounts.length,
      accountId: account?.id ?? null,
      alias: account?.alias ?? null,
      accountProtocol: account?.protocol.name ?? null,
      binding: !!account?.prplAccount,
      connected: account?.connected ?? false,
      autologin: account?.autoLogin ?? null,
      error: account?.connectionErrorReason ?? null,
    };
  }
  throw new Error("Unknown lifecycle operation");
}

run().then(value => done({value}), ex => done({error: String(ex) + "\n" + ex.stack}));
