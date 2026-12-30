import { DomainError } from "../domain/errors.js";

const SHA256 = /^[a-f0-9]{64}$/i;

export function validatePinnedWorkbookBundles(
  bundles,
  pins,
  extractedJsonSha256BySource = {}
) {
  const contract = normalizePins(pins);

  if (!Array.isArray(bundles)) {
    throw invalid("Workbook bundles must be an array");
  }
  if (bundles.length !== contract.workbook_sources.length) {
    throw mismatch(
      "Workbook bundle count does not match the pinned source contract"
    );
  }

  const expected = new Map(
    contract.workbook_sources.map((pin) => [pin.source_system, pin])
  );
  const seen = new Set();

  for (const bundle of bundles) {
    if (!bundle || Array.isArray(bundle) || typeof bundle !== "object") {
      throw invalid("Workbook bundle must be an object");
    }

    const sourceSystem = requireString(
      bundle.source_system,
      "bundle.source_system"
    );
    if (seen.has(sourceSystem)) {
      throw mismatch("Workbook source system is duplicated");
    }
    seen.add(sourceSystem);

    const pin = expected.get(sourceSystem);
    if (!pin) {
      throw mismatch(
        `Workbook source is not pinned: ${sourceSystem}`
      );
    }

    if (String(bundle.source_revision ?? "") !== pin.source_revision) {
      throw mismatch(
        `Workbook source revision mismatch: ${sourceSystem}`
      );
    }

    const actualSha = String(bundle.source_sha256 ?? "").toLowerCase();
    if (!SHA256.test(actualSha) || actualSha !== pin.source_sha256) {
      throw mismatch(
        `Workbook source SHA-256 mismatch: ${sourceSystem}`
      );
    }

    const extractedSha = String(
      extractedJsonSha256BySource[sourceSystem] ?? ""
    ).toLowerCase();
    if (
      !SHA256.test(extractedSha) ||
      extractedSha !== pin.extracted_json_sha256
    ) {
      throw mismatch(
        `Workbook extracted JSON SHA-256 mismatch: ${sourceSystem}`
      );
    }
  }

  for (const sourceSystem of expected.keys()) {
    if (!seen.has(sourceSystem)) {
      throw mismatch(
        `Pinned workbook source is missing: ${sourceSystem}`
      );
    }
  }

  return contract;
}

export function validatePinnedGithubManifest(
  manifest,
  pins,
  manifestBlobSha = null
) {
  const contract = normalizePins(pins);
  if (!manifest || Array.isArray(manifest) || typeof manifest !== "object") {
    throw invalid("GitHub manifest must be an object");
  }

  const github = contract.github_source;
  if (String(manifest.repository ?? "") !== github.repository) {
    throw mismatch("GitHub repository does not match the pinned source");
  }
  if (String(manifest.source_commit ?? "") !== github.source_commit) {
    throw mismatch("GitHub source commit does not match the pinned source");
  }
  if (Number(manifest.file_count) !== github.file_count) {
    throw mismatch("GitHub file count does not match the pinned source");
  }
  if (
    typeof manifestBlobSha !== "string" ||
    manifestBlobSha.toLowerCase() !== github.manifest_blob_sha
  ) {
    throw mismatch("GitHub manifest bytes do not match the pinned source");
  }

  const files = Array.isArray(manifest.files) ? manifest.files : [];
  if (files.length !== github.file_count) {
    throw mismatch(
      "GitHub manifest file list length does not match the pinned source"
    );
  }

  return contract;
}

function normalizePins(value) {
  if (
    !value ||
    Array.isArray(value) ||
    typeof value !== "object" ||
    value.schema_version !== 1 ||
    !Array.isArray(value.workbook_sources) ||
    !value.github_source ||
    Array.isArray(value.github_source) ||
    typeof value.github_source !== "object"
  ) {
    throw invalid("Migration source pin contract is invalid");
  }

  const workbookSources = [];
  const systems = new Set();

  for (const raw of value.workbook_sources) {
    if (!raw || Array.isArray(raw) || typeof raw !== "object") {
      throw invalid("Workbook source pin must be an object");
    }

    const sourceSystem = requireString(
      raw.source_system,
      "source_system"
    );
    const sourceRevision = requireString(
      raw.source_revision,
      "source_revision"
    );
    const sourceSha256 = requireString(
      raw.source_sha256,
      "source_sha256"
    ).toLowerCase();
    const extractedJsonSha256 = requireString(
      raw.extracted_json_sha256,
      "extracted_json_sha256"
    ).toLowerCase();

    if (!SHA256.test(sourceSha256)) {
      throw invalid("Pinned workbook SHA-256 is invalid");
    }
    if (!SHA256.test(extractedJsonSha256)) {
      throw invalid("Pinned workbook extracted JSON SHA-256 is invalid");
    }
    if (systems.has(sourceSystem)) {
      throw invalid("Pinned workbook source system is duplicated");
    }
    systems.add(sourceSystem);

    workbookSources.push({
      source_system: sourceSystem,
      source_revision: sourceRevision,
      source_sha256: sourceSha256,
      extracted_json_sha256: extractedJsonSha256
    });
  }

  if (workbookSources.length === 0) {
    throw invalid("At least one workbook source pin is required");
  }

  const github = {
    repository: requireString(
      value.github_source.repository,
      "github_source.repository"
    ),
    source_commit: requireString(
      value.github_source.source_commit,
      "github_source.source_commit"
    ),
    file_count: Number(value.github_source.file_count),
    manifest_file: requireString(
      value.github_source.manifest_file,
      "github_source.manifest_file"
    ),
    manifest_blob_sha: requireString(
      value.github_source.manifest_blob_sha,
      "github_source.manifest_blob_sha"
    ).toLowerCase()
  };

  if (!/^[a-f0-9]{40}$/i.test(github.source_commit)) {
    throw invalid("Pinned GitHub source commit is invalid");
  }
  if (!/^[a-f0-9]{40}$/i.test(github.manifest_blob_sha)) {
    throw invalid("Pinned GitHub manifest blob SHA is invalid");
  }
  if (!Number.isInteger(github.file_count) || github.file_count < 1) {
    throw invalid("Pinned GitHub file count is invalid");
  }

  return {
    schema_version: 1,
    workbook_sources: workbookSources,
    github_source: github
  };
}

function requireString(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw invalid(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function invalid(message) {
  return new DomainError(
    "migration_source_pins_invalid",
    message,
    400
  );
}

function mismatch(message) {
  return new DomainError(
    "migration_source_pin_mismatch",
    message,
    409
  );
}
