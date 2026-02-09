# Codex コードレビューログ

このドキュメントは、設計書 (`agentcore-chrome-extension.md`) に対して OpenAI Codex にコードレビューを依頼し、
指摘された問題点をどのように修正したかを記録したものです。

レビューは全4ラウンド実施し、**計15件 → 11件 → 8件 → 9件**と推移しました。
各ラウンドで前回の指摘を修正した上で再レビューを行い、新規指摘が出なくなるまで反復しています。
最終ラウンド (Round 4) の残り6件はMVP段階では不要と判断しスキップしました。

---

## レビューの仕組み

1. Codex CLI (`codex exec`) にレビュースキーマ (JSON Schema) を渡して構造化レビューを依頼
2. 各指摘には **priority** (0=critical ~ 3=low)、**category** (correctness/security/performance/best-practice/style)、**confidence_score** (0.0~1.0) が付く
3. Claude が各指摘の妥当性を判断し、対応する/しないを決定
4. 修正後に再レビュー → 指摘0件 or MVP不要な指摘のみ残るまで繰り返す

---

## Round 1（初回レビュー）: 15件

### 🔴 P0 (Critical) — 3件

#### 1. Pythonコード例に構文エラーがあり実行不能
- **カテゴリ**: correctness
- **信頼度**: 0.99
- **問題**: `response = {{"response": str(result)}}` — 二重中括弧 `{{}}` は Python では `set` の中に `dict` を入れようとする構文になり、`TypeError: unhashable type: 'dict'` で落ちる
- **修正内容**: `response = {"response": str(result)}` に修正（中括弧を1つに）
- **何が起きていたか**: f-string の中で `{` を表示するために `{{` と書く記法が、f-string でない箇所にも残っていた

#### 2. `contentEditable` への `innerHTML` 代入でXSSを誘発可能
- **カテゴリ**: security
- **信頼度**: 0.98
- **問題**: `fillForm` コマンドで `el.innerHTML = value` としていた。LLM（AI）が生成した `value` にHTMLタグが含まれていると、ページにスクリプトを注入できてしまう（XSS: クロスサイトスクリプティング）
- **修正内容**: `el.textContent = value` に変更。`textContent` はHTMLを解釈せずプレーンテキストとして挿入するため安全
- **XSSとは**: 悪意のあるスクリプトをWebページに埋め込む攻撃。`innerHTML` はHTMLとして解釈するため `<script>alert('hacked')</script>` のようなコードが実行されうる

#### 3. LLM生成コマンドを無確認で実行しておりプロンプトインジェクション耐性が不足
- **カテゴリ**: security
- **信頼度**: 0.95
- **問題**: エージェントが返す `commands` を即座に全て実行していた。ページ内のテキストにAIを誘導する文言があると、意図しないクリックや入力が実行されうる
- **修正内容**: コマンドを2種類に分類する仕組みを追加:
  - `AUTO_EXECUTE`（自動実行OK）: `getText`, `scroll`, `copy` など読み取り系
  - `REQUIRES_APPROVAL`（承認必須）: `click`, `fillForm`, `navigate` など変更系
  - 承認必須コマンドが含まれる場合、サイドパネルにプレビューを表示し、ユーザーが「実行」を押すまで待機する仕組み
- **なぜ重要か**: AIは「このボタンを押してください」というページ内テキストに従ってしまう可能性があり、ユーザーの意図しない操作（購入、削除等）が勝手に行われるリスクがある

### 🟠 P1 (High) — 6件

#### 4. SSE設計がHTTP API前提になっておりAPI Gateway仕様と不整合
- **カテゴリ**: correctness
- **信頼度**: 0.92
- **問題**: 設計では `HttpApi`（HTTP API）を使っていたが、API Gateway の HTTP API はレスポンスストリーミングに対応していない。SSE（Server-Sent Events）を使うには REST API が必要
- **修正内容**: Phase2 のストリーミング部分を REST API (`RestApi`) に変更。アーキテクチャ図、CDKコード、制約事項セクションすべてを更新
- **SSEとは**: サーバーからクライアントに一方向でデータを送り続ける仕組み。ChatGPTのように文字がポロポロ出てくるあの動きを実現する技術
- **HTTP API vs REST API**: AWS API Gateway には2種類あり、REST API の方が古いが機能が豊富。ストリーミングは REST API でのみ対応

