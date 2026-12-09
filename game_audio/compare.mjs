// 比對「規格音檔資料夾」與「遊戲實際下載的音檔」
// 用法: node compare.mjs <規格資料夾> <遊戲音檔資料夾(含 manifest.json)> [報告輸出資料夾]
// 例: node compare.mjs ../99918 downloaded/99918 reports
//
// 判定方式（不只比檔名，也比內容）:
//   1. 以檔名（不含副檔名）配對規格檔 ↔ 遊戲音檔
//   2. sha256 相同 → IDENTICAL（檔案完全一樣）
//   3. 否則解碼成 PCM，計算頻譜相似度、長度差、音量差 → MATCH / WARN / MISMATCH
//   4. 另外用內容找出每個規格檔「最像」的遊戲音檔，抓出檔案放錯/對調的情況
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { MPEGDecoder } from "mpg123-decoder";

// 參數: <規格資料夾> <遊戲音檔資料夾> [報告輸出資料夾] [--common <公版資料夾>] [--no-common]
const argv = process.argv.slice(2);
const positional = [];
let commonDirArg = path.join(path.dirname(fileURLToPath(import.meta.url)), "common");
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--common") commonDirArg = argv[++i];
  else if (argv[i] === "--no-common") commonDirArg = null;
  else positional.push(argv[i]);
}
const [specDirArg, gameDirArg, outArg] = positional;
if (!specDirArg || !gameDirArg) {
  console.error("用法: node compare.mjs <規格資料夾> <遊戲音檔資料夾> [報告輸出資料夾] [--common <公版資料夾>] [--no-common]");
  process.exit(1);
}
const specDir = path.resolve(specDirArg);
const gameDir = path.resolve(gameDirArg);
const outRoot = path.resolve(outArg || "reports");
const commonDir = commonDirArg ? path.resolve(commonDirArg) : null;

// ---- 門檻（可依實際情況調整）----
const TH = {
  matchScore: 0.97, // 頻譜相似度 ≥ 此值視為同一個聲音
  mismatchScore: 0.85, // 低於此值視為不同聲音
  durationSec: 0.1, // 有效長度差容許值（秒）
  levelDb: 1.5, // 音量差容許值（dB）
};

const AUDIO_EXT = new Set([".mp3", ".wav", ".ogg", ".m4a"]);
const SR = 22050;
const FRAME = 1024;
const HOP = 512;
const BANDS = 48;

// ---------- 檔案 ----------
async function walk(dir) {
  const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (AUDIO_EXT.has(path.extname(e.name).toLowerCase())) out.push(p);
  }
  return out;
}
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// ---------- 解碼 ----------
let mpeg;
function parseWav(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let off = 12, fmt = null, data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = dv.getUint32(off + 4, true);
    if (id === "fmt ") fmt = { ch: dv.getUint16(off + 10, true), sr: dv.getUint32(off + 12, true), bits: dv.getUint16(off + 22, true), tag: dv.getUint16(off + 8, true) };
    if (id === "data") data = { off: off + 8, size };
    off += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error("WAV 格式無法解析");
  const bps = fmt.bits / 8, n = Math.floor(data.size / (bps * fmt.ch));
  const chans = Array.from({ length: fmt.ch }, () => new Float32Array(n));
  for (let i = 0; i < n; i++)
    for (let c = 0; c < fmt.ch; c++) {
      const p = data.off + (i * fmt.ch + c) * bps;
      let v;
      if (fmt.tag === 3) v = dv.getFloat32(p, true);
      else if (fmt.bits === 16) v = dv.getInt16(p, true) / 32768;
      else if (fmt.bits === 24) v = ((dv.getUint8(p) | (dv.getUint8(p + 1) << 8) | (dv.getInt8(p + 2) << 16))) / 8388608;
      else if (fmt.bits === 32) v = dv.getInt32(p, true) / 2147483648;
      else v = (dv.getUint8(p) - 128) / 128;
      chans[c][i] = v;
    }
  return { channelData: chans, sampleRate: fmt.sr };
}

