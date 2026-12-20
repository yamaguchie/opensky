# Opensky Local HTTP API & MCP Server (Fork)

このフォークは、`saadkamal/opensky` に **Orca / Antigravity / Codex 連携用のローカル HTTP API とゼロ依存 MCP サーバー** を追加したものです。

## 追加された機能

1. **ローカル HTTP API (`app/local-api.js`)**
   - `127.0.0.1:47890` のみで待ち受け（環境変数 `OPENSKY_API_PORT` で変更可、`OPENSKY_API_DISABLED=1` で無効化）
   - 初回起動時に 32 バイトのランダムトークンを生成し、`<userData>/api-token` に保存（`/health` 以外の全エンドポイントで `Authorization: Bearer <token>` 必須）
   - エンドポイント：
     - `GET /health`：死活確認（認証不要）
     - `GET /status`：実行状態・プロバイダ・モデル・一時停止状態・直近結果
     - `POST /run`：`{ instruction, wait?, timeoutMs?, targetApp?, autoMode?, autoApprove?, suppressBarFocusGuard? }`
       - コマンドバーを触らず内部の `run(instruction)` を直接呼び出し、`apiRunActive` 中は `bar.isFocused()` による誤停止（`Paused. You took over.`）を抑制
       - `autoMode`（デフォルト `true`）：アプリ起動直後などの一時的なウィンドウ遷移（`The target changed`）で自動リトライ・続行
       - `autoApprove`（デフォルト `false`）：ユーザーが明示許可した操作のみ確認ダイアログをスキップ
       - `targetApp`：実行前に対象 Windows アプリを自動検出して前面化
     - `POST /focus`：`{ app }`（起動中ウィンドウ → 標準アプリ → スタートメニュー `.lnk` の順で安全に起動・前面化。`cmd` / `powershell` 等は拒否）
     - `POST /resume`：直前の一時停止リクエストを再開（`Carry on` 相当）
     - `POST /stop`：実行中セッションを即時停止
     - `GET /screenshot`：プライマリ画面の PNG スクリーンショット（`?format=base64` 対応）

2. **ゼロ依存 MCP サーバー (`mcp/opensky-mcp.mjs`)**
   - 追加パッケージ不要の Node.js ESM スクリプト（stdio JSON-RPC 2.0）
   - 公開ツール：`opensky_status` / `opensky_run` / `opensky_focus` / `opensky_resume` / `opensky_stop` / `opensky_screenshot`

3. **クロス PC インストール＆登録ヘルパー**
   - `scripts/install-mcp.ps1`（Windows）：既存の MCP 設定を残したまま `~/.gemini/config/mcp_config.json` に `opensky` を安全に登録
   - `scripts/install-mcp.sh`（macOS / Linux）：同上
   - `.github/workflows/build-fork.yml`：GitHub Actions でインストーラーをビルド・配布

---

## 別の PC でインストール＆実行する方法

### 方法 A：ソースから起動（最速・全 OS 共通）

前提：Node.js 22.13+（推奨 24）、Git

```bash
git clone https://github.com/yamaguchie/opensky.git
cd opensky
npm ci
npm start
```

初回起動時に Gemini API キーなどの設定を済ませてください（既存 Opensky の `%APPDATA%\opensky\preferences.json` はそのまま引き継がれます）。

続いて MCP サーバーを登録します：

**Windows (PowerShell):**
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-mcp.ps1
```

**macOS / Linux:**
```bash
bash ./scripts/install-mcp.sh
```

> Codex を使う場合は、上記スクリプトが出力する `[mcp_servers.opensky]` のスニペットを `~/.codex/config.toml` に追記してください。

### 方法 B：GitHub Actions でインストーラーを作る

1. GitHub リポジトリの **Actions → Build Fork → Run workflow** を実行（または `v0.9.6-fork.1` のようなタグを push）。
2. ビルド完了後、Artifacts（タグ push 時は Releases）から Windows `.exe` / macOS `.dmg` / Linux `.AppImage` をダウンロードしてインストール。
3. 同様に `scripts/install-mcp.ps1`（または `.sh`）で MCP サーバーを登録すれば完了です。

---

## セキュリティ設計

- API サーバーは **`127.0.0.1`（ローカルループバック）限定** でバインドされます。
- `<userData>/api-token`（`0o600`）は絶対に Git にコミットしたり外部共有したりしないでください。
- 物理マウスの移動や `Esc` / `opensky_stop` による緊急停止は引き続き有効です。

## テスト

```bash
node --test test/local-api.test.js test/opensky-mcp.test.js
```