#### 5. Manifest V3に `identity` 権限がなく `launchWebAuthFlow` が使えない
- **カテゴリ**: correctness
- **信頼度**: 0.99
- **問題**: Chrome拡張の認証で `chrome.identity.launchWebAuthFlow` を使っているのに、`manifest.json` の `permissions` に `identity` が書かれていなかった
- **修正内容**: `manifest.json` の `permissions` 配列に `"identity"` を追加
- **manifestとは**: Chrome拡張の設定ファイル。使いたいAPI（権限）をここに宣言しないと使えない

#### 6. Cognitoトークン交換先のhost権限不足
- **カテゴリ**: correctness
- **信頼度**: 0.93
- **問題**: 拡張機能からCognitoの `oauth2/token` エンドポイントにfetchするのに、`host_permissions` にCognitoのドメインが含まれていなかった
- **修正内容**: `host_permissions` に `"https://*.amazoncognito.com/*"` を追加
- **host_permissionsとは**: Chrome拡張が外部サーバーにHTTPリクエストを送るための許可リスト。ここにないドメインへのリクエストはブラウザにブロックされる

#### 7. `AGENT_RUNTIME_ARN` の受け渡し設計が矛盾
- **カテゴリ**: correctness
- **信頼度**: 0.96
- **問題**: CDKコードでは `Fn.importValue("AgentRuntimeArn")` を使おうとしていた一方、手順では `cdk.json` や環境変数で設定すると記載。CloudFormation の Export が作成されていないのでデプロイ失敗する
- **修正内容**: `this.node.tryGetContext("agentRuntimeArn")` に統一。`cdk.json` の `context` に書く方式に一本化
- **CDK contextとは**: CDKデプロイ時に渡せる設定値。`cdk.json` に書くか、`--context key=value` でコマンドラインから渡す

#### 8. `commands_queue` がグローバル共有でリクエスト間リークの危険
- **カテゴリ**: security
- **信頼度**: 0.94
- **問題**: Python のモジュールレベルに `commands_queue = []` を置いて全リクエストで共有していた。AgentCore Runtime がコンテナを再利用すると、前のリクエストのコマンドが次のリクエストに混入する
- **修正内容**: Python の `contextvars.ContextVar` を使ってリクエストごとに独立したキューを持つように変更
  - `reset_commands_queue()`: リクエスト開始時にキューを初期化
  - `get_commands_queue()`: 現在のリクエストのキューを取得
- **contextVarsとは**: Python の標準ライブラリ。スレッドや非同期タスクごとに独立した変数を持てる仕組み。Web フレームワークでリクエストごとのデータを管理するのに使う

#### 9. `navigate` / `openNewTab` のURL検証がなく危険スキームを許容
- **カテゴリ**: security
- **信頼度**: 0.97
- **問題**: AIが `javascript:alert(1)` や `data:text/html,...` のようなURLをnavigateに指定すると、スクリプト実行やフィッシングページ表示ができてしまう
- **修正内容**: `isValidUrl()` 関数を追加し、`http:` / `https:` プロトコルのみ許可。それ以外は拒否してエラーメッセージを返す

### 🟡 P2 (Medium) — 5件

#### 10. `waitFor` で `sendResponse` が二重送信され得る
- **カテゴリ**: correctness
- **信頼度**: 0.95
- **問題**: MutationObserver（DOMの変化を監視する仕組み）が要素を見つけた時と、setTimeout（タイムアウト）が同時に発火すると、同じメッセージに2回レスポンスを返そうとしてエラーになる
- **修正内容**: `resolved` フラグを追加し、最初のレスポンス送信後は他方をスキップ。さらにObserver検出時に `clearTimeout(timer)` でタイマーを解除

#### 11. SSEパーサが脆く、実運用で取りこぼし/例外化しやすい
- **カテゴリ**: best-practice
- **信頼度**: 0.93
- **問題**: SSEのパース処理が `\n\n` 分割だけで、`\r\n`（Windows改行）やJSON不完全到着に対応していなかった
- **修正内容**: `\r\n` と `\r` にも対応するよう分割処理を修正。JSON.parse を try-catch で囲み、不完全JSONはスキップ

