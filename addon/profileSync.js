"use strict";

globalThis.MsnpProfileSync = (() => {
  const { IMServices } = ChromeUtils.importESModule("resource:///modules/IMServices.sys.mjs");

  async function localPicture(account) {
    if (account.pictureEdit && account.pictureEdit.bytes !== undefined) return account.pictureEdit.bytes;
    if (!account.pictureEdit && account.prefs.prefHasUserValue("overridePicture")) {
      let encoded = account.prefs.getStringPref("overridePicture", "");
      if (encoded && account.prefs.getStringPref("picturePreviewV2", "") === encoded) {
        const first = account.prefs.getStringPref("pictureFirstV2", "");
        const last = account.prefs.getStringPref("pictureLastV2", "");
        // Both fragments carry the same UUID. An incomplete write falls back to the valid preview.
        if (first.length > 36 && last.length > 36 && first.slice(0, 36) === last.slice(0, 36)) {
          encoded = first.slice(36) + last.slice(36);
        }
      } else if (encoded.length === 512 * 1024) {
        encoded += account.prefs.getStringPref("overridePictureTail", "");
      }
      if (!encoded) return null;
      return Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    }
    const icon = IMServices.core.globalUserStatus.getUserIcon();
    if (!icon) return null;
    const bytes = await IOUtils.read(icon.QueryInterface(Ci.nsIFileURL).file.path, {maxBytes: 1024 * 1024 + 1});
    if (MsnpProfile.cleared(bytes)) throw new Error("This image is reserved for clearing a roaming picture.");
    return MsnpProfile.raster(bytes, true).bytes;
  }

  function savePicture(prefs, bytes) {
    const encoded = bytes && MsnpMedia.base64(bytes) || "";
    let preview = encoded;
    if (encoded.length > 960 * 1024) {
      preview = MsnpMedia.base64(MsnpProfile.raster(bytes).bytes);
      const version = crypto.randomUUID();
      prefs.setStringPref("pictureFirstV2", version + encoded.slice(0, 512 * 1024));
      prefs.setStringPref("pictureLastV2", version + encoded.slice(512 * 1024));
      prefs.setStringPref("picturePreviewV2", preview);
    } else {
      for (const key of ["picturePreviewV2", "pictureFirstV2", "pictureLastV2"]) prefs.clearUserPref(key);
    }
    prefs.clearUserPref("overridePictureTail");
    if (bytes === undefined) prefs.clearUserPref("overridePicture");
    else prefs.setStringPref("overridePicture", preview);
  }

  async function hash(bytes) {
    if (!bytes) return "";
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      byte => byte.toString(16).padStart(2, "0")).join("");
  }

  function decision(local, remote, baseline, explicit) {
    if (local === remote) return "same";
    if (!baseline) {
      if (!local && !explicit) return "server";
      return !remote && local ? "local" : "ask";
    }
    if (local === baseline.local && remote === baseline.remote) return "same";
    if (local === baseline.local) return "server";
    if (remote === baseline.remote) return "local";
    return "ask";
  }

  function ask(account) {
    const win = Services.wm.getMostRecentWindow("Messenger:Accounts") ||
      Services.wm.getMostRecentWindow("mail:3pane");
    if (!win) return "later";
    const flags = Services.prompt.BUTTON_POS_0 * Services.prompt.BUTTON_TITLE_IS_STRING +
      Services.prompt.BUTTON_POS_1 * Services.prompt.BUTTON_TITLE_IS_STRING +
      Services.prompt.BUTTON_POS_2 * Services.prompt.BUTTON_TITLE_IS_STRING;
    const answer = Services.prompt.confirmEx(win, "Messenger profile picture conflict",
      "The picture on this computer and the picture on the server differ for " + account.name + ". Which one should this account use?",
      flags | Services.prompt.BUTTON_POS_2_DEFAULT, "Keep local picture", "Use server picture", "Decide later", null, {});
    return ["local", "server", "later"][answer] || "later";
  }

  async function sync(account, session, revision) {
    const prefs = account.prefs;
    const live = () => account.session === session && account.pictureRevision === revision;
    const bytes = await localPicture(account);
    const localHash = await hash(bytes);
    if (!live()) return;
    const options = session.profileOptions;
    async function advertise(selected, digest) {
      if (live() && session.advertisedPictureHash !== digest) {
        await session.setPicture(selected);
        session.advertisedPictureHash = digest;
      }
    }
    async function reportStorageFailure(error) {
      if (!bytes && (account.pictureEdit || !prefs.prefHasUserValue("pictureChosen"))) throw error;
      try { await advertise(bytes, localHash); }
      catch (presenceError) {
        throw new AggregateError([error, presenceError],
          error.message + " Messenger presence update also failed: " + presenceError.message);
      }
      throw error;
    }
    if (!account.getBool("syncPicture")) {
      await advertise(bytes, localHash);
      return;
    }

    // A failed or blocked download is different from a server with no picture.
    let profile, stored, storageError;
    if (options) {
      try {
        profile = await MsnpProfile.snapshot(options);
        stored = MsnpProfile.cleared(profile.bytes) ? null : profile.bytes;
      } catch (error) { storageError = error; }
    }
    if (!live()) return;
    if (session.siblingPicture && !session.picture && (!session.ownAnnouncement || session.devices?.size === 1) && !account.pictureEdit) {
      // NLN and UBX can arrive just after the initial CHG.
      await new Promise(resolve => setTimeout(resolve, 600));
    }
    if (!live()) return;
    let sibling;
    if (!account.pictureEdit && session.siblingPicture && (stored || !profile)) {
      const controller = new AbortController();
      account.siblingDownload = controller;
      try { sibling = await session.siblingPicture(bytes, stored, controller.signal); }
      finally { if (account.siblingDownload === controller) account.siblingDownload = null; }
    }
    if (!live()) return;
    if (!profile) {
      // An independent presence choice can supply this session during a storage outage.
      if (!account.pictureEdit && !bytes && sibling) await advertise(sibling, await hash(sibling));
      else if (storageError) return reportStorageFailure(storageError);
      else await advertise(bytes, localHash);
      return;
    }
    const siblingMatchesStorage = Boolean(sibling && stored && await MsnpProfile.matches(sibling, stored));
    const incoming = siblingMatchesStorage ? sibling : stored;
    const storedHash = await hash(stored);
    const remoteHash = siblingMatchesStorage ? await hash(sibling) : storedHash;
    if (!live()) return;
    let saved;
    try { saved = JSON.parse(prefs.getStringPref("pictureSyncBaseline", "null")); } catch {}
    const url = options.url;
    const baseline = saved?.url === url && typeof saved.local === "string" &&
      typeof saved.remote === "string" ? saved : null;
    let choice = decision(localHash, storedHash, baseline, prefs.prefHasUserValue("pictureChosen"));
    if (siblingMatchesStorage && localHash === storedHash && localHash !== remoteHash) choice = "server";
    if (account.pictureEdit) choice = localHash === storedHash ? "same" : "local";
    if (bytes && stored && localHash === remoteHash) choice = "same";
    else if (!account.pictureEdit && choice !== "same" && bytes && stored && (!baseline || localHash !== baseline.local) &&
        await MsnpProfile.matches(bytes, stored)) choice = "same";
    if (!live()) return;
    const conflict = JSON.stringify([url, localHash, remoteHash, baseline]);
    if (choice === "ask") {
      choice = account.deferredPictureConflict === conflict ? "later" : ask(account);
      account.deferredPictureConflict = choice === "later" ? conflict : null;
    }
    if (!live()) return;
    if (choice === "later") {
      await advertise(bytes, localHash);
      return;
    }

    let nextLocal = localHash, nextRemote = storedHash, selected = bytes;
    if (choice === "server") {
      // A picture accepted for one Messenger account must not change other protocols or accounts.
      savePicture(prefs, incoming);
      prefs.setBoolPref("pictureChosen", true);
      nextLocal = remoteHash;
      selected = incoming;
    } else if (choice === "local") {
      try {
        const confirmed = await MsnpProfile.setAvatar({...options, ...profile, bytes, previous: profile.bytes, canContinue: live});
        nextRemote = await hash(confirmed);
      } catch (error) {
        if (!bytes) throw error;
        return reportStorageFailure(error);
      }
      if (!live()) return;
      session.ignoredAnnouncement = session.ownAnnouncement;
    }
    if (siblingMatchesStorage && choice !== "local") session.ignoredAnnouncement = session.ownAnnouncement;
    if (account.pictureEdit) {
      if (account.pictureEdit.bytes === null) savePicture(prefs, null);
      account.pictureEdit = null;
      session.ignoredAnnouncement = session.ownAnnouncement;
    }
    prefs.setStringPref("pictureSyncBaseline", JSON.stringify({url, local: nextLocal, remote: nextRemote}));
    await advertise(selected, nextLocal);
  }

  return {sync, decision, savePicture};
})();
