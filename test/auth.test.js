import test from "node:test";
import assert from "node:assert/strict";
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT
} from "jose";
import {
  AccessConfigurationError,
  actorForIdentity,
  requireAccess,
  requireRouteScope,
  UnauthorizedError
} from "../src/auth.js";

const TEAM_DOMAIN = "https://example.cloudflareaccess.com";
const AUDIENCE = "personal-context-test-audience";

test("requireAccess fails closed without Access context or assertion", async () => {
  const request = new Request("https://example.invalid/");
  await assert.rejects(
    () => requireAccess(request, {}, {
      ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
      ACCESS_POLICY_AUD: AUDIENCE
    }),
    UnauthorizedError
  );
});

test("requireAccess accepts a valid ctx.access identity", async () => {
  const request = new Request("https://example.invalid/");
  const identity = await requireAccess(
    request,
    {
      access: {
        aud: "test-aud",
        async getIdentity() {
          return { email: "tester@example.invalid" };
        }
      }
    },
    {}
  );

  assert.equal(identity.auth_type, "ctx_access");
  assert.equal(identity.aud, "test-aud");
  assert.equal(identity.email, "tester@example.invalid");
});

test("requireAccess validates a signed Access assertion when ctx.access is unavailable", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "test-key";
  jwk.alg = "RS256";
  jwk.use = "sig";

  const token = await new SignJWT({ email: "tester@example.invalid" })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(TEAM_DOMAIN)
    .setAudience(AUDIENCE)
    .setSubject("access-user-1")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);

  const request = new Request("https://example.invalid/", {
    headers: { "Cf-Access-Jwt-Assertion": token }
  });

  const identity = await requireAccess(
    request,
    {},
    {
      ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
      ACCESS_POLICY_AUD: AUDIENCE
    },
    {
      keyResolver: createLocalJWKSet({ keys: [jwk] })
    }
  );

  assert.equal(identity.auth_type, "access_jwt");
  assert.equal(identity.email, "tester@example.invalid");
  assert.equal(identity.subject, "access-user-1");
});

test("Access JWT verification fails closed when production verifier config is missing", async () => {
  const request = new Request("https://example.invalid/", {
    headers: { "Cf-Access-Jwt-Assertion": "not-a-jwt" }
  });

  await assert.rejects(
    () => requireAccess(request, {}, {
      ACCESS_TEAM_DOMAIN: "REPLACE_ME",
      ACCESS_POLICY_AUD: "REPLACE_ME"
    }),
    AccessConfigurationError
  );
});


test("service-token JWT is identified as a machine principal and keeps actor identity", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "service-key";
  jwk.alg = "RS256";
  jwk.use = "sig";

  const token = await new SignJWT({
    common_name: "pc-scheduled-work.access",
    type: "app"
  })
    .setProtectedHeader({ alg: "RS256", kid: "service-key" })
    .setIssuer(TEAM_DOMAIN)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);

  const request = new Request("https://example.invalid/mcp", {
    headers: { "Cf-Access-Jwt-Assertion": token }
  });

  const identity = await requireAccess(
    request,
    {},
    {
      ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
      ACCESS_POLICY_AUD: AUDIENCE
    },
    {
      keyResolver: createLocalJWKSet({ keys: [jwk] })
    }
  );

  assert.equal(identity.auth_type, "access_service_token");
  assert.equal(identity.principal_type, "machine");
  assert.equal(identity.principal_id, "pc-scheduled-work.access");
  assert.equal(
    actorForIdentity(identity),
    "access-machine:pc-scheduled-work.access"
  );
});

test("machine Access principal is restricted to MCP", () => {
  const identity = {
    auth_type: "access_service_token",
    principal_type: "machine",
    principal_id: "pc-scheduled-work.access"
  };

  assert.doesNotThrow(() => requireRouteScope(identity, "/mcp"));

  assert.throws(
    () => requireRouteScope(identity, "/api/v1/events"),
    (error) =>
      error?.code === "machine_route_forbidden" &&
      error?.status === 403
  );

  assert.throws(
    () => requireRouteScope(identity, "/"),
    (error) =>
      error?.code === "machine_route_forbidden" &&
      error?.status === 403
  );
});

