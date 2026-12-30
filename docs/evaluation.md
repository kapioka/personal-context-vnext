# テスト・評価・既知の限界

## 再現手順

Node.js/npmと固定されたlockfileで再現し、架空fixtureと空D1を利用する。 `npm test`、`npm run check:ui`、構成生成後のdry-run、独立ローカルD1のmigrationと復旧を行う。各テストのコマンド・環境・commit・日時・結果・未実行を公開版の記録として残す。テスト数や成功率をこの文書だけで保証しない。

| 分野 | 合格条件 |
| --- | --- |
| Capture | Event+Knowledge原子保存、source/status、同一ID重複、矛盾と明示訂正、拒否 |
| Recall | 既知質問/無関連質問/不足資料、語彙差、候補の適合、正しいunknown |
| 時間指定 | valid時点/known時点、版、曖昧な時点・矛盾・範囲外の拒否 |
| 関係探索 | 明示ID、relation_type、根拠/sensitivity、1/2 hop、訂正波及、上限 |
| Duplicate review | 意味が同じ候補と別条件の似た候補を区別。自動統合なし |
| Daily review | 正確なsnapshot、最大件数、重複receipt、空日、失敗時停止 |
| Owner review | 現版・権限・本人証拠、競合と却下、UIで理由と選択 |
| Rediscovery policy | 閉鎖・拒否・既出・未知履歴・権限不足は提案しない。shadow |
| Access/MCP | 未認証拒否、異なるaudience、役割とtool広告、64KiB、誤形式 |
| Cost/cron | free limitエラー、read-only、全後続書込み停止、cron独立性 |
| Backup | schema、整合、hash、版・relation、隔離復元、元DB不変 |
| UI | スマホ/PC、操作・グラフ・一覧、本人の入口、エラー・横溢れ |
| 公開 | 独立cloneで再ビルド、個人データなし、匿名拒否、Pages等は別承認 |

比較実験では基準版・同一入力・ラベル・除外条件を先に定め、precision/recall/無関係の誤想起・不明の扱い・版/時点の正しさ・トークンとrows_read/writesを記録する。英語ベンチマークと日本語メモの検索、実運用の意思決定精度は別物。総合順位や他システムの性能優劣をこの実装だけから主張しない。

## 現時点で保証しないこと

- 上流の最新技術（語彙想起、時点、関係、投影レビュー、重複候補等）のコードを引き継ぐが、独立公開版での構成・試験・本番実測は別の承認・結果が必要。
- すべての言い換え・関係・過去情報を網羅するわけではない。有界検索であり、full semantic/vector検索や他システムの完全な再実装ではない。
- 別AI事業者のOAuth/MCP/予約実行の対応可否は変わり得る。各hostで検証する。
- Rediscovery政策関数はshadowのみ。一般の外部実行・自動通知・本番確定書込みが動くという保証はない。
- 稼働healthやreceiptは意味判断の正しさを保証しない。本人への承認や検証が必要な箇所が残る。
- 独立公開版の契約/クラウド利用量/本番ベンチマークは個別環境固有であり、未測定を成功として表示しない。
