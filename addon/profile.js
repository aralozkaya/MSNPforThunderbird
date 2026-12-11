"use strict";

globalThis.MsnpProfile = (() => {
  const { all, first, text, escape, endpoint, post, envelope } = globalThis.MsnpSoap;
  const ns = "http://www.msn.com/webservices/storage/2008";
  const path = "/storageservice/SchematizedStore.asmx";
  const maxBytes = 1024 * 1024;

  function dimensions(data) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (data.length >= 33 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a &&
        view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452) {
      return ["image/png", view.getUint32(16), view.getUint32(20)];
    }
    if (data.length >= 13 && ["GIF87a", "GIF89a"].includes(String.fromCharCode(...data.subarray(0, 6)))) {
      return ["image/gif", view.getUint16(6, true), view.getUint16(8, true)];
    }
    if (data.length >= 4 && view.getUint16(0) === 0xffd8) {
      let offset = 2;
      while (offset + 4 <= data.length && data[offset++] === 0xff) {
        while (offset < data.length && data[offset] === 0xff) offset++;
        const marker = data[offset++];
        if (marker === 0xd9 || marker === 0xda || offset + 2 > data.length) break;
        const length = view.getUint16(offset);
        if (length < 2 || offset + length > data.length) break;
        if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8) {
          return ["image/jpeg", view.getUint16(offset + 5), view.getUint16(offset + 3)];
        }
        offset += length;
      }
    }
    throw new Error("The picture must be a PNG, JPEG, or GIF image.");
  }

  // Flatten the first frame through Thunderbird's decoder before handing an image to chat UI or peers.
  function raster(data) {
    if (!(data instanceof Uint8Array) && !(ArrayBuffer.isView(data) && data.BYTES_PER_ELEMENT === 1)) {
      throw new Error("The display picture has an invalid format.");
    }
    if (!data.byteLength || data.byteLength > maxBytes) throw new Error("The display picture must be at most 1 MiB.");
    const [type, width, height] = dimensions(data);
    if (!width || !height || width > 1024 || height > 1024) {
      throw new Error("The display picture must fit within 1024 × 1024 pixels.");
    }
    const images = Cc["@mozilla.org/image/tools;1"].getService(Ci.imgITools);
    const input = Cc["@mozilla.org/binaryinputstream;1"].createInstance(Ci.nsIBinaryInputStream);
    try {
      const image = images.decodeImageFromArrayBuffer(Uint8Array.from(data).buffer, type);
      if (image.width !== width || image.height !== height) throw new Error();
      const scale = Math.min(1, 256 / Math.max(width, height));
      const w = Math.max(1, Math.round(width * scale));
      const h = Math.max(1, Math.round(height * scale));
      input.setInputStream(images.encodeScaledImage(image, "image/png", w, h));
      const count = input.available();
      if (!count || count > maxBytes) throw new Error();
      const binary = input.readBytes(count);
      return { bytes: Uint8Array.from(binary, b => b.charCodeAt(0)), mime: "image/png", width: w, height: h,
        dataURI: "data:image/png;base64," + btoa(binary) };
    } catch {
      throw new Error("Thunderbird could not decode the display picture.");
    } finally {
      try { input.close(); } catch {}
    }
  }

  function tileUrl(value, storage) {
    if (!value) return null;
    try {
      const tile = new URL(value, storage);
      if (tile.origin === storage.origin && tile.protocol === "https:" && !tile.username && !tile.password && !tile.hash) {
        return tile.href;
      }
    } catch {}
    return null;
  }

  async function readAvatar({ url, avatarUrl, signal }) {
    const location = tileUrl(avatarUrl, endpoint(url, path));
    if (!location) return null;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal?.aborted) cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, 15000);
    try {
      const response = await fetch(location, { credentials: "omit", referrerPolicy: "no-referrer", redirect: "error",
        cache: "no-store", signal: controller.signal });
      if (!response.ok || Number(response.headers.get("content-length")) > maxBytes) {
        cancel();
        throw new Error();
      }
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) {
          await reader.cancel();
          throw new Error();
        }
        chunks.push(value);
      }
      const data = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        data.set(chunk, offset);
        offset += chunk.length;
      }
      return raster(data);
    } catch {
      throw new Error("The Messenger display picture could not be downloaded or decoded.");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }

  async function call(options, action, content) {
    const soap = `<s:Envelope xmlns:s="${envelope}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
      <s:Header><StorageUserHeader xmlns="${ns}"><Puid>0</Puid><TicketToken>${escape(options.ticket)}</TicketToken>
      </StorageUserHeader></s:Header><s:Body><${action} xmlns="${ns}">${content}</${action}></s:Body></s:Envelope>`;
    const body = await post(endpoint(options.url, path), '"' + ns + '/' + action + '"', soap, options.signal);
    const result = Array.from(body.children).find(child => child.localName === action + "Response" && child.namespaceURI === ns);
    if (!result) throw new Error("The storage service returned an unexpected reply.");
    return result;
  }
  const direct = (element, name) => Array.from(element?.children || []).find(el => el.localName === name)?.textContent.trim() || "";

  async function read(options) {
    const body = await call(options, "GetProfile", `<profileHandle><Alias><NameSpace>MyCidStuff</NameSpace>
      <Name>${escape(options.ownerCid || "0")}</Name></Alias><RelationshipName>MyProfile</RelationshipName></profileHandle>
      <profileAttributes><ResourceID>true</ResourceID><DateModified>true</DateModified><ExpressionProfileAttributes>
      <ResourceID>true</ResourceID><DisplayName>true</DisplayName><PersonalStatus>true</PersonalStatus>
      <StaticUserTilePublicURL>true</StaticUserTilePublicURL><Photo>true</Photo></ExpressionProfileAttributes></profileAttributes>`);
    const profile = first(body, "GetProfileResult");
    if (!profile) throw new Error("The storage service did not return a profile.");
    const expression = first(profile, "ExpressionProfile");
    const photo = expression && first(expression, "Photo");
    const tile = photo && all(photo, "DocumentStream").find(item =>
      direct(item, "DocumentStreamType") === "UserTileStatic" || direct(item, "DocumentStreamName") === "UserTileStatic");
    const source = photo ? direct(tile, "PreAuthURL") : direct(expression, "StaticUserTilePublicURL");
    const avatarUrl = tileUrl(source, endpoint(options.url, path));
    return { profileId: direct(profile, "ResourceID"), expressionId: direct(expression, "ResourceID"),
      photoId: direct(photo, "ResourceID"), displayName: direct(expression, "DisplayName"),
      personalStatus: direct(expression, "PersonalStatus"), avatarUrl, avatarUnavailable: Boolean(source && !avatarUrl) };
  }

  async function update(options) {
    if (!options.profileId) throw new Error("Load the storage profile before updating it.");
    const fields = [], clear = [];
    for (const [key, tag] of [["displayName", "DisplayName"], ["personalStatus", "PersonalStatus"]]) {
      if (options[key] === undefined) continue;
      const value = String(options[key]).replace(/[\r\n]+/g, " ").trim();
      if (value) fields.push(`<${tag}>${escape(value)}</${tag}>`);
      else clear.push(`<${tag}>true</${tag}>`);
    }
    if (!fields.length && !clear.length) return;
    await call(options, "UpdateProfile", `<profile><ResourceID>${escape(options.profileId)}</ResourceID>
      <ExpressionProfile><FreeText>Update</FreeText>${fields.join("")}${clear.length ? "<Flags>0</Flags>" : ""}</ExpressionProfile></profile>
      ${clear.length ? "<profileAttributesToDelete><ExpressionProfileAttributes>" + clear.join("") + "</ExpressionProfileAttributes></profileAttributesToDelete>" : ""}`);
  }

  async function setAvatar(options) {
    const { profileId, expressionId, photoId, bytes } = options;
    if (bytes === null) {
      if (!photoId) {
        if (options.avatarUrl || options.avatarUnavailable) throw new Error("The server picture has no removable photo ID.");
        return;
      }
      if (!expressionId) throw new Error("Load the photo's storage profile before removing it.");
      await call(options, "DeleteRelationships", `<sourceHandle><ResourceID>${escape(expressionId)}</ResourceID></sourceHandle>
        <targetHandles><ObjectHandle><ResourceID>${escape(photoId)}</ResourceID></ObjectHandle></targetHandles>`);
      if (options.canContinue && !options.canContinue()) return;
      const updated = await read(options);
      if (updated.avatarUrl || updated.avatarUnavailable) throw new Error("The storage service retained the display picture.");
      return;
    }
    if (!photoId && !profileId) throw new Error("Load the storage profile before adding a photo.");
    const image = raster(bytes);
    const photo = `<document xsi:type="Photo">${photoId ? "<ResourceID>" + escape(photoId) + "</ResourceID>" : ""}
      <Name>Messenger display picture</Name><DocumentStreams><DocumentStream xsi:type="PhotoStream"><DataSize>0</DataSize>
      <MimeType>image/png</MimeType><DocumentStreamType>UserTileStatic</DocumentStreamType>
      <Data>${image.dataURI.slice("data:image/png;base64,".length)}</Data></DocumentStream></DocumentStreams></document>`;
    if (photoId) {
      await call(options, "UpdateDocument", photo);
      return photoId;
    }
    const result = await call(options, "CreateDocument", `<parentHandle><Alias><NameSpace>MyCidStuff</NameSpace>
      <Name>${escape(profileId.split("!")[0])}</Name></Alias><RelationshipName>/MyProfile/ExpressionProfile</RelationshipName>
      </parentHandle>${photo}<relationshipName>ProfilePhoto</relationshipName>`);
    const id = text(result, "CreateDocumentResult");
    if (!id) throw new Error("The storage service did not return a photo ID.");
    return id;
  }

  return { raster, read, readAvatar, update, setAvatar };
})();
