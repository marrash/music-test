// 一鍵流程：貼遊戲連結 → 拖入規格資料夾 → 自動下載、比對、打開報告
// 用法: node run.mjs                         （互動式詢問）
//       node run.mjs <遊戲連結> <規格資料夾>    （直接執行）
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const clean = (s) => (s ?? "").trim().replace(/^["'&\s]+|["'\s]+$/g, "");

let lines;
async function ask(rl, q, def) {
  // 用 async iterator 讀行，貼上多行或用管線輸入時也不會漏掉
  lines ??= rl[Symbol.asyncIterator]();
  process.stdout.write(def ? `${q}\n  （直接 Enter 使用: ${def}）\n> ` : `${q}\n> `);
  const { value, done } = await lines.next();
  if (done && !def) throw new Error("沒有收到輸入");
  return clean(value) || def || "";
}

async function main() {
  let [url, specDir] = process.argv.slice(2).map(clean);
  // 把規格資料夾直接拖到 .bat 上時，第一個參數會是資料夾路徑
  if (url && fs.existsSync(url)) [url, specDir] = [specDir, url];
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  while (!url) {
    url = await ask(rl, "1) 貼上遊戲連結（整串含 access_token 也可以）:");
    try { new URL(url); } catch { console.log("  ✗ 不是有效的網址，請重貼"); url = ""; }
  }
  const u = new URL(url);
  const gameFolder = u.pathname.split("/").filter(Boolean)[0] || u.hostname;
  const gameId = (gameFolder.match(/(\d{3,})$/) || [, gameFolder])[1];

  const guess = [path.join(here, "..", gameId), path.join(here, "spec", gameId)].find((p) => fs.existsSync(p));
  while (!specDir || !fs.existsSync(specDir)) {
    if (specDir) console.log(`  ✗ 找不到資料夾: ${specDir}`);
    specDir = await ask(rl, "2) 規格音檔資料夾路徑（可直接把資料夾拖進這個視窗）:", guess);
  }
  rl.close();

  const outDir = path.join(here, "downloaded", gameId);
  fs.rmSync(outDir, { recursive: true, force: true });

  console.log(`\n▶ 下載遊戲音檔（${gameFolder}）…`);
  const f = spawnSync(process.execPath, [path.join(here, "fetch_game_audio.mjs"), url, outDir], { stdio: ["ignore", "inherit", "pipe"], encoding: "utf8" });
  if (f.status !== 0) { console.error(f.stderr); throw new Error("下載失敗"); }
  const skipped = (f.stderr.match(/略過/g) || []).length;
  if (skipped) console.log(`  （略過 ${skipped} 個非音檔的資源設定，屬正常）`);

  console.log(`\n▶ 比對 ${specDir}`);
  const c = spawnSync(process.execPath, [path.join(here, "compare.mjs"), specDir, outDir, path.join(here, "reports", gameId)], { stdio: "inherit" });
  if (c.status !== 0) throw new Error("比對失敗");

  const latest = fs.readdirSync(path.join(here, "reports", gameId)).sort().pop();
  const report = path.join(here, "reports", gameId, latest, "report.html");
  if (process.platform === "win32" && !process.env.NO_OPEN) spawnSync("cmd", ["/c", "start", "", report], { stdio: "ignore" });
  console.log(`\n✔ 完成，報告已開啟: ${report}`);
}

main().catch((e) => {
  console.error(`\n✗ ${e.message}`);
  process.exit(1);
});
