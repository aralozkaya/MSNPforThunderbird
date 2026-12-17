"use strict";

globalThis.MsnpMedia = (() => {
  const limits = new Map([[2, 256 * 1024], [3, 2 * 1024 * 1024], [8, 2 * 1024 * 1024], [11, 65536]]);
  const appIds = new Map([[2, 1], [3, 1], [8, 17], [11, 20]]);
  const objectGUID = "A4268EEC-FEC5-49E5-95C3-F126696BDBF6";
  const encode = value => new TextEncoder().encode(value);
  const unsigned = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (bytes, pos, len) => String.fromCharCode(...bytes.subarray(pos, pos + len));
  const escape = value => String(value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"})[c]);

  function base64(bytes) {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(binary);
  }
  async function hash(bytes) {
    return base64(new Uint8Array(await crypto.subtle.digest("SHA-1", bytes)));
  }

  function descriptor(raw) {
    if (typeof raw !== "string" || raw.length > 16384) throw new Error("Invalid Messenger object.");
    let xml = raw.trim();
    if (!xml.startsWith("<")) xml = decodeURIComponent(xml);
    if (/<!|<\?/i.test(xml)) throw new Error("Invalid Messenger object markup.");
    const node = new DOMParser().parseFromString(xml, "application/xml").documentElement;
    if (node.localName !== "msnobj" || node.children.length) throw new Error("Invalid Messenger object.");
    const creator = (node.getAttribute("Creator") || "").toLowerCase();
    const type = Number(node.getAttribute("Type")), size = Number(node.getAttribute("Size"));
    const sha = node.getAttribute("SHA1D");
    if (!limits.has(type) || !Number.isSafeInteger(size) || size < 1 || size > limits.get(type) ||
        !/^[^;@\s]+@[^;@\s]+$/.test(creator) || !/^[A-Za-z0-9+/]{27}=$/.test(sha || "")) {
      throw new Error("Unsupported Messenger object descriptor.");
    }
    return {creator,type,size,sha,xml,app:appIds.get(type)};
  }

  function inspect(type, bytes) {
    if (!limits.has(type) || !bytes.length || bytes.length > limits.get(type)) throw new Error("Invalid Messenger object size.");
    const d = unsigned(bytes);
    if (type === 8) {
      // Winks remain opaque Cabinet archives. No member is extracted or executed.
      if (bytes.length < 36 || tag(bytes, 0, 4) !== "MSCF" || d.getUint32(8, true) !== bytes.length) {
        throw new Error("The wink is not a Messenger Cabinet archive.");
      }
    } else if (type === 11) {
      if (bytes.length < 60 || tag(bytes,0,4) !== "RIFF" || tag(bytes,8,4) !== "WAVE" ||
          d.getUint32(4,true) !== bytes.length - 8) throw new Error("Invalid Messenger voice clip.");
      let format = false, samples = 0, data = 0, offset = 12;
      while (offset + 8 <= bytes.length) {
        const length = d.getUint32(offset + 4,true), pos = offset + 8;
        if (length > bytes.length - pos) throw new Error("Incomplete Messenger voice clip.");
        switch (tag(bytes, offset, 4)) {
          case "fmt ":
            if (format || length < 20 || d.getUint16(pos,true) !== 0x28e || d.getUint16(pos+2,true) !== 1 ||
                d.getUint32(pos+4,true) !== 16000 || d.getUint16(pos+12,true) !== 40 ||
                d.getUint16(pos+18,true) !== 320) throw new Error("Expected a 16 kHz mono Siren voice clip.");
            format = true; break;
          case "fact":
            if (samples || length < 4) throw new Error("Invalid voice clip sample count.");
            samples = d.getUint32(pos,true); break;
          case "data":
            if (data) throw new Error("Invalid voice clip data.");
            data = length; break;
        }
        offset = pos + length + (length % 2);
      }
      if (offset !== bytes.length || !format || samples <= 0 || samples > 240000 ||
          data !== Math.ceil(samples / 320) * 40) throw new Error("Invalid voice clip duration.");
    } else {
      const png = bytes.length >= 24 && tag(bytes,0,8) === "\x89PNG\r\n\x1a\n" && tag(bytes,12,4) === "IHDR";
      const gif = bytes.length >= 13 && ["GIF87a","GIF89a"].includes(tag(bytes,0,6));
      const jpeg = type === 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
      if (!png && !gif && !jpeg) throw new Error("Expected a raster Messenger image.");
      if (png || gif) {
        const width = png ? d.getUint32(16) : d.getUint16(6,true);
        const height = png ? d.getUint32(20) : d.getUint16(8,true);
        const max = type === 2 ? 256 : 2048;
        if (!width || !height || width > max || height > max) throw new Error("Invalid Messenger image dimensions.");
      }
    }
  }

  class ObjectStore {
    constructor(username) {
      this.username = username;
      this.objects = new Map();
      this.size = 0;
    }

    async publish(type, input, {location = "TFR.tmp", friendly = "AAA=", stamp, pinPicture = false} = {}) {
      const bytes = new Uint8Array(input);
      inspect(type, bytes);
      const sha = await hash(bytes);
      const props = {Creator:this.username, Size:bytes.length, Type:type, Location:location, Friendly:friendly, SHA1D:sha};
      props.SHA1C = await hash(encode(Object.entries(props).map(pair => pair.join("")).join("")));
      if (type === 8 && stamp) props.stamp = stamp;
      const xml = "<msnobj " + Object.entries(props).map(([key,value]) => key + '="' + escape(value) + '"').join(" ") + "/>";
      const key = type + ":" + sha;
      if (!this.objects.has(key)) {
        while (this.objects.size >= 64 || this.size + bytes.length > 8 * 1024 * 1024) {
          const oldest = [...this.objects.keys()].find(id => id !== this.picture && id !== this.pendingPicture);
          this.size -= this.objects.get(oldest).bytes.length;
          this.objects.delete(oldest);
        }
        this.objects.set(key, {bytes, peers:new Set()});
        this.size += bytes.length;
      }
      if (pinPicture) this.pendingPicture = key;
      return xml;
    }

    confirmPicture() {
      if (this.picture && this.picture !== this.pendingPicture) {
        this.size -= this.objects.get(this.picture).bytes.length;
        this.objects.delete(this.picture);
      }
      this.picture = this.pendingPicture;
      this.discardPendingPicture();
    }

    discardPendingPicture() { this.pendingPicture = undefined; }

    authorize(meta, peer) {
      this.objects.get(meta.type + ":" + meta.sha)?.peers.add(peer);
    }

    lookup(meta, peer) {
      const item = this.objects.get(meta.type + ":" + meta.sha);
      if (!item || meta.creator !== this.username || item.bytes.length !== meta.size ||
          (meta.type === 3 ? ![this.picture, this.pendingPicture].includes(meta.type + ":" + meta.sha) : !item.peers.has(peer))) return null;
      return item.bytes;
    }
  }

  return {descriptor, inspect, hash, base64, ObjectStore, objectGUID};
})();
