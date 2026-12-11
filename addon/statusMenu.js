"use strict";

globalThis.MsnpStatusMenu = (() => {
  const { IMServices } = ChromeUtils.importESModule("resource:///modules/IMServices.sys.mjs");
  const { Status } = ChromeUtils.importESModule("resource:///modules/imStatusUtils.sys.mjs");
  const { ChatIcons } = ChromeUtils.importESModule("resource:///modules/chatIcons.sys.mjs");
  const { ExtensionSupport } = ChromeUtils.importESModule("resource:///modules/ExtensionSupport.sys.mjs");
  const id = "msnp18-chat-status-menu";
  const choices = [
    Ci.imIStatusInfo.STATUS_AWAY,
    Ci.imIStatusInfo.STATUS_IDLE,
    Ci.imIStatusInfo.STATUS_INVISIBLE,
  ];
  const windows = new Map();

  function attach(win) {
    if (!win.document.getElementById("setStatusTypeMenupopup")) return;
    const doc = win.document;
    const popup = doc.getElementById("setStatusTypeMenupopup");
    const separator = doc.getElementById("statusTypeOfflineSeparator");
    if (!separator || windows.has(win)) return;

    const entries = choices.map(flag => {
      const status = Status.toAttribute(flag);
      const item = doc.createXULElement("menuitem");
      item.id = "msnp18-status-" + status;
      item.setAttribute("class", "menuitem-iconic");
      item.setAttribute("status", status);
      item.setAttribute("label", Status.toLabel(flag));
      item.setAttribute("image", ChatIcons.getStatusIconURI(status));
      item.addEventListener("command", event => {
        // The native popup's editor can commit only its original three choices.
        event.stopPropagation();
        const globalStatus = IMServices.core.globalUserStatus;
        globalStatus.setStatus(flag, globalStatus.statusText);
      });
      popup.insertBefore(item, separator);
      return item;
    });

    const update = () => {
      const icon = doc.getElementById("statusTypeIcon");
      const globalStatus = IMServices.core.globalUserStatus;
      if (!icon || !globalStatus) return;
      const flag = globalStatus.statusType;
      const status = Status.toAttribute(flag);
      icon.setAttribute("status", status);
      icon.setAttribute("tooltiptext", Status.toLabel(flag));
      doc.getElementById("statusMessageLabel")?.setAttribute("statusType", status);
      if (choices.includes(flag)) icon.setAttribute("image", ChatIcons.getStatusIconURI(status));
      else icon.removeAttribute("image");
    };
    const onStatus = () => win.queueMicrotask(() => {
      if (windows.has(win)) update();
    });
    Services.obs.addObserver(onStatus, "status-changed");
    windows.set(win, () => {
      Services.obs.removeObserver(onStatus, "status-changed");
      for (const entry of entries) entry.remove();
      doc.getElementById("statusTypeIcon")?.removeAttribute("image");
    });
    onStatus();
  }

  function detach(win) {
    windows.get(win)?.();
    windows.delete(win);
  }

  return {
    start() {
      ExtensionSupport.registerWindowListener(id, {
        chromeURLs: ["chrome://messenger/content/messenger.xhtml", "chrome://messenger/content/chat/imAccounts.xhtml"],
        onLoadWindow: attach,
        onUnloadWindow: detach,
      });
    },
    stop() {
      ExtensionSupport.unregisterWindowListener(id);
      for (const win of windows.keys()) detach(win);
    },
  };
})();
