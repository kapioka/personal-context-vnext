// Set by the build command, never inferred from the current remote main.
export function releaseId() {
  return typeof __BUILD_RELEASE__ === 'string' && /^[a-f0-9]{40}$/.test(__BUILD_RELEASE__)
    ? __BUILD_RELEASE__ : 'unknown';
}

export function safeLog(fields) {
  try { console.log({ release_id: releaseId(), ...fields }); } catch { /* Logging cannot change a saved result. */ }
}