#### 12. ストリームイベントにタブ/セッション相関IDがなく並行チャットで混線
- **カテゴリ**: best-practice
- **信頼度**: 0.94
- **問題**: `STREAM_EVENT` をグローバルに送信していたため、複数タブでチャットすると別のタブの応答が表示される
- **修正内容**: `chrome.runtime.sendMessage` に `tabId` フィールドを追加

#### 13. `outerHTML` 全送信はトークン/機密情報漏えいリスクが高い
- **カテゴリ**: performance
- **信頼度**: 0.92
- **問題**: ページの `outerHTML` をそのまま送ると、`<script>` タグ、CSS、SVG、パスワード入力の値など不要で危険な情報も含まれる
- **修正内容**: `getHTML` ハンドラで以下の処理を追加:
  - `script`, `style`, `svg`, `noscript`, `link[rel=stylesheet]` を除去
  - `input[type="password"]` の value を `***` にマスク
  - `input[type="hidden"]` の value を `[hidden]` にマスク

#### 14. Cognito callback/logout URL がプレースホルダ固定でデプロイ不能
- **カテゴリ**: correctness
- **信頼度**: 0.98
- **問題**: `https://EXTENSION_ID.chromiumapp.org/` のままでは認証フローが動かない
- **対応**: スキップ（コメントで手動置換する手順を明記済み。CDK SSM注入はMVP後に対応）

### 🟡 P2 追加 — トークン交換の失敗判定

#### 15. トークン交換の失敗判定がなく不正レスポンスを保存する
- **カテゴリ**: best-practice
- **信頼度**: 0.96
- **問題**: `tokenResponse.ok` を確認せず `json()` を保存していた
- **修正内容**: `if (!tokenResponse.ok)` でHTTPステータスチェック、`if (!tokens.id_token)` で必須フィールドチェックを追加

---

## Round 2（再レビュー）: 11件

Round 1 の修正が正しく反映されていることを確認。新たに11件の指摘が出た。

### 🔴 P0 — 1件

#### 16. DOM要約で機密情報（パスワード/hidden値）を外部送信し得る
- **カテゴリ**: security
- **信頼度**: 0.98
- **問題**: `extractPageSummary` が `input` の `value` をそのまま収集しており、パスワードやCSRFトークンがAIサーバーに送信される
- **修正内容**:
  - `password` / `hidden` タイプの input を完全にスキップ (`continue`)
  - テキスト取得から `el.value` を除外し、`el.textContent || el.placeholder || el.ariaLabel` のみ使用

### 🟠 P1 — 5件

#### 17. `getSelector` の `:nth-child` 計算が誤り
- **カテゴリ**: correctness
- **信頼度**: 0.97
- **問題**: 同一タグの兄弟だけでインデックスを計算して `:nth-child()` に使っていたが、`:nth-child` は全兄弟（タグ問わず）でカウントするため、セレクタが間違った要素を指す
- **修正内容**: `:nth-of-type()` に変更。`:nth-of-type` は同一タグの兄弟のみでカウントするため、計算ロジックと整合する
- **CSSセレクタの違い**: `div:nth-child(2)` = 「2番目の子要素がdivなら選択」。`div:nth-of-type(2)` = 「div の中で2番目のものを選択」

#### 18. `fillForm` でチェックボックス分岐が到達不能
- **カテゴリ**: correctness
- **信頼度**: 0.99
- **問題**: `el.tagName === "INPUT"` の判定が先に成立するため、`el.type === "checkbox"` の分岐に入れない。チェックボックスに `value` が代入され、チェック状態が変わらない
- **修正内容**: `checkbox` / `radio` の分岐を INPUT 判定の前に移動。`el.checked = !el.checked` でトグル

#### 19. Phase3 `getHTML` が無加工 `outerHTML` を返す
- **カテゴリ**: security
- **信頼度**: 0.95
- **問題**: Phase3 のコマンド実行セクションに重複した `getHTML` ハンドラがあり、セクション7のフィルタリングが適用されていなかった
- **修正内容**: Phase3 セクションの重複 `getHTML` ハンドラを削除し、セクション7で定義済みであることをコメントで明記

