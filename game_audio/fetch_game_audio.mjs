// 從 Cocos Creator 3.x 打包的 H5 遊戲抓出所有 AudioClip（含原始名稱）並下載
// 用法: node fetch_game_audio.mjs <遊戲網址或根目錄> [輸出資料夾]
// 例: node fetch_game_audio.mjs "https://download-dev.jodolan.com/S5G-H5-99918/" downloaded/99918
import fs from "node:fs/promises";
import path from "node:path";

const input = process.argv[2];
if (!input) {
  console.error("用法: node fetch_game_audio.mjs <遊戲網址> [輸出資料夾]");
  process.exit(1);
}
// 去掉 query string，只保留遊戲根目錄（避免把 access_token 帶進資源請求）
const u = new URL(input);
u.search = "";
u.hash = "";
const root = u.href.replace(/[^/]*$/, "");
const outDir = path.resolve(process.argv[3] || "downloaded");

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const HEX = "0123456789abcdef";
function decodeUuid(s) {
  const at = s.indexOf("@");
  if (at >= 0) return decodeUuid(s.slice(0, at)) + s.slice(at);
  if (s.length !== 22) return s; // 已是完整 uuid 或 pack id
  let hex = s.slice(0, 2);
  for (let i = 2; i < 22; i += 2) {
    const l = B64.indexOf(s[i]);
    const r = B64.indexOf(s[i + 1]);
    hex += HEX[l >> 2] + HEX[((l & 3) << 2) | (r >> 4)] + HEX[r & 0xf];
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function getJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

// settings.json 的檔名帶 hash，從 index.html 找不到時改讀 src/ 下的 import-map 推不出來，
// 所以先抓首頁 HTML / application.js 找出 settings 路徑
async function findSettings() {
  const html = await fetch(root).then((r) => r.text());
  const appMatch = html.match(/application\.[0-9a-f]+\.js/);
  const candidates = [];
  if (appMatch) {
    const app = await fetch(root + appMatch[0]).then((r) => r.text());
    const m = app.match(/settings\.[0-9a-f]+\.json/);
    if (m) candidates.push("src/" + m[0]);
  }
  const m2 = html.match(/src\/settings\.[0-9a-f]+\.json/);
  if (m2) candidates.push(m2[0]);
  candidates.push("src/settings.json");
  for (const c of candidates) {
    try {
      return await getJson(root + c);
    } catch {}
  }
  throw new Error("找不到 settings.json");
}

// 從一個 asset 的序列化資料中抓出 AudioClip: [classIdx,"name",".mp3",duration]
const CLIP_RE = /^\[+\d+,"([^"]+)","(\.(?:mp3|ogg|wav|m4a|aac|webm))",([\d.eE-]+)/;

async function main() {
  const settings = await findSettings();
  const vers = settings.assets.bundleVers;
  const clips = [];
  for (const [bundle, ver] of Object.entries(vers)) {
    const cfg = await getJson(`${root}assets/${bundle}/config.${ver}.json`);
    const uuidOf = (id) => decodeUuid(typeof id === "number" ? cfg.uuids[id] : id);
    const nativeVer = new Map();
    for (let i = 0; i < cfg.versions.native.length; i += 2) {
      nativeVer.set(uuidOf(cfg.versions.native[i]), cfg.versions.native[i + 1]);
    }
    if (nativeVer.size === 0) continue;
    const packs = cfg.packs || {};
    const imp = cfg.versions.import;
    for (let i = 0; i < imp.length; i += 2) {
      const rawId = typeof imp[i] === "number" ? cfg.uuids[imp[i]] : imp[i];
      const id = decodeUuid(rawId);
      const url = `${root}assets/${bundle}/import/${id.slice(0, 2)}/${id}.${imp[i + 1]}.json`;
      let j;
      try {
        j = await getJson(url);
      } catch (e) {
        console.warn("略過", e.message);
        continue;
      }
      if (!Array.isArray(j) || !Array.isArray(j[5])) continue;
      const members = packs[rawId] ? packs[rawId].map((k) => uuidOf(k)) : [id];
      j[5].forEach((entry, k) => {
        const m = JSON.stringify(entry).match(CLIP_RE);
        if (!m) return;
        const uuid = members[k];
        const nv = nativeVer.get(uuid);
        if (!nv) return;
        clips.push({
          bundle,
          name: m[1],
          ext: m[2],
          duration: Number(m[3]),
          uuid,
          url: `${root}assets/${bundle}/native/${uuid.slice(0, 2)}/${uuid}.${nv}${m[2]}`,
        });
      });
    }
  }

  await fs.mkdir(outDir, { recursive: true });
  for (const c of clips) {
    const r = await fetch(c.url);
    if (!r.ok) {
      c.error = `HTTP ${r.status}`;
      console.warn("下載失敗", c.name, c.url, r.status);
      continue;
    }
    const buf = Buffer.from(await r.arrayBuffer());
    c.file = `${c.bundle}__${c.name}${c.ext}`;
    c.bytes = buf.length;
    await fs.writeFile(path.join(outDir, c.file), buf);
  }
  await fs.writeFile(path.join(outDir, "manifest.json"), JSON.stringify({ root, fetchedAt: new Date().toISOString(), clips }, null, 2));
  console.log(`共找到 ${clips.length} 個音檔，已下載到 ${outDir}`);
  const byBundle = {};
  for (const c of clips) byBundle[c.bundle] = (byBundle[c.bundle] || 0) + 1;
  console.log(byBundle);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
