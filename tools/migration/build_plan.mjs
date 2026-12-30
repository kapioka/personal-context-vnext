#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import {
  normalizeGithubFile,
  normalizeWorkbookBundle
} from "../../src/migration/normalizers.js";
import {
  applySemanticDispositions
} from "../../src/migration/semantic-dispositions.js";
import {
  validatePinnedGithubManifest,
  validatePinnedWorkbookBundles
} from "../../src/migration/source-pins.js";

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    args[key] = value;
    index += 1;
  }
  return args;
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

async function readJsonWithSha(filePath) {
  const text = await readFile(filePath, "utf8");
  return {
    value: JSON.parse(text),
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    git_blob_sha: gitBlobSha(text)
  };
}

function gitBlobSha(content) {
  const bytes = Buffer.from(content, "utf8");
  return createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}

function readPinnedGitFile(repoRoot, commit, filePath) {
  return execFileSync(
    "git",
    ["show", `${commit}:${filePath}`],
    {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024
    }
  );
}

function addUnique(entries, entry, identities) {
  const identity = `${entry.source_system}\0${entry.source_key}`;
  if (identities.has(identity)) {
    throw new Error(
      `Duplicate migration source identity: ${entry.source_system} / ${entry.source_key}`
    );
  }
  identities.add(identity);
  entries.push(entry);
}

function summarize(entries) {
  const bySource = {};
  const byResult = {};
  const byTarget = {};

  for (const entry of entries) {
    bySource[entry.source_system] = (bySource[entry.source_system] ?? 0) + 1;
    byResult[entry.result] = (byResult[entry.result] ?? 0) + 1;
    const target = entry.primary_target?.type ?? "none";
    byTarget[target] = (byTarget[target] ?? 0) + 1;
  }

  return {
    total_entries: entries.length,
    by_source_system: bySource,
    by_result: byResult,
    by_primary_target: byTarget
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const required = [
    "action-graph",
    "thought-v2",
    "thought-legacy",
    "github-manifest",
    "github-root",
    "source-pins",
    "output"
  ];
  for (const key of required) {
    if (!args[key]) throw new Error(`Missing --${key}`);
  }

  const entries = [];
  const identities = new Set();
  const repoRoot = path.resolve(args["github-root"]);

  const sourcePinsArtifact = await readJsonWithSha(args["source-pins"]);
  const workbookFiles = [
    args["action-graph"],
    args["thought-v2"],
    args["thought-legacy"]
  ];
  const workbookArtifacts = await Promise.all(
    workbookFiles.map((file) => readJsonWithSha(file))
  );
  const workbookBundles = workbookArtifacts.map(
    (artifact) => artifact.value
  );
  const workbookJsonDigests = Object.fromEntries(
    workbookArtifacts.map((artifact) => [
      artifact.value.source_system,
      artifact.sha256
    ])
  );

  validatePinnedWorkbookBundles(
    workbookBundles,
    sourcePinsArtifact.value,
    workbookJsonDigests
  );

  for (const bundle of workbookBundles) {
    const normalized = await normalizeWorkbookBundle(bundle);
    for (const entry of normalized) addUnique(entries, entry, identities);
  }

  const manifestArtifact = await readJsonWithSha(
    args["github-manifest"]
  );
  const manifest = manifestArtifact.value;
  validatePinnedGithubManifest(
    manifest,
    sourcePinsArtifact.value,
    manifestArtifact.git_blob_sha
  );

  const sourceCommit = manifest.source_commit;

  for (const item of manifest.files ?? []) {
    const content = readPinnedGitFile(repoRoot, sourceCommit, item.path);
    const actualBlobSha = gitBlobSha(content);
    if (actualBlobSha !== item.blob_sha) {
      throw new Error(
        `Git blob mismatch for ${item.path}: expected ${item.blob_sha}, got ${actualBlobSha}`
      );
    }

    const entry = await normalizeGithubFile({
      path: item.path,
      blobSha: item.blob_sha,
      content,
      sourceCommit
    });
    addUnique(entries, entry, identities);
  }

  let finalEntries = entries;
  let semanticDispositions = null;

  if (args["semantic-dispositions"]) {
    const policyArtifact = await readJsonWithSha(
      args["semantic-dispositions"]
    );
    const applied = applySemanticDispositions(
      entries,
      policyArtifact.value
    );
    finalEntries = applied.entries;
    semanticDispositions = {
      file: path.basename(args["semantic-dispositions"]),
      sha256: policyArtifact.sha256,
      applied_overrides: applied.applied_overrides
    };
  }

  const plan = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    sources: {
      action_graph: path.basename(args["action-graph"]),
      thought_v2: path.basename(args["thought-v2"]),
      thought_legacy: path.basename(args["thought-legacy"]),
      github_manifest: {
        file: path.basename(args["github-manifest"]),
        git_blob_sha: manifestArtifact.git_blob_sha
      },
      github_commit: sourceCommit,
      workbook_extracts: Object.fromEntries(
        workbookArtifacts.map((artifact, index) => [
          artifact.value.source_system,
          {
            file: path.basename(workbookFiles[index]),
            sha256: artifact.sha256
          }
        ])
      ),
      source_pins: {
        file: path.basename(args["source-pins"]),
        sha256: sourcePinsArtifact.sha256
      },
      semantic_dispositions: semanticDispositions
    },
    summary: summarize(finalEntries),
    entries: finalEntries
  };

  const output = path.resolve(args.output);
  await writeFile(output, JSON.stringify(plan, null, 2) + "\n", "utf8");
  process.stdout.write(JSON.stringify(plan.summary, null, 2) + "\n");
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
