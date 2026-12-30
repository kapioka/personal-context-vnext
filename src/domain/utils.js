import { DomainError } from "./errors.js";

export function requireText(value, field, { min = 1, max = 500 } = {}) {
  if (typeof value !== "string") {
    throw new DomainError("validation_error", `${field} must be a string`, 400);
  }
  const normalized = value.trim();
  if (normalized.length < min || normalized.length > max) {
    throw new DomainError("validation_error", `${field} has invalid length`, 400);
  }
  return normalized;
}

export function optionalText(value, field, options = {}) {
  if (value === null || value === undefined || value === "") return null;
  return requireText(value, field, options);
}

export function requireEnum(value, field, allowed) {
  if (!allowed.includes(value)) {
    throw new DomainError("validation_error", `${field} is invalid`, 400);
  }
  return value;
}

export function requireStableId(value, field) {
  const id = requireText(value, field, { min: 3, max: 200 });
  if (!/^[A-Za-z0-9._:-]+$/.test(id)) {
    throw new DomainError("validation_error", `${field} must use stable-id characters`, 400);
  }
  return id;
}

export function normalizeIso(value, field, { nullable = true } = {}) {
  if ((value === null || value === undefined || value === "") && nullable) return null;
  const text = requireText(value, field, { min: 10, max: 64 });
  const timestamp = Date.parse(text);
  if (!Number.isFinite(timestamp)) {
    throw new DomainError("validation_error", `${field} must be an ISO-compatible datetime`, 400);
  }
  return new Date(timestamp).toISOString();
}

export function nowIso() {
  return new Date().toISOString();
}

export function stableJson(value) {
  return JSON.stringify(sortValue(value));
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortValue(value[key]);
    return out;
  }
  return value;
}

export async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function readJsonObject(request, maxBytes = 64 * 1024) {
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new DomainError("payload_too_large", "Request body is too large", 413);
  }

  let value;
  try {
    value = text ? JSON.parse(text) : {};
  } catch {
    throw new DomainError("invalid_json", "Request body must be valid JSON", 400);
  }

  if (!value || Array.isArray(value) || typeof value !== "object") {
    throw new DomainError("invalid_json", "Request body must be a JSON object", 400);
  }

  return value;
}

export function parseLimit(value, fallback = 50, max = 100) {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new DomainError("validation_error", `limit must be between 1 and ${max}`, 400);
  }
  return parsed;
}

export function newStableId(prefix) {
  return `${prefix}:${crypto.randomUUID()}`;
}
