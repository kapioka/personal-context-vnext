# Rediscoveryの独立試験

通常のWorkerは日次・本人判断・検索の本体です。別途、発見候補の判断、送達確認および提案台帳を検証するためのモジュールが `tools/discovery/` にあります。

- `rediscovery-shadow.mjs`：読み取り限定の政策評価。
- `ledger/schema.sql` および `ledger/service.mjs`：提案台帳。記憶DBへの自動統合は行わない。
- `ledger/pilot-gateway.mjs` と `ledger/pilot-mcp.mjs`：本人による範囲承認、Workの正確な成功receipt、別権限のobserverによる検証。
- `ledger/work-report-verifier.mjs`：指定した予約の実行結果と実際に取得したメッセージを照合。出典・時刻・内容が不明なら承認としない。
- `ledger/live-test-worker.mjs`：架空データだけを使う独立試験用のWorker。通常の本番Workerにimportしない。専用の別D1、marker、別認証、本人・Work・observerの境界、検証用鍵が必須。初期は停止し、実データには使わない。

ローカルで検証する：

```sh
node scripts/test.mjs test/rediscovery-policy.test.js test/rediscovery-ledger.test.js test/rediscovery-pilot-gateway.test.js test/rediscovery-receipt-verifier.test.js test/rediscovery-work-report.test.js
```

実行結果を外部へ自動送信するサービスではありません。別のAIや予約への接続は利用者が設定し、本番で使用する場合は実際の認証・送達・停止条件の検証と別承認が必要です。