async function decode(file, buf) {
  const ext = path.extname(file).toLowerCase();
  let res;
  if (ext === ".mp3") {
    await mpeg.reset();
    res = mpeg.decode(new Uint8Array(buf));
    if (res.errors?.length && !res.samplesDecoded) throw new Error(res.errors[0].message);
  } else if (ext === ".wav") res = parseWav(buf);
  else throw new Error(`尚不支援 ${ext}`);
  const { channelData, sampleRate } = res;
  const n = channelData[0].length;
  const mono = new Float32Array(n);
  for (const ch of channelData) for (let i = 0; i < n; i++) mono[i] += ch[i] / channelData.length;
  return { sampleRate, channels: channelData.length, mono, duration: n / sampleRate };
}

// ---------- 特徵 ----------
function resample(x, from, to) {
  if (from === to) return x;
  const n = Math.floor((x.length * to) / from), y = new Float32Array(n), r = from / to;
  for (let i = 0; i < n; i++) {
    const t = i * r, k = Math.floor(t), f = t - k;
    y[i] = (x[k] ?? 0) * (1 - f) + (x[k + 1] ?? 0) * f;
  }
  return y;
}
// 去除頭尾靜音（-60 dBFS），回傳有效區段
function trim(x, sr) {
  const th = 0.001, win = Math.floor(sr * 0.01);
  let s = 0, e = x.length;
  const loud = (a) => { let m = 0; for (let i = a; i < Math.min(a + win, x.length); i++) m = Math.max(m, Math.abs(x[i])); return m > th; };
  while (s < e && !loud(s)) s += win;
  while (e > s && !loud(Math.max(s, e - win))) e -= win;
  return x.subarray(s, Math.max(s, e));
}
function rmsDb(x) {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return x.length ? 10 * Math.log10(s / x.length + 1e-12) : -120;
}
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let b = n >> 1;
    for (; j & b; b >>= 1) j ^= b;
    j ^= b;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const p = i + k, q = p + len / 2;
        const tr = re[q] * cr - im[q] * ci, ti = re[q] * ci + im[q] * cr;
        re[q] = re[p] - tr; im[q] = im[p] - ti; re[p] += tr; im[p] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}
const HANN = Float32Array.from({ length: FRAME }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FRAME));
const EDGES = Array.from({ length: BANDS + 1 }, (_, b) => Math.round((40 * Math.pow(10000 / 40, b / BANDS) * FRAME) / SR));
function spectrogram(x) {
  const frames = Math.max(1, Math.floor((x.length - FRAME) / HOP) + 1);
  const feat = new Float32Array(frames * BANDS);
  const re = new Float32Array(FRAME), im = new Float32Array(FRAME);
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < FRAME; i++) { re[i] = (x[f * HOP + i] ?? 0) * HANN[i]; im[i] = 0; }
    fft(re, im);
    for (let b = 0; b < BANDS; b++) {
      let e = 0;
      for (let k = EDGES[b]; k < Math.max(EDGES[b] + 1, EDGES[b + 1]); k++) e += re[k] * re[k] + im[k] * im[k];
      feat[f * BANDS + b] = 10 * Math.log10(e + 1e-9);
    }
  }
  return { feat, frames };
}
// 在 ±maxLag 幀內找最佳對齊，回傳 Pearson 相關 × 重疊覆蓋率
function similarity(A, B, maxLag = 10, step = 1) {
  let best = -1, bestLag = 0;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const a0 = Math.max(0, lag), b0 = Math.max(0, -lag);
    const n = Math.min(A.frames - a0, B.frames - b0);
    if (n <= 0) continue;
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, c = 0;
    for (let f = 0; f < n; f += step)
      for (let k = 0; k < BANDS; k++) {
        const x = A.feat[(a0 + f) * BANDS + k], y = B.feat[(b0 + f) * BANDS + k];
        sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y; c++;
      }
    const cov = sab / c - (sa / c) * (sb / c);
    const va = saa / c - (sa / c) ** 2, vb = sbb / c - (sb / c) ** 2;
    const corr = va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : va === vb ? 1 : 0;
    const score = corr * (n / Math.max(A.frames, B.frames));
    if (score > best) { best = score; bestLag = lag; }
  }
  return { score: best, lagSec: (bestLag * HOP) / SR };
}

