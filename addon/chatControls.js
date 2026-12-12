"use strict";

globalThis.MsnpChatControls = (() => {
  const { ExtensionSupport } = ChromeUtils.importESModule("resource:///modules/ExtensionSupport.sys.mjs");
  const { IMServices } = ChromeUtils.importESModule("resource:///modules/IMServices.sys.mjs");
  const listener = "msnp18-chat-controls";
  const windows = new Map();
  const roleLabels = new Map([["owner", "Owner"], ["administrator", "Administrator"], ["member", "Member"]]);

  function ask(win, title, label) {
    const input = { value: "" };
    return Services.prompt.prompt(win, title, label, input, null, {}) ? input.value.trim() : "";
  }

  async function manageDevices(conv, win) {
    const session = conv._account.session;
    const devices = Array.from(session.devices);
    const names = devices.map(([id, name]) => name + (id === session.device ? " (this device)" : ""));
    const selected = {value: 0};
    if (!Services.prompt.select(win, "Messenger devices", "Select a device to review its session.", names, selected)) return;
    const item = devices[selected.value];
    if (item && item[0] !== session.device && Services.prompt.confirm(win, "Sign out device", "Sign out " + item[1] + "?")) {
      await session.signOutDevice(item[0]);
    }
  }

  function attach(win) {
    const { document: doc } = win;
    const container = doc.getElementById("conversationsBox");
    if (!container || windows.has(win)) return;
    const rows = new Map();
    const targets = new Map();
    const participantMenu = doc.getElementById("participantListContextMenu");
    const nicklist = doc.getElementById("nicklist");
    const selectedConversation = () => doc.getElementById("contactlistbox").selectedItem?.conv;
    function labelMembers() {
      const conv = selectedConversation()?.target?.wrappedJSObject;
      const group = conv?.isChat && conv._account?.protocol.id === "prpl-msnp18";
      for (const item of nicklist?.children || []) {
        const email = item.chatBuddy?.name;
        let label = item.querySelector(".msnp-member-role");
        const role = group && conv.circle && email ? roleLabels.get(conv.circle.memberRoles?.get(email)) || "Role unknown" : "";
        const caption = [group && email === conv.nick ? "You" : "", role].filter(Boolean).join(" · ");
        if (!caption) {
          label?.remove();
          continue;
        }
        if (!label) {
          label = doc.createXULElement("label");
          label.classList.add("msnp-member-role");
          label.style.pointerEvents = "none";
          item.appendChild(label);
        }
        if (label.value !== caption) label.value = caption;
      }
    }
    let memberContext;
    function memberAction(label, key, action) {
      const item = doc.createXULElement("menuitem");
      item.setAttribute("label", label);
      item.dataset.msnpAction = key;
      item.hidden = true;
      item.addEventListener("command", async () => {
        const {conv, email} = memberContext || {};
        if (!conv?._account?.connected || conv.left || selectedConversation()?.target?.wrappedJSObject !== conv ||
            !conv.getParticipant(email)) return;
        try { await action(conv, email); }
        catch (error) { if (conv._account) conv.writeMessage("", error.message, {system: true, error: true}); }
      });
      participantMenu.appendChild(item);
      return item;
    }
    function updateMemberMenu(event) {
      if (event.target !== participantMenu) return;
      const conv = selectedConversation()?.target?.wrappedJSObject;
      const item = participantMenu.triggerNode?.closest("richlistitem");
      const email = item?.chatBuddy?.name;
      const usable = conv?._account?.protocol.id === "prpl-msnp18" && conv.isChat && !conv.left &&
        conv._account.connected && email && email !== conv.nick && !!conv.getParticipant(email);
      memberContext = usable ? {conv, email} : null;
      privateMessage.hidden = !usable;
      addContact.hidden = !usable || conv._account.buddies.has(email);
      if (usable) {
        // Thunderbird's handler cancels the popup for participants without identity verification.
        doc.getElementById("context-verifyParticipant").hidden = true;
        event.stopImmediatePropagation();
      }
    }
    let privateMessage, addContact;
    if (participantMenu) {
      privateMessage = memberAction("Send private message", "member-message", (conv, email) => {
        const direct = conv._account.imAccount.createConversation(email);
        win.chatHandler.focusConversation(IMServices.conversations.getUIConversation(direct));
      });
      addContact = memberAction("Add to Messenger contacts", "member-add", (conv, email) => {
        if (!conv._account.buddies.has(email)) return conv._account.session.addContact(email, email);
      });
      participantMenu.addEventListener("popupshowing", updateMemberMenu, true);
    }
    const targetObserver = {observe(subject, topic) {
      if (topic === "target-prpl-conversation-changed") win.queueMicrotask(refresh);
    }};

    function setup(view, conv) {
      const isCurrent = () => view.isConnected && view.conv?.target?.wrappedJSObject === conv &&
        conv._account.connected && !(conv.isChat && conv.left);
      const row = doc.createXULElement("hbox");
      row.classList.add("msnp-chat-controls");
      row.setAttribute("align", "center");
      row.setAttribute("role", "group");
      row.setAttribute("aria-label", "Messenger actions");
      function element(parent, tag, label, key, action) {
        const node = doc.createXULElement(tag);
        node.setAttribute("label", label);
        if (key) node.dataset.msnpAction = key;
        if (action) {
          node.addEventListener("command", async event => {
            if (event.target !== node || !isCurrent()) return;
            node.disabled = true;
            try { await action(); }
            catch (error) { conv.writeMessage("", error.message, {system: true, error: true}); }
            finally { node.disabled = false; }
          });
        }
        parent.appendChild(node);
        return node;
      }
      const button = (label, key, action) => element(row, "button", label, key, action);
      const menuItem = (parent, label, key, action) => element(parent, "menuitem", label, key, action);
      function menuButton(label, key) {
        const menu = button(label, key);
        menu.setAttribute("type", "menu");
        return [menu, element(menu, "menupopup")];
      }
      const session = () => conv._account.session;
      const circle = conv.name.startsWith("circle:");
      if (!conv.isChat) button("Send file", "sendfile", () => MsnpFileDialogs.offer(conv, isCurrent));
      const nudge = button("Nudge", "nudge", () => MsnpConversations.channel(conv).sendNudge(conv.name));
      const picker = element(row, "panel");
      picker.setAttribute("aria-label", "Messenger emoticons");
      const grid = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
      Object.assign(grid.style, {
        display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(34px, 1fr))",
        gap: "3px", padding: "8px", maxHeight: "250px", boxSizing: "border-box",
        overflowY: "auto", scrollbarGutter: "stable",
      });
      picker.appendChild(grid);
      const pickerButton = button("Emoticons", "emoticons", () => {
        grid.style.inlineSize = Math.max(68, Math.min(330, row.clientWidth, win.screen.availWidth - 32)) + "px";
        picker.openPopup(pickerButton, "after_start");
      });
      pickerButton.setAttribute("aria-haspopup", "dialog");
      picker.addEventListener("popupshown", event => {
        if (event.target === picker) grid.querySelector('[tabindex="0"]')?.focus();
      });
      function focusChoice(index) {
        grid.querySelector('[tabindex="0"]').tabIndex = -1;
        grid.children[index].tabIndex = 0;
        grid.children[index].focus();
      }
      for (const [index, [label, shortcut, artwork]] of messengerEmoticons.entries()) {
        const choice = doc.createElementNS("http://www.w3.org/1999/xhtml", "button");
        choice.type = "button";
        choice.title = label + " " + shortcut;
        choice.setAttribute("aria-label", choice.title);
        choice.dataset.shortcut = shortcut;
        choice.tabIndex = index === 0 ? 0 : -1;
        Object.assign(choice.style, {
          display: "grid", placeItems: "center", boxSizing: "border-box",
          inlineSize: "100%", minInlineSize: "0", minHeight: "30px",
          margin: "0", padding: "2px", overflowWrap: "anywhere",
        });
        if (messengerEmoticonArt) {
          const image = doc.createElementNS("http://www.w3.org/1999/xhtml", "img");
          image.src = messengerEmoticonArt + artwork + ".svg";
          image.alt = shortcut;
          image.width = image.height = 19;
          choice.appendChild(image);
        } else {
          choice.textContent = shortcut;
          choice.style.fontSize = "11px";
        }
        choice.addEventListener("click", () => {
          const input = view.inputBox;
          if (!isCurrent() || !input || input.disabled || input.readOnly) return;
          const {selectionStart, selectionEnd, value} = input;
          const left = selectionStart && !/\s/.test(value[selectionStart - 1]) ? " " : "";
          const right = selectionEnd < value.length && !/[\s.,!?;:]/.test(value[selectionEnd]) ? " " : "";
          input.setRangeText(left + shortcut + right, selectionStart, selectionEnd, "end");
          input.dispatchEvent(new win.Event("input", {bubbles: true}));
          picker.hidePopup();
          input.focus();
        });
        choice.addEventListener("keydown", event => {
          if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const layout = win.getComputedStyle(grid);
          const columns = layout.gridTemplateColumns.split(" ").length;
          const forward = layout.direction === "rtl" ? -1 : 1;
          const step = {ArrowLeft: -forward, ArrowRight: forward, ArrowUp: -columns, ArrowDown: columns}[event.key];
          const target = event.key === "Home" ? 0 : event.key === "End" ? grid.children.length - 1 : index + step;
          focusChoice(Math.max(0, Math.min(grid.children.length - 1, target)));
        });
        grid.appendChild(choice);
      }
      const [moreButton, more] = menuButton("More", "more");
      if (!conv.isChat && msnpWinkPage) {
        const winkPicker = element(row, "panel");
        winkPicker.id = "msnp-wink-picker-" + conv.id;
        winkPicker.setAttribute("aria-label", "Send a wink");
        const body = element(winkPicker, "vbox");
        body.style.padding = "12px";
        const chooser = element(body, "menulist");
        chooser.setAttribute("aria-label", "Default wink");
        const choices = element(chooser, "menupopup");
        for (const [index, entry] of defaultWinks.entries()) {
          element(choices, "menuitem", entry.name).setAttribute("value", index);
        }
        const actions = element(body, "hbox");
        const entry = () => defaultWinks[chooser.selectedIndex];
        const preview = element(actions, "button", "Preview", "preview-default-wink", () => {
          const selected = entry();
          if (selected) MsnpFileDialogs.previewWink(readDefaultWink(selected));
        });
        const send = element(actions, "button", "Send", "send-default-wink", async () => {
          const selected = entry();
          if (!selected) return;
          await session().chats.sendWink(conv.name, readDefaultWink(selected), selected);
          winkPicker.hidePopup();
          conv.writeMessage("", "Sent wink: " + selected.name, {system: true});
        });
        element(body, "button", "Choose a file…", "choose-wink-file", () => {
          winkPicker.hidePopup();
          return MsnpFileDialogs.sendMedia(conv, "wink");
        });
        menuItem(more, "Send wink…", "wink", () => {
          chooser.hidden = !defaultWinks.length;
          preview.disabled = !defaultWinks.length;
          send.disabled = !defaultWinks.length;
          win.setTimeout(() => {
            if (!winkPicker.isConnected || !conv._account.connected) return;
            winkPicker.openPopup(moreButton, "after_start");
            if (defaultWinks.length && chooser.selectedIndex < 0) chooser.selectedIndex = 0;
          }, 0);
        });
      }
      if (!conv.isChat) {
        menuItem(more, "Send custom emoticon", "emoticon", () => {
          const shortcut = ask(win, "Custom emoticon", "Enter a shortcut for the image.");
          if (shortcut) return MsnpFileDialogs.sendMedia(conv, "emoticon", shortcut);
        });
        menuItem(more, "Send recorded voice clip", "voiceclip", () => MsnpFileDialogs.sendMedia(conv, "voiceClip"));
        menuItem(more, "Load contact picture", "avatar", () => conv._account.downloadAvatar(conv.name));
        menuItem(more, "Block contact", "block", () => session().setBlocked(conv.name, true));
        menuItem(more, "Unblock contact", "unblock", () => session().setBlocked(conv.name, false));
      }
      let inviteMember;
      if (circle) {
        const panel = element(row, "panel");
        panel.setAttribute("aria-label", "Invite group member");
        const body = element(panel, "vbox");
        body.style.padding = "12px";
        const field = doc.createElementNS("http://www.w3.org/1999/xhtml", "input");
        field.id = "msnp-circle-invite-" + conv.id;
        field.setAttribute("type", "email");
        const label = element(body, "label");
        label.setAttribute("control", field.id);
        label.value = "Messenger address";
        body.appendChild(field);
        const send = element(body, "button", "Send invitation", "send-invitation", async () => {
          const current = session();
          const address = field.value.trim();
          if (!address || !conv.circle?.canInvite) return;
          const sent = await current.circles.invite(conv.name, address);
          field.value = "";
          panel.hidePopup();
          if (isCurrent() && current === session()) {
            conv.writeMessage("", sent ? "Group invitation sent to " + address + "." :
              "A group invitation for " + address + " is already pending.", {system: true});
          }
        });
        field.addEventListener("keydown", event => {
          if (event.key === "Enter" && !send.disabled) {
            event.preventDefault();
            send.doCommand();
          }
        });
        panel.addEventListener("popupshown", () => field.focus());
        inviteMember = menuItem(more, "Invite group member…", "invite-member", () => {
          win.setTimeout(() => {
            if (isCurrent() && conv.circle?.canInvite) panel.openPopup(moreButton, "after_start");
          }, 0);
        });
      } else {
        menuItem(more, "Invite contact", "invite", () => {
          const address = ask(win, "Invite contact", "Enter the contact’s Messenger address.");
          if (address) return session().chats.invite(conv.name, address);
        });
      }
      menuItem(more, "Messenger devices", "devices", () => manageDevices(conv, win));
      const [received, items] = menuButton("Received items", "received");
      items.addEventListener("popupshowing", event => {
        if (event.target !== items || !isCurrent()) return;
        items.replaceChildren();
        const fileActions = (entry, itemId) => {
          if (entry.status === "finalizing") {
            const progress = menuItem(items, "Saving " + entry.name + "…");
            progress.disabled = true;
            return;
          }
          const menu = element(items, "menu", entry.name);
          const actions = element(menu, "menupopup");
          if (entry.status === "offered" && !entry.outgoing) {
            menuItem(actions, "Accept", "acceptfile", () => MsnpFileDialogs.accept(conv, itemId, entry.offerToken, isCurrent));
          }
          const label = entry.status === "offered" && !entry.outgoing ? "Decline" : "Cancel";
          menuItem(actions, label, "cancelfile", () => session().chats.cancelFile(conv.name, itemId, entry.offerToken));
        };
        for (const [offerId, entry] of conv.offers || []) fileActions(entry, offerId);
        for (const [offerId, {type, event: offer}] of conv.mediaOffers || []) {
          const name = type === "emoticon" ? "Emoticon " + offer.shortcut : type === "wink" ? "Wink" : "Voice clip";
          const menu = element(items, "menu", name);
          const actions = element(menu, "menupopup");
          if (type === "wink" && msnpWinkPage) {
            menuItem(actions, "Play", "playwink", () => MsnpFileDialogs.playWink(conv, offerId));
          } else if (type === "emoticon") {
            menuItem(actions, "Preview", "viewmedia", () => MsnpFileDialogs.viewMedia(conv, offerId));
            if (!conv.isChat) {
              menuItem(actions, "Use in this chat", "inlineemoticon", () => MsnpFileDialogs.enableEmoticon(conv, offerId));
            }
          }
          menuItem(actions, "Save", "savemedia", () => MsnpFileDialogs.saveMedia(conv, offerId));
        }
      });
      view.insertBefore(row, view.querySelector(".conv-bottom"));
      rows.set(view, {row, conv, received, nudge, circle, pickerButton, inviteMember});
    }

    function refresh() {
      if (!windows.has(win)) return;
      for (const [view, conversation] of targets) {
        if (view.isConnected && view.conv === conversation) continue;
        conversation.removeObserver(targetObserver);
        targets.delete(view);
      }
      for (const [view, {row, conv, circle}] of rows) {
        if (!view.isConnected || view.conv?.target?.wrappedJSObject !== conv) {
          if (circle) view.inputBox.disabled = false;
          row.remove();
          rows.delete(view);
        }
      }
      for (const view of container.querySelectorAll("chat-conversation")) {
        if (view.conv && !targets.has(view)) {
          view.conv.addObserver(targetObserver);
          targets.set(view, view.conv);
        }
        const current = view.conv?.target;
        if (current?.account?.protocol.id === "prpl-msnp18" && !rows.has(view)) {
          setup(view, current.wrappedJSObject);
        }
      }
      for (const [view, {row, conv, received, nudge, circle, pickerButton, inviteMember}] of rows) {
        row.hidden = !conv._account?.connected || (conv.isChat && conv.left);
        received.hidden = !(conv.offers?.size || conv.mediaOffers?.size);
        nudge.hidden = circle && !conv.circle?.canNudge;
        if (circle) {
          const unavailable = row.hidden || conv.circle?.status !== "NLN";
          view.inputBox.disabled = unavailable;
          pickerButton.disabled = unavailable;
          inviteMember.hidden = !conv.circle?.canInvite;
        }
      }
      labelMembers();
    }

    const observer = new win.MutationObserver(records => {
      if (records.some(record => [...record.addedNodes, ...record.removedNodes].some(node =>
        node.localName === "chat-conversation" || node.querySelector?.("chat-conversation")))) refresh();
    });
    observer.observe(container, {childList: true, subtree: true});
    const memberObserver = new win.MutationObserver(labelMembers);
    if (nicklist) memberObserver.observe(nicklist, {childList: true});
    windows.set(win, {refresh, stop() {
      observer.disconnect();
      memberObserver.disconnect();
      for (const label of nicklist?.querySelectorAll(".msnp-member-role") || []) label.remove();
      participantMenu?.removeEventListener("popupshowing", updateMemberMenu, true);
      privateMessage?.remove();
      addContact?.remove();
      for (const conversation of targets.values()) conversation.removeObserver(targetObserver);
      targets.clear();
      for (const [view, {row, circle}] of rows) {
        if (circle) view.inputBox.disabled = false;
        row.remove();
      }
      rows.clear();
    }});
    refresh();
  }

  function detach(win) {
    windows.get(win)?.stop();
    windows.delete(win);
  }

  return {
    start() {
      ExtensionSupport.registerWindowListener(listener, {
        chromeURLs: ["chrome://messenger/content/messenger.xhtml"],
        onLoadWindow: attach, onUnloadWindow: detach,
      });
    },
    stop() {
      ExtensionSupport.unregisterWindowListener(listener);
      for (const win of windows.keys()) detach(win);
    },
    refresh() {
      for (const {refresh} of windows.values()) refresh();
    },
  };
})();
