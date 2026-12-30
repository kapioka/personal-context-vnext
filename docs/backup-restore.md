# バックアップと復旧

D1のデータは本人の記憶・根拠・判断履歴です。公開GitHubに置くのはschemaと復旧手順のみ。実バックアップは自分が管理する暗号化された非公開保管場所へ保存します。ローカルPCの故障とアカウント喪失を別の事象として想定します。

## 保存

1. 対象DB・環境を確認する。ローカルからの取得では本番と同じと考えない。
2. schema version、リリースID、取得時刻、backup format、テーブル数と件数、整合性結果、ファイルhashをmanifestとして保存。個人情報を含むmanifestも非公開。
3. D1の公式バックアップ方法でSQLをexport。プロジェクトの `tools/resilience/export_backup.mjs` は対象と方式を確認して使用。ローカルは `npm run backup:local`。リモートは `node tools/resilience/export_backup.mjs --mode remote --database YOUR_NEW_D1_NAME --config wrangler.production.local.jsonc` と明示する。
4. 保存先を暗号化、鍵は別の安全な保管先。復号鍵・認証トークンをバックアップと同じ公開場所に置かない。
5. 読み取り後のhash一致を確認し、保持期間と定期試験を決める。バックアップの存在だけで復元可能と判断しない。
6. Cloudflare Time Travel等の利用可否・保持期間は自分の契約で公式資料を確認する。単一事業者だけに依存しない。

## 復元

サービスへ上書きする前に、新規の隔離DBまたはローカルの架空試験で復旧手順を理解します。実データを使う場合も隔離・本人専用。cron/外部AIの書き込みは停止。元DBは変更・削除しません。

- backup hash、schema version、暗号鍵を確認。
- 隔離先だけにimport。SQLite integrity、必要な表、行数、索引、schema、Eventの根拠・Knowledgeの版・Relationの対応を検証。
- `tools/resilience/local_restore_probe.mjs`、`integrity_snapshot.mjs`、`compare_integrity_snapshots.mjs` を架空fixture/隔離DBで使う。ローカル復元試験は `npm run check:resilience`。
- 本人認証の再設定、分離MCP/Muse、GitHubの許可範囲、Worker version/readiness、匿名拒否、費用を再確認。認証情報はバックアップで配布しない。
- 復旧が合格してから本人が切替を明示判断する。元DBの削除は別途扱う。

公式：[D1 バックアップ・復旧](https://developers.cloudflare.com/d1/)。実契約で利用できる機能と手順は変更され得るため、最新資料で確認してください。