async function analyze(file) {
  const buf = await fs.readFile(file);
  const info = { file, bytes: buf.length, sha256: sha256(buf) };
  try {
    const d = await decode(file, buf);
    const mono = resample(d.mono, d.sampleRate, SR);
    const active = trim(mono, SR);
    Object.assign(info, {
      sampleRate: d.sampleRate,
      channels: d.channels,
      duration: d.duration,
      activeDuration: active.length / SR,
      levelDb: rmsDb(active),
      spec: spectrogram(active),
    });
  } catch (e) {
    info.error = e.message;
  }
  return info;
}

// ---------- 主流程 ----------
const r3 = (v) => (v == null || Number.isNaN(v) ? null : Math.round(v * 1000) / 1000);

async function main() {
  mpeg = new MPEGDecoder();
  await mpeg.ready;

  const manifest = JSON.parse(await fs.readFile(path.join(gameDir, "manifest.json"), "utf8"));
  const specFiles = await walk(specDir);
  const spec = [];
  for (const f of specFiles) spec.push({ group: "game", name: path.basename(f, path.extname(f)), ...(await analyze(f)) });

  // 公版音效：清單來自 common_sounds.json，基準檔放在 common/audio/
  let common = null;
  if (commonDir) {
    const listFile = path.join(commonDir, "common_sounds.json");
    try {
      common = JSON.parse(await fs.readFile(listFile, "utf8"));
    } catch {
      console.warn(`找不到公版清單 ${listFile}，略過公版檢查`);
    }
  }
  // 舊格式（頂層 bundle + sounds）視為單一組
  const sets = !common ? [] : common.sets || [{ id: "common", title: "公版音效", bundle: common.bundle, dir: "audio", sounds: common.sounds }];
  const skippedSets = [];
  for (const set of sets) {
    if (set.optional && !manifest.clips.some((c) => c.bundle === set.bundle)) {
      skippedSets.push(set);
      console.log(`  遊戲沒有 ${set.bundle} 資源，略過「${set.title}」`);
      continue;
    }
    const audioDir = path.join(commonDir, set.dir || "audio");
    const files = (await fs.readdir(audioDir).catch(() => []))
      .filter((n) => AUDIO_EXT.has(path.extname(n).toLowerCase()))
      .map((n) => path.join(audioDir, n));
    for (const snd of set.sounds) {
      // 只有沒限定 bundle 的舊式公版才讓遊戲規格同名檔覆蓋
      if (!set.optional && spec.some((s) => s.group === "game" && s.name === snd.name)) {
        console.log(`  公版 ${snd.name} 在遊戲規格資料夾也有，以遊戲規格為準`);
        continue;
      }
      const f = files.find((p) => path.basename(p, path.extname(p)) === snd.name);
      spec.push({ group: set.id, set, name: snd.name, when: snd.when, ...(f ? await analyze(f) : { file: null }) });
    }
  }
  const setBundles = new Set(sets.map((s) => s.bundle));
  const nCommon = spec.filter((s) => s.group !== "game").length;
  console.log(`規格音檔 ${spec.length - nCommon} 個 + 公版 ${nCommon} 個，遊戲音檔 ${manifest.clips.length} 個，分析中…`);
  const game = [];
  for (const c of manifest.clips) {
    if (!c.file) { game.push({ ...c, error: c.error || "未下載" }); continue; }
    game.push({ ...c, ...(await analyze(path.join(gameDir, c.file))) });
  }

  const results = [];
  const usedGame = new Set();
  for (const s of spec) {
    // optional 組（如 blitz）只跟自己的 bundle 配對，避免 logo / button 這類通用名稱配錯
    const same = game.filter((g) => g.name === s.name && (!s.set?.optional || g.bundle === s.set.bundle));
    // 同名時：公版優先配自己的 bundle，遊戲音效優先配非公版 bundle
    const g = s.set
      ? same.find((x) => x.bundle === s.set.bundle) || same[0]
      : same.find((x) => !setBundles.has(x.bundle)) || same[0];
    const row = {
      group: s.group,
      name: s.name,
      when: s.when,
      specPath: s.file,
      specFile: s.file ? path.relative(s.set ? commonDir : specDir, s.file) : null,
      specDuration: r3(s.duration),
      gameBundle: g?.bundle ?? null,
      gameUrl: g?.url ?? null,
      gameDuration: r3(g?.duration),
      reasons: [],
    };
    if (same.length > 1) row.reasons.push(`遊戲中有 ${same.length} 個同名音檔（${same.map((x) => x.bundle).join(", ")}）`);
    if (!g) {
      row.status = "MISSING";
      row.reasons.push("遊戲資源中找不到同名音檔");
    } else if (!s.file) {
      usedGame.add(g);
      row.status = g.error ? "ERROR" : "PRESENT";
      row.reasons.push(g.error ? `遊戲檔解碼失敗: ${g.error}` : "公版沒有基準檔，只確認遊戲裡有這個音檔");
    } else {
      usedGame.add(g);
      if (s.error || g.error) {
        row.status = "ERROR";
        row.reasons.push(s.error ? `規格檔解碼失敗: ${s.error}` : `遊戲檔解碼失敗: ${g.error}`);
      } else if (s.sha256 === g.sha256) {
        row.status = "IDENTICAL";
        row.score = 1;
      } else {
        const sim = similarity(s.spec, g.spec);
        row.score = r3(sim.score);
        row.offsetSec = r3(sim.lagSec);
        row.durationDiff = r3(g.activeDuration - s.activeDuration);
        row.levelDiffDb = r3(g.levelDb - s.levelDb);
        if (sim.score < TH.mismatchScore) {
          row.status = "MISMATCH";
          row.reasons.push(`內容相似度僅 ${row.score}`);
        } else {
          if (sim.score < TH.matchScore) row.reasons.push(`內容相似度 ${row.score} 偏低`);
          if (Math.abs(row.durationDiff) > TH.durationSec) row.reasons.push(`有效長度差 ${row.durationDiff}s`);
          if (Math.abs(row.levelDiffDb) > TH.levelDb) row.reasons.push(`音量差 ${row.levelDiffDb} dB`);
          if (s.channels !== g.channels) row.reasons.push(`聲道數不同（規格 ${s.channels} / 遊戲 ${g.channels}）`);
          row.status = row.reasons.length ? "WARN" : "MATCH";
          if (s.sampleRate !== g.sampleRate) row.note = `取樣率 規格 ${s.sampleRate} / 遊戲 ${g.sampleRate}`;
        }
      }
    }
    // 用內容找最像的遊戲音檔（偵測放錯檔/對調）
    if (s.file && !s.error) {
      let best = null;
      for (const c of game) {
        if (c.error || !c.spec) continue;
        const ratio = Math.min(c.activeDuration, s.activeDuration) / Math.max(c.activeDuration, s.activeDuration || 1e-9);
        if (ratio < 0.6) continue;
        const sc = c.sha256 === s.sha256 ? 1 : similarity(s.spec, c.spec, 6, 2).score;
        if (!best || sc > best.score) best = { name: c.name, bundle: c.bundle, score: sc };
      }
      if (best) {
        row.bestContentMatch = `${best.bundle}/${best.name}`;
        row.bestContentScore = r3(best.score);
        if (best.name !== s.name && best.score >= TH.matchScore && (row.score ?? 0) < best.score - 0.02) {
          row.reasons.push(`內容最像遊戲的「${best.name}」，可能放錯檔`);
          if (row.status === "MATCH" || row.status === "IDENTICAL") row.status = "WARN";
        }
      }
    }
    results.push(row);
  }

  const extras = game
    .filter((g) => !usedGame.has(g))
    .map((g) => ({ name: g.name, bundle: g.bundle, duration: r3(g.duration), url: g.url }));

  const summary = {};
  const groupSummary = { game: {} };
  for (const r of results) {
    summary[r.status] = (summary[r.status] || 0) + 1;
    groupSummary[r.group] ??= {};
    groupSummary[r.group][r.status] = (groupSummary[r.group][r.status] || 0) + 1;
  }
  const commonSets = sets.map((set) => ({ id: set.id, title: set.title, bundle: set.bundle, note: set.note, optional: !!set.optional, skipped: skippedSets.includes(set) }));

  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "_").slice(0, 15);
  const outDir = path.join(outRoot, stamp);
  await fs.mkdir(outDir, { recursive: true });
  const report = { generatedAt: new Date().toISOString(), specDir, commonDir: common ? commonDir : null, gameDir, gameRoot: manifest.root, thresholds: TH, summary, groupSummary, commonSets, results, extras };
  await fs.writeFile(path.join(outDir, "report.json"), JSON.stringify(report, null, 2));
  await fs.writeFile(path.join(outDir, "report.csv"), "﻿" + toCsv(results));
  await fs.writeFile(path.join(outDir, "report.html"), toHtml(report, outDir));

  for (const set of commonSets) if (!set.skipped) console.log(`${set.title}:`, groupSummary[set.id] || {});
  console.log("遊戲音效:", groupSummary.game);
  console.log(`遊戲有但規格沒有: ${extras.length} 個`);
  for (const r of results.filter((r) => !["IDENTICAL", "MATCH", "PRESENT"].includes(r.status)))
    console.log(`  [${r.status}] ${r.group !== "game" ? `(${sets.find((x) => x.id === r.group)?.title}) ` : ""}${r.name}: ${r.reasons.join("；")}`);
  console.log(`報告: ${path.join(outDir, "report.html")}`);
}

