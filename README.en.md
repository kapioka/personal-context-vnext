# Personal Context vNext

[日本語](README.md) | [Setup (Japanese)](docs/setup.md) | [Architecture](docs/architecture.md)

A self-hosted personal context foundation for saving reusable meaning from AI conversations, then retrieving relevant context across conversations and supported clients. Rather than storing conversation transcripts, it retains evidence, uncertainty, revisions, validity, relations, tasks and review outcomes. The owner remains the authority over decisions and corrections.

The distribution is an independent implementation, not a dump of a live instance. It excludes personal records, credentials, production identifiers and operational history. Set up an empty database and configure your own authentication. No hosted account or AI subscription is bundled.

## Capabilities

- Evidence-aware capture, candidate records and explicit corrections.
- Bounded context retrieval, temporal recall, relation expansion and resumable work.
- Daily review packets and replay-safe atomic commits, independent connection review and inspections.
- Correction dependency impact and duplicate candidates without automatic factual promotion.
- Personal Discovery proposal handling and a shadow-only rediscovery policy respecting prior decisions and scope.
- Owner dashboard, separate MCP access and a narrowly scoped optional Muse profile.

## Start safely

Node.js 22+ and npm are required. Start with a clean configuration and an empty local database:

```sh
npm ci
npm run configure
npm run migrate:local
npm test
npm run check:ui
```

Run tests with fictional data first. See [Setup](docs/setup.md) for Cloudflare Workers, D1 and Access configuration. Do not publish an unauthenticated deployment or use imported personal data in tests. Feature availability depends on configuration and the client host; do not assume a feature flag or a successful local test establishes production compatibility.

- [Architecture](docs/architecture.md)
- [MCP contract](docs/mcp.md)
- [Client prompts (Japanese)](docs/ai-client-prompts.md)
- [Backup and restore](docs/backup-restore.md)
- [Security and privacy](docs/security-privacy.md)
- [Evaluation and limitations](docs/evaluation.md)
- [Validation results](docs/validation-results.md)
- [Contributing](CONTRIBUTING.md), [Security reporting](SECURITY.md)

The source is available under the [MIT License](LICENSE); third-party dependencies retain their respective licenses.
