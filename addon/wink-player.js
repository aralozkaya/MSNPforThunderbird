import { Archive } from "./cab/libarchive.js";
import { extractWink } from "./wink-cab.js";

const status = document.getElementById("status");
try {
  const key = location.hash.slice(1);
  const encoded = await browser.msnp18.takeWink(key);
  history.replaceState(null, "", location.pathname);
  if (!encoded || encoded.length > Math.ceil(2 * 1024 * 1024 / 3) * 4) {
    throw new Error("This wink is missing or exceeds the playback size limit.");
  }
  const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
  const swf = await extractWink(bytes, Archive);
  const ruffle = window.RufflePlayer?.newest();
  if (!ruffle) throw new Error("Ruffle could not start.");
  const player = ruffle.createPlayer();
  document.getElementById("player").append(player);
  await player.ruffle().load({
    data: swf, autoplay: "on", allowScriptAccess: false, allowNetworking: "none",
    openUrlMode: "deny", socketProxy: [], showSwfDownload: false,
  });
  status.textContent = "Messenger wink";
  document.title = "Messenger wink playing";
} catch (error) {
  status.textContent = "Could not play this wink. You can save the original archive from Chat.";
  document.title = "Messenger wink unavailable";
  console.warn("Messenger wink playback:", error.message);
}
