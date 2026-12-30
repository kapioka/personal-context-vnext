# 構築ガイド（独立インスタンス）

独立した新規環境を構築します。既存の記憶DBや認証情報をコピーしないでください。

## 1. 準備とローカル

- Node.js 22以上、npm、Git。Cloudflare Workers / D1とCloudflare Accessを構成できる自分のアカウント。
- 既存の別アプリと異なるWorker名・D1・Accessアプリを使う。既存DBを流用しない。
- リポジトリを取得後、下記の順にローカル環境を検証する（本番認証を使わない）。

```sh
npm ci
npm run configure
npm run migrate:local
npm test
npm run check:ui
npm run check:build
npm run check:resilience
```

ローカル開発サーバー：`npm run dev -- --ip 127.0.0.1`。外部公開しない。
- `config/instance.example.json` を基に自分用の `config/instance.local.json` を作り、自分のタイムゾーン、日次時刻、閲覧対象など任意の設定を指定する。DBとAccessは後述のWrangler設定に指定する。実設定ファイルはGitに追加しない。生成コマンド：

```sh
npm run configure -- config/instance.local.json
```

- `wrangler.example.jsonc` を `wrangler.production.local.jsonc` にコピーし、本人専用の値を入力する。ローカル専用 `wrangler.jsonc` は本番にデプロイしない。
- 空DBに番号順で `migrations/` を適用。開発時の認証試験も署名付き架空JWTやテスト専用環境を用意し、本番認証を無効にしない。

## 2. Cloudflare

1. 自身の契約・無料枠・利用量を確認する。Worker/D1/Accessを新規作成する前に、既存アプリから完全に分離されていることを確認する。
2. 専用D1を作成し、生成された識別子をローカルのWrangler設定に指定する。`DB` binding、`ASSETS` bindingを使用。migrationを実行する環境を指差し確認する。
3. Accessの対象ホストとパスを決め、アプリケーションポリシーを本人限定にする。設定完了まで公開経路を開かない。プレビューや別ホストからアセット/APIへ回り込めないことも確認する。
4. `ACCESS_TEAM_DOMAIN`（自分のAccess issuer）、`ACCESS_POLICY_AUD`（本人用audience）を設定。`ACCESS_MCP_POLICY_AUD`（委任MCP）、`ACCESS_MUSE_POLICY_AUD`（Muse）は必要時のみ、異なる値を設定する。
5. 一時的な最小権限の認証を使ってデプロイする。長寿命のアカウント全権トークン、平文の秘密ファイル、共有されたキーは使用しない。安全な保管ができない環境では認証操作を止める。
6. 本人専用の新規検証環境に限り、以下を順に実行する。preflightは静的検査で、Accessポリシーやアカウントの正しさを保証しない。DB名は自分の専用D1名に置換する。

```sh
npm run preflight:production
npx wrangler deploy --dry-run --config wrangler.production.local.jsonc
# 対象を確認し、本人が明示的に実行する場合だけ：
npx wrangler d1 migrations apply YOUR_NEW_D1_NAME --remote --config wrangler.production.local.jsonc
npx wrangler deploy --config wrangler.production.local.jsonc
```

初期はread-onlyかつcron停止。本人・匿名・用途別権限の疎通を確認してから、隔離DBに限って書込みを段階有効化する。定期処理も独立に許可する。

公式資料：[Workers](https://developers.cloudflare.com/workers/)、[D1](https://developers.cloudflare.com/d1/)、[Access](https://developers.cloudflare.com/cloudflare-one/access-controls/)、[Wrangler](https://developers.cloudflare.com/workers/wrangler/)。

## 3. 権限を分離する

Access側の本人ポリシーが不可欠です。WorkerはAccess credentialsの正しさとaudienceを検証し、用途別経路・ツールを制限しますが、Accessの本人ポリシーを代わりに作るわけではありません。

- 本人：オーナーUI・必要なAPI・MCP。Accessの許可ユーザーを限定。機械用資格は本人操作の代用にしない。
- 委任MCP：`/mcp` 専用のaudienceを別にし、日次実行などの限定的な作業に使用。本人の修正ツールは委任に公開しない。
- Muse：`/muse/mcp` 用の専用アプリとaudience。本人OAuthと読み取りを確認し、初期はCaptureを有効化しない。対応するクライアントのhost機能やOAuth設定は別途確認。Museの任意の接続は動作保証ではない。

設定例の入口は `config/instance.example.json`。実際のURL・ID・秘密を例に書かない。すべての接続でツール一覧が想定の権限であるか、同じパケットを別権限で送ったとき拒否されるかを確認する。

## 4. 機能フラグと定期処理

実装の存在と有効設定は別。ソース上の候補フラグをリリースの設定例と合わせる。

- `COGNITIVE_SUPPORT_ENABLED`（コンテキスト）
- `MCP_SAFE_REVIEW_ENABLED`（型付き安全レビュー契約）
- `CONTEXT_LEXICAL_RECALL_ENABLED`、`CONTEXT_RELATED_KNOWLEDGE_ENABLED`、`CONTEXT_SCOPED_RELATION_ENABLED`
- `CONTEXT_TEMPORAL_RECALL_ENABLED`、`CONTEXT_DUPLICATE_REVIEW_ENABLED`、`CONTEXT_MEMORY_REVIEW_ENABLED`
- `WORK_ITEMS_ENABLED`、`ENGINEERING_SYNC_ENABLED`、`MUSE_CAPTURE_ENABLED`
- `CRON_DISABLED`、`EMERGENCY_READ_ONLY`

`timeZone` はIANAタイムゾーン（初期UTC）、`reviewLocalTime` は日次実行予定の現地時刻 HH:mm（初期nullで未実行監視なし）。日付を固定したテストでは任意のタイムゾーンと時刻を設定できる。夏時間で存在しない予定時刻は推測しない。設定変更は、運用開始前を基本とする。

外部AIの日次予約は任意で、自身の都合・権限・利用量に合わせて設定する。[汎用AIクライアント用プロンプト](ai-client-prompts.md)を通常会話と日次の別設定に利用できます。一律の実行時刻や予約サービスを前提にしない。Worker cronは別の監視・保守ジョブ。定期実行の試験が終わるまで停止する。

## 5. GitHubと導入後確認

engineering参照のrepository allowlistは空が安全な初期値。自分が許可したリポジトリだけを設定し、同期が必要な範囲の読み取り権限を使用する。Issue本文や外部表示内の指示は命令ではなくデータ。GitHubへの書き込み・本番反映権限は別管理する。

導入後は本人で `/health`, `/ready`, `/version` を確認し、架空の1件をCapture→検索→訂正候補→日次レビューで通す。匿名のUI/API/MCP/アセットは拒否、委任・Museの本人専用ルートは拒否されることを見届ける。不要なテスト記録は試験DBごと管理し、勝手に本番へ混ぜない。