test("human Access principal keeps normal authenticated route access", () => {
  const identity = {
    auth_type: "access_jwt",
    principal_type: "user",
    principal_id: "access-user-1"
  };

  assert.doesNotThrow(() => requireRouteScope(identity, "/"));
  assert.doesNotThrow(() => requireRouteScope(identity, "/api/v1/events"));
  assert.doesNotThrow(() => requireRouteScope(identity, "/mcp"));
});


test("ctx.access service identity is also machine-scoped", async () => {
  const request = new Request("https://example.invalid/mcp");
  const identity = await requireAccess(
    request,
    {
      access: {
        aud: "test-aud",
        async getIdentity() {
          return {
            common_name: "pc-worker.access"
          };
        }
      }
    },
    {}
  );

  assert.equal(identity.principal_type, "machine");
  assert.equal(identity.principal_id, "pc-worker.access");
  assert.doesNotThrow(() => requireRouteScope(identity, "/mcp"));
  assert.throws(
    () => requireRouteScope(identity, "/api/v1/knowledge"),
    (error) => error?.code === "machine_route_forbidden"
  );
});

test("verified MCP application audience grants only MCP even for a human OAuth identity", async () => {
  const mcpAudience = "personal-context-mcp-audience";
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "mcp-key";
  const env = {
    ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
    ACCESS_POLICY_AUD: AUDIENCE,
    ACCESS_MCP_POLICY_AUD: mcpAudience
  };
  const keyResolver = createLocalJWKSet({ keys: [jwk] });
  const assertion = async (audience, issuer = TEAM_DOMAIN, expires = "5m") =>
    new SignJWT({ email: "tester@example.invalid" })
      .setProtectedHeader({ alg: "RS256", kid: "mcp-key" })
      .setIssuer(issuer).setAudience(audience).setSubject("oauth-user-1")
      .setIssuedAt().setExpirationTime(expires).sign(privateKey);
  const requestFor = token => new Request("https://example.invalid/mcp", {
    headers: { "Cf-Access-Jwt-Assertion": token }
  });

  for (const audience of [mcpAudience, [AUDIENCE, mcpAudience]]) {
    const identity = await requireAccess(requestFor(await assertion(audience)), {}, env, { keyResolver });
    assert.equal(identity.route_scope, "mcp");
    assert.equal(identity.principal_type, "user");
    assert.equal(actorForIdentity(identity), "access-mcp:oauth-user-1");
    assert.doesNotThrow(() => requireRouteScope(identity, "/mcp"));
    for (const path of ["/", "/health", "/api/v1/events", "/mcp/extra"]) {
      assert.throws(() => requireRouteScope(identity, path),
        error => error.status === 403 && error.code === "delegated_route_forbidden");
    }
  }
  const owner = await requireAccess(requestFor(await assertion(AUDIENCE)), {}, env, { keyResolver });
  assert.equal(owner.route_scope, undefined);
  assert.doesNotThrow(() => requireRouteScope(owner, "/api/v1/events"));
  for (const token of [
    await assertion("unrelated-audience"),
    await assertion(mcpAudience, "https://wrong.cloudflareaccess.com"),
    await assertion(mcpAudience, TEAM_DOMAIN, "-1m")
  ]) {
    await assert.rejects(() => requireAccess(requestFor(token), {}, env, { keyResolver }), UnauthorizedError);
  }
});

test("trusted Access context is MCP-scoped by its application audience and rejects unexpected audiences", async () => {
  const env = { ACCESS_POLICY_AUD: AUDIENCE, ACCESS_MCP_POLICY_AUD: "mcp-context-audience" };
  const contextFor = aud => ({ access: { aud, async getIdentity() { return { sub: "owner-1" }; } } });
  const request = new Request("https://example.invalid/mcp");
  const identity = await requireAccess(request, contextFor(env.ACCESS_MCP_POLICY_AUD), env);
  assert.equal(identity.route_scope, "mcp");
  assert.throws(() => requireRouteScope(identity, "/api/v1/tasks"), error => error.status === 403);
  const owner = await requireAccess(request, contextFor(AUDIENCE), env);
  assert.equal(owner.route_scope, undefined);
  for (const aud of [undefined, "unexpected-audience"]) {
    await assert.rejects(() => requireAccess(request, contextFor(aud), env), UnauthorizedError);
  }
  await assert.rejects(() => requireAccess(request, contextFor(AUDIENCE), {
    ACCESS_POLICY_AUD: AUDIENCE, ACCESS_MCP_POLICY_AUD: AUDIENCE
  }), AccessConfigurationError);
});
