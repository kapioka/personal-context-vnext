# 第三者依存・帰属

公開ソースの直接依存のライセンスは、固定lockfileとインストールされたpackage.jsonの表示を照合しています。

| パッケージ | 固定版 | 表示ライセンス | 用途 |
| --- | --- | --- | --- |
| jose | 6.2.12 | MIT | JWT/JWKS検証 |
| @modelcontextprotocol/server | 2.2.0 | MIT | MCPサーバー |
| zod | 4.3.6 | MIT | 入出力schema |
| wrangler | 4.143.0 | MIT OR Apache-2.0 | Worker開発・デプロイ |
| @modelcontextprotocol/client | 2.2.0 | MIT | MCP試験 |

間接依存はlockfileに記録し、一部にLGPL-3.0-or-later等の表示があります。本配布はソースとlockfileのみで、node_modules、第三者のバイナリ、ビルド済みWorkerを同梱しません。別途バイナリの再配布を行う場合は、その配布物に含まれるパッケージのLICENSE/NOTICEおよび条件を改めて確認してください。

検索や記憶の評価で参考にした公開技術の考え方と、第三者のソフトウェアをそのまま同梱することは異なります。本実装はベクトル検索や外部システム全体の再実装ではありません。

## 技術上の参考資料

- [CPersona](https://github.com/Cloto-dev/CPersona)：有界の語彙による想起の着想。
- [Letta](https://github.com/letta-ai/letta)：記憶レビューの発想。候補に留める独立実装。
- [Graphiti](https://github.com/getzep/graphiti)：有効時点・認識時点を区別する時間的な想起の参考。
- [HippoRAG](https://github.com/OSU-NLP-Group/HippoRAG)：関係を介した想起の参考。全方式の移植ではなく有界の関係探索。
- [LongMemEval](https://github.com/xiaowu0162/LongMemEval)：記憶検索評価の参考。データセットは配布物に同梱しない。

記載した外部システムの性能・ベンチマークを本ソフトウェアの実測値として扱いません。
