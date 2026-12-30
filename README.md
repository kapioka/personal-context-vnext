# Personal Context vNext

[English](README.en.md) | [構築ガイド](docs/setup.md) | [設計](docs/architecture.md)

AIとの会話から再利用できる意味を保存し、別の会話やAIで必要な文脈を取り出すための、自己ホスト型の個人知識基盤です。会話全文を保存するサービスではありません。記憶の訂正、出典、判断の根拠、時間的な有効性、知識のつながり、作業の進捗、日次の整理と再発見を扱います。

**公開版には開発者の個人記憶・設定・認証情報・運用履歴・実データは含まれません。** 初回は空の環境を構築し、ご自身の認証とデータだけを設定してください。機能は単純なデモへ縮小しない方針ですが、環境ごとの機能フラグと認証境界を初期設定から安全に段階有効化します。公開版の実運用検証はリリース時の試験記録を参照してください。

## できること

- Capture：意味、出典、確信状態を一緒に保存。候補と訂正を区別。
- Recall：最小限の文脈、知識検索、時点指定検索、関係の探索。
- 日次レビュー：バッチの意味整理、出典の追加、関係候補、未解決事項と作業の追跡。
- 訂正波及：訂正された前提に依存する判断を有界探索し、再点検の候補を提示。
- Personal Discovery：発見候補の扱いと再発見のshadow評価。運用連携の稼働は別途確認する。
- オーナー向け画面：知識、関係グラフ、作業、承認、点検と稼働状況。
- 分離MCP：オーナー、委任、Muse向けの異なる認証境界と機能制御。

## 最短で試す

Node.js 22以上とnpmが必要です。依存関係をインストールして、空の設定から検証を始めます。

```sh
npm ci
npm run configure
npm run migrate:local
npm test
npm run check:ui
```

まず架空データでローカル試験し、[構築ガイド](docs/setup.md)に従って自身の Cloudflare Workers / D1 / Access を構成してください。認証を外した公開や、本番データを使うテストは行わないでください。

## ドキュメント

| 資料 | 内容 |
| --- | --- |
| [アーキテクチャ](docs/architecture.md) | データの正本、層構造、状態遷移、処理の分離 |
| [構築ガイド](docs/setup.md) | ローカル、Cloudflare、Access、MCP、GitHub |
| [MCP・運用契約](docs/mcp.md) | ツール一覧と権限、日次、Capture、訂正、再発見 |
| [AIクライアント用指示](docs/ai-client-prompts.md) | 通常会話と安全な日次整理の汎用プロンプト |
| [Rediscoveryの独立試験](docs/rediscovery-pilot.md) | 発見候補・提案台帳の隔離実験 |
| [バックアップ・復旧](docs/backup-restore.md) | 独立環境への復元と検証 |
| [安全性とプライバシー](docs/security-privacy.md) | 境界、脅威、認証、証跡、費用制御 |
| [機能の同等性](docs/feature-parity.md) | 引き継いだ機能・独立設定・検証の範囲 |
| [テスト・評価](docs/evaluation.md) | 再現可能な検証、限界、確認済み範囲 |
| [独立版の検証結果](docs/validation-results.md) | 合格項目と未確認事項 |
| [変更履歴](CHANGELOG.md) | 公開版の変更と確認範囲 |
| [貢献](CONTRIBUTING.md) / [脆弱性報告](SECURITY.md) | 改善のルール |
| [公開前チェック](docs/release-checklist.md) | リリースの判定基準 |

ソースは [MITライセンス](LICENSE) で公開しています。第三者依存は各ライセンスに従います。
