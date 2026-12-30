export function jsonResponse(payload, init = {}) {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  return new Response(JSON.stringify(payload), { ...init, headers });
}

export function errorResponse({ requestId, status, code, message }) {
  return jsonResponse(
    {
      ok: false,
      error: { code, message },
      request_id: requestId
    },
    { status }
  );
}

export function requestIdFor(request) {
  const ray = request.headers.get('cf-ray');
  return /^[a-f0-9]{16,32}(?:-[A-Za-z0-9]{2,8})?$/.test(ray ?? '') ? ray : crypto.randomUUID();
}
