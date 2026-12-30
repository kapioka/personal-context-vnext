#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import {
  createReviewSeal,
  sha256Text
} from "./plan_seal_lib.mjs";
import { verifyM8Plan } from "./verify_m8_dry_run.mjs";

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      throw new Error("Unexpected argument: " + token);
    }
    const key = token.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      throw new Error("Missing value for --" + key);
    }
    args[key] = next;
    index += 1;
  }
  return args;
}

function required(args, names) {
  for (const name of names) {
    if (!args[name]) throw new Error("--" + name + " is required");
  }
}

function git(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function requireCleanTrackedWorktree(root) {
  const status = git(root, [
    "status",
    "--porcelain",
    "--untracked-files=no"
  ]);
  if (status) {
    throw new Error(
      "Tracked Git worktree must be clean before sealing a production migration plan"
    );
  }
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (result.status !== 0) {
    throw new Error(
      (result.stderr || result.stdout || "Command failed").trim()
    );
  }
  return result.stdout;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  required(args, [
    "plan",
    "action-graph",
    "thought-v2",
    "thought-legacy",
    "github-manifest",
    "github-root",
    "source-pins",
    "semantic-dispositions",
    "baseline",
    "output"
  ]);

  const repoRoot = path.resolve(args["github-root"]);
  requireCleanTrackedWorktree(repoRoot);
  const codeGitHead = git(repoRoot, ["rev-parse", "HEAD"]);

  const planFile = path.resolve(args.plan);
  const baselineFile = path.resolve(args.baseline);
  const sourcePinsFile = path.resolve(args["source-pins"]);
  const semanticPolicyFile = path.resolve(
    args["semantic-dispositions"]
  );

  const [planText, baselineText, sourcePinsText, semanticPolicyText] =
    await Promise.all([
      readFile(planFile), readFile(baselineFile),
      readFile(sourcePinsFile), readFile(semanticPolicyFile)
    ]);
  const plan = JSON.parse(planText);
  const accounting = await verifyM8Plan(plan, JSON.parse(baselineText), {
    repoRoot, sourcePinsText, semanticPolicyText
  });
  if (!accounting.ok) {
    throw new Error("Reviewed migration-plan accounting/provenance verification failed");
  }

  const tempDir = await mkdtemp(
    path.join(os.tmpdir(), "pc-m8-seal-")
  );
  const rebuiltFile = path.join(tempDir, "rebuilt-plan.json");

  try {
    run(
      process.execPath,
      [
        path.resolve(repoRoot, "tools/migration/build_plan.mjs"),
        "--action-graph", path.resolve(args["action-graph"]),
        "--thought-v2", path.resolve(args["thought-v2"]),
        "--thought-legacy", path.resolve(args["thought-legacy"]),
        "--github-manifest", path.resolve(args["github-manifest"]),
        "--github-root", repoRoot,
        "--source-pins", sourcePinsFile,
        "--semantic-dispositions", semanticPolicyFile,
        "--output", rebuiltFile
      ],
      repoRoot
    );

    const rebuiltText = await readFile(rebuiltFile, "utf8");
    const expectedPlan = JSON.parse(rebuiltText);

    const seal = createReviewSeal({
      planText,
      plan,
      expectedPlan,
      codeGitHead,
      baselineSha256: sha256Text(baselineText),
      sourcePinsSha256: sha256Text(sourcePinsText),
      semanticPolicySha256: sha256Text(semanticPolicyText)
    });

    const output = path.resolve(args.output);
    await writeFile(
      output,
      JSON.stringify({
        ...seal,
        sealed_at: new Date().toISOString()
      }, null, 2) + "\n",
      "utf8"
    );

    process.stdout.write(JSON.stringify({
      ok: true,
      output,
      plan_sha256: seal.plan_sha256,
      migration_body_sha256: seal.migration_body_sha256,
      code_git_head: seal.code_git_head,
      source_count: seal.source_count
    }, null, 2) + "\n");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(
    (error?.message || "Migration plan sealing failed") + "\n"
  );
  process.exitCode = 1;
});
