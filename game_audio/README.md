# game_audio — 遊戲音檔 vs 規格音檔比對

比對 H5 遊戲（Cocos Creator 3.x 打包）實際使用的音檔，和規格資料夾裡應該放的音檔是否一致。
只需要 Node.js，**不需要 Python、ffmpeg 或 Resource Saver**。

## 快速使用（手動測試）

1. 電腦需安裝 [Node.js LTS](https://nodejs.org/)。
2. 雙擊 **`音檔比對.bat`**（第一次會自動安裝套件）。
3. 貼上遊戲連結（整串含 `access_token` 也可以）→ Enter。
4. 把規格音檔資料夾拖進視窗 → Enter。
5. 跑完會自動用瀏覽器打開報告，報告存在 `reports/<遊戲編號>/<時間>/`。

也可以直接把規格資料夾拖到 `音檔比對.bat` 上，就只會問遊戲連結。

## 安裝（第一次）

```bash
cd game_audio
npm install
```

## 1. 抓遊戲音檔

直接貼遊戲連結即可（腳本會自動去掉 `?access_token=...` 等參數，只用遊戲根目錄）。

```bash
node fetch_game_audio.mjs "https://download-dev.jodolan.com/S5G-H5-99918/" downloaded/99918
```

- 讀取遊戲的 `settings.json` → 每個 bundle 的 `config.json` → 找出所有 `cc.AudioClip`，取得**原始檔名**後下載。
- 不需要實際玩到 free game / big win，所有打包進遊戲的音檔都會抓下來。
- 輸出：`downloaded/99918/<bundle>__<原始名稱>.mp3` 與 `manifest.json`。

## 2. 比對

```bash
node compare.mjs ../99918 downloaded/99918 reports
```

第一個參數是規格資料夾（會遞迴找 .mp3 / .wav），第二個是第 1 步的輸出。

| 狀態 | 意思 |
|---|---|
| 完全相同 IDENTICAL | 檔案 sha256 一樣 |
| 內容相符 MATCH | 檔案不同（例如重新轉檔），但聲音內容、長度、音量都在容許範圍 |
| 需確認 WARN | 聲音相近但相似度偏低、長度差、音量差、聲道數不同，或內容更像另一個檔 |
| 內容不符 MISMATCH | 同名但聲音內容不同 |
| 缺少 MISSING | 規格有，遊戲裡找不到同名音檔 |

另外會列出「遊戲有、規格沒有」的音檔（例如 `blitz` 音效）。

### 公版音效

每款遊戲都應該有的公版音效（`sfx_bet_click`、`sfx_btn_click`、`sfx_btn_cancel`、`sfx_turbo_click`、`sfx_buy_feature_click`、`sfx_buy_click`）會**自動一起檢查**，報告中獨立成「公版音效」一區。

- 清單：`common/common_sounds.json`（來源為 Test Plan「音效」分頁）。新增或移除公版音效時改這個檔。
- 基準檔：`common/audio/<名稱>.mp3`，目前取自 99918。拿到官方檔後直接替換同名檔案即可。
- 清單中有、但 `common/audio/` 沒有基準檔的項目，只會檢查遊戲裡有沒有這個音檔（狀態「僅確認存在」）。
- 遊戲規格資料夾若也放了同名檔案，以遊戲規格為準。
- 不想檢查公版：加 `--no-common`；用別的公版資料夾：`--common <資料夾>`。

#### 公版 Blitz

Blitz 的 10 個音效（`logo`、`button`、`window`、`BarIn`、`xtraBet`、`w1`～`w3`、`M1_v3`、`M2_v3`）也是公版，報告中獨立成「公版 Blitz」一區，不會再出現在「遊戲有、規格沒有」。

- 只在遊戲有 `blitz` 資源時檢查；遊戲沒有 Blitz 時報告會註明「未檢查」。
- 只和遊戲的 `blitz` bundle 比對（名稱如 `button`、`logo` 太通用，避免配到別的 bundle）。
- 基準檔：`common/audio/blitz/`，目前取自 99918。

`common_sounds.json` 的 `sets` 每一組是一區：`bundle` 為遊戲中的 bundle、`dir` 為基準檔資料夾、`optional: true` 表示遊戲有該 bundle 才檢查。之後要加別的公版組（例如 Jackpot）照這個格式加一組即可。

報告輸出在 `reports/<時間>/`：`report.html`（可直接在瀏覽器試聽）、`report.csv`、`report.json`。

門檻在 `compare.mjs` 開頭的 `TH` 調整。
