"use strict";

globalThis.MsnpProfileSync = (() => {
  const { IMServices } = ChromeUtils.importESModule("resource:///modules/IMServices.sys.mjs");

  async function localPicture(account) {
    if (account.prefs.prefHasUserValue("overridePicture")) {
      const encoded = account.prefs.getStringPref("overridePicture", "");
      if (!encoded) return null;
      return Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    }
    const icon = IMServices.core.globalUserStatus.getUserIcon();
    if (!icon) return null;
    const bytes = await IOUtils.read(icon.QueryInterface(Ci.nsIFileURL).file.path, {maxBytes: 1024 * 1024 + 1});
    return MsnpProfile.raster(bytes).bytes;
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
      try { await advertise(bytes, localHash); }
      catch (presenceError) {
        throw new AggregateError([error, presenceError],
          error.message + " Messenger presence update also failed: " + presenceError.message);
      }
      throw error;
    }
    if (!options || !account.getBool("syncPicture")) {
      await advertise(bytes, localHash);
      return;
    }

    // A failed or blocked download is different from a server with no picture.
    let profile, incoming;
    try {
      profile = await MsnpProfile.read(options);
      if (!live()) return;
      const avatar = profile.avatarUrl && await MsnpProfile.readAvatar({...options, ...profile});
      if (profile.avatarUnavailable || (profile.avatarUrl && !avatar)) {
        throw new Error("The server picture could not be read.");
      }
      incoming = avatar?.bytes || null;
    } catch (error) {
      return reportStorageFailure(error);
    }
    const remoteHash = await hash(incoming);
    if (!live()) return;
    let saved;
    try { saved = JSON.parse(prefs.getStringPref("pictureSyncBaseline", "null")); } catch {}
    const baseline = saved?.url === options.url && typeof saved.local === "string" &&
      typeof saved.remote === "string" ? saved : null;
    let choice = decision(localHash, remoteHash, baseline, prefs.prefHasUserValue("pictureChosen"));
    const conflict = JSON.stringify([options.url, localHash, remoteHash, baseline]);
    if (choice === "ask") {
      choice = account.deferredPictureConflict === conflict ? "later" : ask(account);
      account.deferredPictureConflict = choice === "later" ? conflict : null;
    }
    if (!live()) return;
    if (choice === "later") {
      await advertise(bytes, localHash);
      return;
    }

    let nextLocal = localHash, nextRemote = remoteHash, selected = bytes;
    if (choice === "server") {
      // A picture accepted for one Messenger account must not change other protocols or accounts.
      prefs.setStringPref("overridePicture", incoming ? MsnpMedia.base64(incoming) : "");
      prefs.setBoolPref("pictureChosen", true);
      nextLocal = remoteHash;
      selected = incoming;
    } else if (choice === "local") {
      try {
        await MsnpProfile.setAvatar({...options, ...profile, bytes, canContinue: live});
      } catch (error) {
        return reportStorageFailure(error);
      }
      if (!live()) return;
      nextRemote = localHash;
    }
    await advertise(selected, nextLocal);
    if (live()) {
      prefs.setStringPref("pictureSyncBaseline", JSON.stringify({
        url: options.url, local: nextLocal, remote: nextRemote,
      }));
    }
  }

  return {sync, decision};
})();
