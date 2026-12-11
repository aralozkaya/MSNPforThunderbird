"use strict";

// Check the complete CAB table and declared expansion sizes before starting the decoder.
function entries(bytes) {
  const limit = 8 * 1024 * 1024;
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = offset => data.getUint16(offset, true);
  const u32 = offset => data.getUint32(offset, true);
  const bad = () => { throw new Error("Invalid Messenger wink archive."); };
  if (bytes.length < 36 || bytes.length > 2 * 1024 * 1024 || u32(0) !== 0x4643534d ||
      u32(8) !== bytes.length || u16(24) !== 0x0103) bad();
  const table = u32(16), folders = u16(26), count = u16(28), flags = u16(30);
  if (!folders || folders > 32 || !count || count > 32 || flags & ~4) bad();
  const spareFolder = flags ? bytes[38] : 0;
  const spareBlock = flags ? bytes[39] : 0;
  const start = flags ? 40 + u16(36) : 36;
  const folderEnd = start + folders * (8 + spareFolder);
  if (table < folderEnd || table >= bytes.length) bad();
  let cursor = table, declared = 0;
  const files = new Map();
  for (let i = 0; i < count; i++) {
    const size = u32(cursor), offset = u32(cursor + 4), folder = u16(cursor + 8);
    let end = cursor + 16;
    while (end < bytes.length && bytes[end] && end - cursor < 256) end++;
    const name = new TextDecoder("utf-8", {fatal: true}).decode(bytes.subarray(cursor + 16, end));
    if (bytes[end] !== 0 || !/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,127}$/.test(name) || files.has(name.toLowerCase()) ||
        folder >= folders || size + offset > limit || (declared += size) > limit) bad();
    files.set(name.toLowerCase(), {name, size, offset, folder});
    cursor = end + 1;
  }

  let expanded = 0;
  let physicalEnd = cursor;
  for (let i = 0; i < folders; i++) {
    const record = start + i * (8 + spareFolder);
    let offset = u32(record);
    const blocks = u16(record + 4), algorithm = u16(record + 6);
    if (offset < physicalEnd || !blocks || blocks > 512 ||
        ![0, 1, 3].includes(algorithm & 15) || ((algorithm & 15) === 3 && (algorithm >> 8 < 15 || algorithm >> 8 > 21))) bad();
    let folderSize = 0;
    for (let j = 0; j < blocks; j++) {
      const packed = u16(offset + 4), unpacked = u16(offset + 6);
      offset += 8 + spareBlock + packed;
      if (offset > bytes.length || !packed || packed > 38912 || !unpacked || unpacked > 32768 ||
          (expanded += unpacked) > limit) bad();
      folderSize += unpacked;
    }
    for (const file of files.values()) {
      if (file.folder === i && file.offset + file.size > folderSize) bad();
    }
    physicalEnd = offset;
  }
  return files;
}

export async function extractWink(bytes, Archive) {
  const files = entries(bytes);
  const manifest = files.get("content.xml");
  if (!manifest || manifest.size > 65536) throw new Error("The wink manifest is missing or too large.");
  const worker = new Worker(new URL("./cab/worker-bundle.js", import.meta.url), {type:"module"});
  Archive.init({getWorker: () => worker});
  let deadline;
  const startup = new Promise((resolve, reject) => {
    worker.addEventListener("error", () => reject(new Error("The wink decoder failed.")), {once:true});
    worker.addEventListener("messageerror", () => reject(new Error("The wink decoder failed.")), {once:true});
    deadline = setTimeout(() => reject(new Error("The wink decoder timed out.")), 15000);
  });
  try {
    const archive = await Promise.race([Archive.open(new File([bytes], "wink.cab")), startup]);
    const xml = await (await archive.extractSingleFile(manifest.name)).text();
    if (/<!DOCTYPE/i.test(xml)) throw new Error("Invalid wink manifest.");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const animation = [...doc.getElementsByTagNameNS("*", "item")]
      .find(item => item.getAttribute("type")?.toLowerCase() === "animation");
    const member = files.get(animation?.getAttribute("file")?.toLowerCase());
    if (doc.documentElement.getAttribute("type")?.toLowerCase() !== "wink" || !member) {
      throw new Error("The CAB does not contain a Messenger wink animation.");
    }
    const swf = await (await archive.extractSingleFile(member.name)).arrayBuffer();
    const header = new Uint8Array(swf, 0, Math.min(swf.byteLength, 8));
    const signature = String.fromCharCode(...header.subarray(0, 3));
    if (swf.byteLength < 8 || swf.byteLength !== member.size || !["FWS", "CWS", "ZWS"].includes(signature) ||
        new DataView(swf).getUint32(4, true) > 8 * 1024 * 1024) {
      throw new Error("Invalid wink animation.");
    }
    return swf;
  } finally {
    clearTimeout(deadline);
    worker.terminate();
    Archive.init();
  }
}