#### 20. OAuth PKCE で `state` 検証が欠落
- **カテゴリ**: security
- **信頼度**: 0.94
- **問題**: CSRF（クロスサイトリクエストフォージェリ）対策の `state` パラメータがなかった。攻撃者が認可コードをすり替える余地がある
- **修正内容**: `crypto.randomUUID()` で `state` を生成し、認可URLに付与。コールバック時に `state` 値が一致するか検証
- **CSRFとは**: 別サイトからユーザーの意図しないリクエストを送信させる攻撃。`state` パラメータで「このリクエストは自分が始めたもの」と証明する

#### 21. 権限・CORSが過剰
- **カテゴリ**: security
- **信頼度**: 0.90
- **問題**: `content_scripts` の `<all_urls>` と CORS の `allowOrigins: "*"` が、設計の「拡張ID限定」方針と矛盾
- **修正内容**:
  - `content_scripts.matches` を `["http://*/*", "https://*/*"]` に変更（`file://` 等を除外）
  - CDK の `allowOrigins` を `["chrome-extension://YOUR_EXTENSION_ID"]` に変更
  - Lambda のレスポンスヘッダも同様に拡張ID限定に変更
  - CORS チェックリストを「Phase1/2共通で拡張ID限定」に統一

### 🟡 P2 — 4件

#### 22. `runtimeSessionId` の入力検証不足
- **カテゴリ**: correctness
- **信頼度**: 0.93
- **問題**: クライアント提供の `sessionId` をそのまま AgentCore に渡しており、短すぎる文字列や不正文字列で API が失敗する
- **修正内容**: 正規表現 `/^[a-zA-Z0-9_-]{33,256}$/` で検証し、不正な場合は `session-<UUID>` を再生成

#### 23. ストリーミングイベントの `tabId` を受信側で見ていない
- **カテゴリ**: correctness
- **信頼度**: 0.92
- **問題**: 送信側は `tabId` を付与していたが、sidepanel 側は無条件で描画していた
- **修正内容**: sidepanel でアクティブタブIDを取得し、`tabId` が一致するイベントのみ描画するように変更

#### 24. Invoke権限が `Resource: "*"`
- **カテゴリ**: best-practice
- **信頼度**: 0.96
- **問題**: Lambda の IAM ポリシーが全リソースに `InvokeAgentRuntime` を許可していた
- **修正内容**: CDK context から取得した `agentRuntimeArn` と `${agentRuntimeArn}/runtime-endpoint/*` に限定

#### 25. HTMLフォールバックにサイズ制御がない
- **カテゴリ**: performance
- **信頼度**: 0.90
- **問題**: `outerHTML` をそのまま返すとページサイズによっては数MBになる
- **修正内容**: `MAX_HTML_LENGTH = 200_000` (200KB) を超える場合は切り詰め + `<!-- truncated -->` コメントを追加

### 🟢 P3 — 1件

#### 26. 章番号と参照の不整合
- **カテゴリ**: style
- **信頼度**: 0.99
- **問題**: `## 8.` が重複しており、`後述 7.1` の参照も実際の章番号と不一致
- **修正内容**: 章番号を正しく振り直し（8→9→10→11→12）、クロスリファレンスを修正

---

## Round 3（3回目レビュー）: 8件

### 🟠 P1 — 3件

#### 27. Phase2 CORS が依然 `ALL_ORIGINS`
- **修正内容**: REST API の `allowOrigins` を `["chrome-extension://YOUR_EXTENSION_ID"]` に変更

#### 28. コマンド allowlist が未実装
- **問題**: `AUTO_EXECUTE` は定義されていたが、未知アクションを拒否するロジックがなかった
- **修正内容**: `ALLOWED_ACTIONS = new Set([...AUTO_EXECUTE, ...REQUIRES_APPROVAL])` を作成し、`processAgentResponse` 冒頭で allowlist チェックを追加。未知アクションはエラーメッセージを返して実行しない

#### 29. コマンド実行フックが chat ハンドラから呼ばれていない
- **問題**: `processAgentResponse` 関数は定義されていたが、`handleChat` / `handleChatStream` から呼ばれていなかった
- **修正内容**:
  - `handleChat` の return 前に `processAgentResponse(data, tabId)` 呼び出しを追加
  - `handleChatStream` の SSE パーサで `commands` イベントを検出して `processAgentResponse` を呼び出し

