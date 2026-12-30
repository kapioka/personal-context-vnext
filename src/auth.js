import { createRemoteJWKSet, jwtVerify } from "jose";
import { isMcpPath, MCP_PATH, MUSE_MCP_PATH } from "./mcp/paths.js";

const jwksCache = new Map();

function optionalAudience(audience, otherAudiences) {
  if (audience === undefined) return null;
  if (
    typeof audience !== "string" || audience.length < 8 ||
    audience === "REPLACE_ME" || otherAudiences.includes(audience)
  ) {
    throw new AccessConfigurationError("Access application audiences must be distinct");
  }
  return audience;
}

function accessAudiences(env) {
  const owner = env.ACCESS_POLICY_AUD;
  const mcp = optionalAudience(env.ACCESS_MCP_POLICY_AUD, [owner]);
  const muse = optionalAudience(env.ACCESS_MUSE_POLICY_AUD, [owner, mcp]);
  return { owner, mcp, muse };
}

function withMcpScope(identity, { mcp, muse }) {
  if (muse && identity.aud === muse) {
    // Managed OAuth arrives as the authorized human's Access assertion.
    // The dedicated application policy restricts which human may sign in.
    if (identity.principal_type !== "user" || !identity.subject || !identity.email) {
      throw new UnauthorizedError("Muse Access requires a complete user identity");
    }
    return { ...identity, route_scope: "mcp", mcp_profile: "muse" };
  }
  return mcp && identity.aud === mcp
    ? { ...identity, route_scope: "mcp" }
    : identity;
}

export class UnauthorizedError extends Error {
  constructor(message = "Cloudflare Access authentication is required") {
    super(message);
    this.name = "UnauthorizedError";
    this.code = "access_required";
    this.status = 401;
  }
}

export class AccessConfigurationError extends Error {
  constructor(message = "Cloudflare Access verification is not configured") {
    super(message);
    this.name = "AccessConfigurationError";
    this.code = "access_config_missing";
    this.status = 503;
  }
}

function normalizeTeamDomain(value) {
  if (typeof value !== "string" || !value.startsWith("https://")) {
    throw new AccessConfigurationError();
  }

  const url = new URL(value);
  if (!url.hostname.endsWith(".cloudflareaccess.com")) {
    throw new AccessConfigurationError();
  }

  return url.origin;
}

function jwksFor(teamDomain) {
  let resolver = jwksCache.get(teamDomain);
  if (!resolver) {
    resolver = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`));
    jwksCache.set(teamDomain, resolver);
  }
  return resolver;
}

export async function verifyAccessJwt(request, env, keyResolver = null) {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) {
    throw new UnauthorizedError("Cloudflare Access JWT is missing");
  }

  const teamDomain = normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN);
  const audience = env.ACCESS_POLICY_AUD;
  if (typeof audience !== "string" || audience.length < 8 || audience === "REPLACE_ME") {
    throw new AccessConfigurationError();
  }
  const audiences = accessAudiences(env);

  try {
    const { payload } = await jwtVerify(
      token,
      keyResolver ?? jwksFor(teamDomain),
      {
        issuer: teamDomain,
        audience: [audiences.owner, audiences.mcp, audiences.muse].filter(Boolean)
      }
    );
    // Classify only the verified application audience, never caller-supplied
    // OAuth headers. A token with both audiences still receives the narrower scope.
    const tokenAudiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    const verifiedAudience = [audiences.muse, audiences.mcp, audience]
      .find(value => value && tokenAudiences.includes(value));

    const email = typeof payload.email === "string" && payload.email
      ? payload.email
      : null;
    const subject = typeof payload.sub === "string" && payload.sub
      ? payload.sub
      : null;
    const servicePrincipal =
      typeof payload.service_token_id === "string" && payload.service_token_id
        ? payload.service_token_id
        : typeof payload.common_name === "string" && payload.common_name
          ? payload.common_name
          : null;

    if (servicePrincipal) {
      return withMcpScope({
        auth_type: "access_service_token",
        principal_type: "machine",
        principal_id: servicePrincipal,
        aud: verifiedAudience,
        email,
        subject
      }, audiences);
    }

    return withMcpScope({
      auth_type: "access_jwt",
      principal_type: "user",
      principal_id: subject ?? email,
      aud: verifiedAudience,
      email,
      subject
    }, audiences);
  } catch (error) {
    if (error instanceof AccessConfigurationError) throw error;
    throw new UnauthorizedError("Cloudflare Access JWT is invalid");
  }
}

export async function requireAccess(request, ctx, env, options = {}) {
  const access = ctx?.access;

  // Direct Worker invocations and local access.dev can provide ctx.access.
  if (access && typeof access.getIdentity === "function") {
    const audiences = accessAudiences(env);
    const contextAudience = typeof access.aud === "string" ? access.aud : null;
    if ((audiences.mcp || audiences.muse) &&
        ![audiences.owner, audiences.mcp, audiences.muse].some(audience => audience && audience === contextAudience)) {
      throw new UnauthorizedError("Cloudflare Access application audience is unexpected");
    }
    const identity = await access.getIdentity();
    if (!identity) {
      throw new UnauthorizedError("Cloudflare Access identity is incomplete");
    }

    const email = typeof identity.email === "string" && identity.email
      ? identity.email
      : null;
    const subject = typeof identity.sub === "string" && identity.sub
      ? identity.sub
      : null;
    const servicePrincipal =
      typeof identity.service_token_id === "string" && identity.service_token_id
        ? identity.service_token_id
        : typeof identity.common_name === "string" && identity.common_name
          ? identity.common_name
          : null;

    if (servicePrincipal) {
      return withMcpScope({
        auth_type: "access_service_token",
        principal_type: "machine",
        principal_id: servicePrincipal,
        aud: contextAudience,
        email,
        subject
      }, audiences);
    }

    return withMcpScope({
      auth_type: "ctx_access",
      principal_type: "user",
      principal_id: subject ?? email ?? "ctx-access",
      aud: contextAudience,
      email,
      subject
    }, audiences);
  }

  // Workers with Static Assets are invoked behind the assets router, which does
  // not propagate ctx.access. Validate the Access assertion at the app boundary.
  return verifyAccessJwt(request, env, options.keyResolver ?? null);
}


export function requireRouteScope(identity, path) {
  const allowedMcpPath = identity?.mcp_profile === "muse" ? MUSE_MCP_PATH : MCP_PATH;
  const scoped = identity?.principal_type === "machine" || identity?.route_scope === "mcp";
  if (isMcpPath(path) ? path === allowedMcpPath : !scoped) return;

  const error = new Error(
    "Delegated and machine Access credentials are restricted to the Personal Context MCP endpoint"
  );
  error.name = "ForbiddenError";
  error.code = identity?.principal_type === "machine"
    ? "machine_route_forbidden"
    : "delegated_route_forbidden";
  error.status = 403;
  throw error;
}

export function actorForIdentity(identity) {
  if (identity?.mcp_profile === "muse") return "access-muse";
  if (identity?.principal_type === "machine") {
    return `access-machine:${identity.principal_id ?? "unknown"}`;
  }
  if (identity?.route_scope === "mcp") {
    return `access-mcp:${identity.principal_id ?? "unknown"}`;
  }
  if (identity?.subject) return `access:${identity.subject}`;
  if (identity?.email) return `access:${identity.email}`;
  return `access:${identity?.auth_type ?? "unknown"}`;
}