function toCsv(rows) {
  const cols = ["group", "status", "name", "specFile", "gameBundle", "specDuration", "gameDuration", "score", "durationDiff", "levelDiffDb", "offsetSec", "bestContentMatch", "bestContentScore", "reasons", "gameUrl"];
  const esc = (v) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(Array.isArray(r[c]) ? r[c].join("；") : r[c])).join(","))].join("\r\n");
}

function toHtml(rep, outDir) {
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const order = { MISSING: 0, ERROR: 1, MISMATCH: 2, WARN: 3, PRESENT: 4, MATCH: 5, IDENTICAL: 6 };
  const sortRows = (rs) => [...rs].sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name));
  const specSrc = (r) => (r.specPath ? path.relative(outDir, r.specPath).split(path.sep).join("/") : "");
  const label = { IDENTICAL: "完全相同", MATCH: "內容相符", PRESENT: "僅確認存在", WARN: "需確認", MISMATCH: "內容不符", MISSING: "缺少", ERROR: "錯誤" };
  const chipsOf = (sum) => Object.entries(sum).sort((a, b) => order[a[0]] - order[b[0]]).map(([k, v]) => `<span class="chip s-${k}">${label[k]} ${v}</span>`).join("");
  const table = (rs) => `<div class="wrap"><table><thead><tr><th>狀態</th><th>名稱</th><th>相似度</th><th>長度 規格/遊戲(s)</th><th>長度差</th><th>音量差(dB)</th><th>說明</th><th>規格</th><th>遊戲</th></tr></thead><tbody>
${sortRows(rs).map((r) => `<tr><td><span class="chip s-${r.status}">${label[r.status]}</span></td><td>${esc(r.name)}<div class="mut">${esc(r.when ?? r.gameBundle ?? "")}</div></td>
<td class="num">${r.score ?? ""}</td><td class="num">${r.specDuration ?? ""} / ${r.gameDuration ?? ""}</td><td class="num">${r.durationDiff ?? ""}</td><td class="num">${r.levelDiffDb ?? ""}</td>
<td>${esc(r.reasons.join("；"))}${r.note ? `<div class="mut">${esc(r.note)}</div>` : ""}</td>
<td>${r.specPath ? `<audio controls preload="none" src="${esc(specSrc(r))}"></audio>` : ""}</td><td>${r.gameUrl ? `<audio controls preload="none" src="${esc(r.gameUrl)}"></audio>` : ""}</td></tr>`).join("\n")}
</tbody></table></div>`;
  const gameRows = rep.results.filter((r) => r.group === "game");
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>音檔比對報告</title><style>
:root{--bg:#fff;--fg:#1d1d1f;--mut:#6b6b70;--line:#e3e3e6;--ok:#1a7f37;--warn:#9a6700;--bad:#cf222e;--okbg:#dafbe1;--warnbg:#fff8c5;--badbg:#ffebe9}
@media (prefers-color-scheme:dark){:root{--bg:#161618;--fg:#ececee;--mut:#9a9aa0;--line:#2e2e32;--ok:#3fb950;--warn:#d29922;--bad:#f85149;--okbg:#12261a;--warnbg:#2b2410;--badbg:#2d1414}}
body{background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,"Microsoft JhengHei",sans-serif;margin:0;padding:24px 16px;max-width:1200px;margin:auto}
h1{font-size:20px;margin:0 0 4px}.mut{color:var(--mut)}.chips{display:flex;gap:8px;flex-wrap:wrap;margin:16px 0}
.chip{padding:3px 10px;border-radius:999px;font-weight:600;font-size:13px}
.s-IDENTICAL,.s-MATCH,.s-PRESENT{background:var(--okbg);color:var(--ok)}h2{font-size:16px;margin:28px 0 4px}.s-WARN{background:var(--warnbg);color:var(--warn)}.s-MISMATCH,.s-MISSING,.s-ERROR{background:var(--badbg);color:var(--bad)}
.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
th{font-size:12px;color:var(--mut);font-weight:600;position:sticky;top:0;background:var(--bg)}td.num{font-variant-numeric:tabular-nums;text-align:right}
audio{height:28px;width:180px}code{font-size:12px}
</style></head><body>
<h1>音檔比對報告</h1>
<div class="mut">產生時間 ${esc(rep.generatedAt)}<br>遊戲規格：<code>${esc(rep.specDir)}</code>${rep.commonDir ? `<br>公版基準：<code>${esc(rep.commonDir)}</code>` : ""}<br>遊戲：<code>${esc(rep.gameRoot)}</code></div>
${rep.commonSets.map((set) => {
  if (set.skipped) return `<h2>${esc(set.title)}</h2><p class="mut">遊戲沒有 ${esc(set.bundle)} 資源，未檢查。</p>`;
  const rs = rep.results.filter((r) => r.group === set.id);
  return `<h2>${esc(set.title)}（${rs.length}）</h2>${set.note ? `<div class="mut">${esc(set.note)}</div>` : ""}<div class="chips">${chipsOf(rep.groupSummary[set.id] || {})}</div>${table(rs)}`;
}).join("")}
<h2>遊戲音效（${gameRows.length}）</h2><div class="chips">${chipsOf(rep.groupSummary.game)}</div>${table(gameRows)}
<h2>遊戲有、規格沒有（${rep.extras.length}）</h2>
<div class="wrap"><table><thead><tr><th>名稱</th><th>bundle</th><th>長度(s)</th><th>試聽</th></tr></thead><tbody>
${rep.extras.map((e) => `<tr><td>${esc(e.name)}</td><td>${esc(e.bundle)}</td><td class="num">${e.duration ?? ""}</td><td>${e.url ? `<audio controls preload="none" src="${esc(e.url)}"></audio>` : ""}</td></tr>`).join("\n")}
</tbody></table></div>
<p class="mut">門檻：相似度 ≥ ${rep.thresholds.matchScore} 為相符、&lt; ${rep.thresholds.mismatchScore} 為不符；長度差 ≤ ${rep.thresholds.durationSec}s；音量差 ≤ ${rep.thresholds.levelDb} dB。</p>
</body></html>`;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
