# MCPと運用契約

`/mcp` は本人/委任用、`/muse/mcp` は専用Muse用です。実際に接続して `tools/list` で提示されたJSON Schemaを確認してください。フラグやactorによって提示されるツールが異なります。以下はリリース候補ソースの名前です。

| ツール | 役割・制約 |
| --- | --- |
| get_context_packet | 読み取り。Knowledge ID/短い検索語、Task/Project再開。フラグ依存の関係・時点・記憶レビュー |
| save_resume_capsule | 短い再開情報を版付きで保存。Task完了や判断確定とは別 |
| capture_context_event | 根拠付き意味とEventを保存。Capture IDを再利用する場合は完全同一内容のみ |
| get_system_health | 稼働・readiness・構成要素状態。読み取り |
| get_inspection_status | 点検件数・警告・履歴。summary_onlyで軽量化 |
| get_daily_review_packet | 安全レビュー用の正確な処理範囲・版・ID |
| commit_daily_review | パケットを型付き追加とEvent結果に原子的保存 |
| get_daily_review_result | 保存結果・receiptを読んで不明なコミットを照合 |
| get_knowledge_connection_review | 独立した関係点検の対象 |
| commit_knowledge_connection_review | 関係の証拠と候補を保存。共有の日次上限とtransaction上限に従う |
| record_inspection_event | 開始・報告失敗等の点検telemetry。意味の成功を捏造しない |
| record_inspection_action | 本人用の点検操作を記録 |
| get_knowledge_connection_maintenance_context | 本人限定の保守文脈・review token |
| preview_knowledge_connection_maintenance | 本人限定の保守案preview |
| approve_knowledge_connection_maintenance | 本人限定、正確な計画とhash・期限を承認 |
| get_knowledge_connection_maintenance | 計画とreceipt/検証結果の読み取り |
| apply_knowledge_connection_maintenance | 承認済計画の適用/CANCEL、範囲内のみ |
| revise_knowledge_record | 本人限定。現版と明示証拠が必要な限定修正 |
| transition_task_state | 本人限定。現revision/statusと明示証拠による状態遷移 |

安全レビュー機能が無効な場合の互換系：get_daily_review_batch、get_related_context、commit_review_bundle。安全系と混用したり、拒否の回避に使用しない。

Museプロフィールはget_system_healthと有効時のget_context_packetに限定し、さらに明示設定・安全レビュー下でだけcapture_context_eventの制限版が使えます。個別承認済みの候補や未解決矛盾のみ。本人用の置換・承認・保守ツールを使わない。委任プロフィールも本人操作の代用にはしません。機能の詳細・schema・上限はコードと提示schemaを優先します。

## Captureとauthority

保存するのは再利用可能な意味と根拠だけ。一件一主語・一意味を目安とし、重要な名称、数値、単位、期限、条件は短いsummaryにも残します。生ログ、隠れた推論、秘密、他人の不要な個人情報は保存しません。明示訂正は対象ID・現版・本人の明示証拠を取得してから扱い、根拠不足の矛盾はneeds_reviewの候補にします。Capture成功レスポンスのKnowledge statusを確認し、Event-onlyならそのように報告します。

| evidence_basis | 意味 |
| --- | --- |
| user_explicit | 本人の明示発言・依頼 |
| user_confirmed | 本人が明示確認したこと |
| user_authored | 本人が作成した資料 |
| assistant_proposal | AIの提案 |
| assistant_inference | AIの推論 |
| tool_verified | ツールで事実確認した証拠 |
| external_source | 外部資料 |

本人意思の確定には上三種類の本人証拠を使う。他の根拠を強い証拠へ変換しません。独立証拠に基づく事実と本人意思は別です。

架空例：本人が「青ランプの点検を来月から毎週に変更する」と発言した場合、何をいつから変えるかを記録します。別のAIが「毎日が良いと思う」と提案しても本人の方針として保存しません。

## 想起、関係、時間

まず一回読む。曖昧なら狭めた語で一回追加。不在や切り詰めを不存在の証明にしない。閲覧対象のsensitivity（normal/sensitive/restricted）と権限を維持。one_hop / two_hopは広告された条件・明示ID・relation_typeを守る。時間指定の as_of / known_at と関係探索・memory_viewを混用しない。詳細は提示schemaを確認します。

topic_brief / dreaming_review は読み取りの投影です。最大4項目・8KiB・根拠3件という上限があり、別の意味保存庫やモデル呼出しを内部に作らない。重複は候補のみ。訂正波及も自動確定はしません。

## 安全日次処理

1. get_daily_review_packetを読む。run_id、commit_request_id等、返された識別子・版・snapshotを変更しない。
2. 最大5 Eventの意味・出典・既知情報を確認する。既存意味は改変しない。最大20の型付き追加と、Eventごとに正確に1 outcomeを組み立てる。不確実な意味は候補に留める。
3. commit_daily_reviewに送る。空バッチでも空配列。重複は追加0という結果で扱う。拒否・タイムアウトは停止し、get_daily_review_resultで照合してから明示的に判断する。別の書き込み手段への切替・変形再送はしない。
4. 保存が成功した後、get_knowledge_connection_reviewとcommit_knowledge_connection_reviewを独立実行する。1取引3 focal、各5 neighborsの上限。返されたexecution_batch_limit / remaining_todayを守り、no_dueまたは失敗で止める。
5. get_inspection_status（必要ならsummary_only）を参照し、実行結果、未解決、点検警告を分けて報告する。警告は既存receiptを取り消さない。

通常の通信は64KiB HTTP JSON-RPC body（枠も含む）、Capture detailsはUTF-8 JSON 8KiB。エラー時にはobserved error codeとrequest IDがあれば記録し、ログ不足だけでhost拒否と判定しない。

## Personal Discovery / Rediscovery

Personal Discoveryは提案を評価するための考え方とInsight/Taskの区別を持ちます。現行のRediscoveryポリシー関数は**ローカル/shadowのみ**で、登録されたMCP/HTTP endpointではありません。信頼できる現在の権限・範囲・証拠・本人意思・送達履歴を、実サービスが構成できない限り自動提案を有効化しないでください。

ソース上の制約：日次チャネル、検証読取最大2回、新規提案総数最大2、再発見最大1候補、根拠最大3件。同一目的・同一根拠は抑制。拒否・終了・依頼時限定の方針を優先。未知の履歴、範囲、版、矛盾、送達の失敗は保留。提案は通知やTask/Knowledgeへの確定書き込みではない。
