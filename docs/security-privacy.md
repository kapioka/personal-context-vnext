# 安全性・プライバシー・費用

## 守るもの

Knowledge/Eventの内容・出典・版、本人の意思、認証情報、DBの完全性、拒否/終了の判断、費用上限、外部サービスの秘密です。本人のデータと開発データを区別します。Accessの公開ポリシーとWorkerの検証の両方が正しくなければなりません。

| 脅威 | 対策と残る注意 |
| --- | --- |
| 匿名アクセス・偽token | Access JWT署名・issuer・audience、経路制限、本人限定Accessポリシー。プレビュー/静的アセットも実測 |
| 委任AIの越権 | 専用audience、profile、schema、owner操作を委任から非公開。サービスtokenは機械資格扱い |
| 悪意ある外部資料 | 命令ではなくデータ扱い。出典と権限を外部内容から変更しない |
| 機密の過剰取得 | sensitivity、短い検索、取得上限・候補のみ。保存先・外部通知の公開範囲を確認 |
| 古い判断・二重実行 | 版、ID、receipt、原子的commit。競合時停止して現版・保存結果を取得 |
| 訂正の連鎖・誤リンク | 明示的根拠、候補、関係タイプ、限定探索。既存意味を自動確定しない |
| 依存パッケージ/更新攻撃 | lockfile、差分監査、最小権限、テストとreleaseの照合。依存関係のライセンス・脆弱性を確認 |
| DB枯渇・再試行嵐 | 下記の停止境界、固定バッチ・読取上限、定期ジョブの隔離。無料枠保証ではない |
| ログと誤共有 | 短い運用情報だけ。Request ID・エラーコードを用い、資格や本文を出さない。ログ閲覧範囲・保持を設定 |
| アカウント喪失 | 暗号化backup、別の復旧手段、本人限定ポリシー、資格の取り消し、復旧試験 |

匿名拒否が確認できなければデプロイを公開しない。候補版の公開前スキャンは、設定・schema・fixture・asset・文書・Git履歴を含める。認証を削った「試しやすいデモ」は作らない。

## コストガード

現在のソースは `EMERGENCY_READ_ONLY=true` で書き込みを止め、cronも停止します。 `CRON_DISABLED=true` ならcronを停止。D1 Free limitエラーを検出した invocation は停止ラッチを立て、同じinvocationの後続DB操作（telemetryを含む）を阻止します。limit到達時は直ちに自動再試行せず、サービスのリセット条件と実際の使用量を確認する。guardが全リクエスト横断の恒久的な課金上限を保証するわけではありません。

有界検索、取得件数、専用バッチ、空作業回避は利用量抑制のための設計です。D1のrow reads/writes、Workersのrequest/CPU、Access、外部AI、GitHubなどをそれぞれ自分のプランで確認します。料金変更・機能拡大・自動予約の追加は本人確認を経て行う。新しい高額サービスの契約を前提にしません。

公式：[Workers料金](https://developers.cloudflare.com/workers/platform/pricing/)、[D1料金](https://developers.cloudflare.com/d1/platform/pricing/)。