### 🟡 P2 — 3件

#### 30. Phase1 のキュー操作APIが後段と不一致
- **問題**: Phase1 の `app.py` では `commands_queue.clear()` を使っていたが、`browser_tools.py` では `reset_commands_queue()` / `get_commands_queue()` を提供していた
- **修正内容**: Phase1 の `app.py` も `reset_commands_queue()` / `get_commands_queue()` に統一

#### 31. OAuth リダイレクトURI の説明が不整合
- **修正内容**: コメントを `chrome.identity.launchWebAuthFlow は https://<id>.chromiumapp.org/ にリダイレクトする` に統一

#### 32. DOM要約の出力件数に上限がない
- **修正内容**: `MAX_INTERACTABLE = 200` を設定し、200件に達したら収集を打ち切り

### 🟢 P3 — 2件

#### 33-34. content_scripts 権限の説明追加 / ストリーミング Lambda の未使用 import
- **修正内容**: manifest の直前に Note を追加して理由を説明。ストリーミング Lambda は Round 4 で対応

---

## Round 4（4回目レビュー）: 9件

### MVP必須として対応した 3件

#### 35. `commands` が非ストリーミング経路で失われる
- **カテゴリ**: correctness / **優先度**: P1 / **信頼度**: 0.98
- **問題**: 非ストリーミング Lambda が AgentCore の JSON レスポンスをそのまま `response` フィールドに文字列として入れていた。拡張側は `data.commands` を期待しているが、`commands` は `responseText` の中に埋もれている
- **修正内容**: `responseText` を `JSON.parse` して `response` と `commands` を分離。`commands` がある場合はレスポンスJSONのトップレベルに含める

#### 36. `getSelector` で `CSS.escape` 未使用
- **カテゴリ**: correctness / **優先度**: P2 / **信頼度**: 0.96
- **問題**: `#${el.id}` を直接返しており、IDに `:` や空白が含まれるとセレクタが壊れる
- **修正内容**: `#${CSS.escape(el.id)}` に変更。`CSS.escape` は特殊文字をエスケープしてくれるブラウザ標準API

#### 37. 未使用 import (`pipeline`, `Readable`)
- **カテゴリ**: style / **優先度**: P3 / **信頼度**: 0.99
- **修正内容**: ストリーミング Lambda から不要な import を削除

### MVP後に対応予定としてスキップした 6件

| # | 指摘 | カテゴリ | 理由 |
|---|------|---------|------|
| 38 | REST API ストリーミングモード設定 | correctness | Phase2 実装時に対応。実際にデプロイして動作確認が必要 |
| 39 | getHTML のフォーム値全面除去 | security | password/hidden マスクで最低限は対応済み。強化はMVP後 |
| 40 | 承認メッセージに requestId がない | security | MVP では1タブ利用を前提。並行タブ対応はMVP後 |
| 41 | content_scripts の動的注入化 | best-practice | 全サイト対応が設計要件のため現状維持。審査対応時に検討 |
| 42 | OAuth error パラメータ処理 | correctness | エッジケース。MVP の動作に影響なし |
| 43 | download の revokeObjectURL | performance | メモリリークだが影響は軽微。MVP後に対応 |

---

## サマリー

| ラウンド | 指摘数 | 対応 | スキップ |
|---------|--------|------|---------|
| Round 1 | 15 | 14 | 1 |
| Round 2 | 11 | 11 | 0 |
| Round 3 | 8 | 8 | 0 |
| Round 4 | 9 | 3 | 6 (MVP後) |
| **合計** | **43** | **36** | **7** |

### 主な改善カテゴリ

- **Security (セキュリティ)**: innerHTML XSS防止、コマンド承認フロー、URL検証、CORS制限、state検証、機密情報除外、allowlist実装
- **Correctness (正確性)**: 構文エラー修正、API不整合修正、CSS セレクタ修正、チェックボックス分岐修正、章番号統一、コマンドフック接続
- **Performance (パフォーマンス)**: HTML サイズ制限、DOM 要約件数上限
- **Best-practice**: contextvars によるリクエスト分離、sessionId 検証、IAM 最小権限
