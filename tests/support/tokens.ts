import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { JWK, JWTVerifyGetKey } from "jose";

export const KEY_ID = "test-key";
export const ISSUER = "http://localhost:8081/realms/test";
/** The audience of the internal port in tests. */
export const AUDIENCE = "chance-internal-test";

/** The groups of an organization that give a tenant role (token contract v2). */
export const TRADER_GROUP = "/trader";
export const TENANT_ADMIN_GROUP = "/tenant-admin";

/** The `organization` claim as Keycloak writes it: one entry per organization alias, with the caller's groups in it. */
export function organizationClaim(memberships: Record<string, string[]>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(memberships).map(([alias, groups]) => [alias, { id: `org-${alias}`, groups }]));
}

export interface TokenOptions {
  /** The subject; "service-account" when absent. */
  sub?: string;
  /** Realm roles (realm_access.roles). Only `platform-admin` means anything to the service. */
  roles?: string[];
  /** Organizations of a user token: alias to the caller's groups there. Not together with `organization`. */
  memberships?: Record<string, string[]>;
  /** The organization claim as it stands, for the odd shapes: a list of aliases, a string, a mistyped entry. */
  organization?: string[] | Record<string, unknown> | string;
  /** The client id claim of a client-credentials token (Keycloak: azp). */
  azp?: string;
  /** The key id in the token header. */
  kid?: string;
  issuer?: string;
  audience?: string;
  /** Leave out the exp claim. */
  noExpiry?: boolean;
  /** Seconds from now; a negative number is a token that has expired. Default 300. */
  expiresIn?: number;
}

const DEFAULT_LIFETIME_SECONDS = 300;

/** Real RSA keys, generated for the test run: tokens are really signed and really verified, only the key fetch is local. */
export async function createTestKeys() {
  const [trusted, stranger] = await Promise.all([generateKeyPair("RS256"), generateKeyPair("RS256")]);
  const getKey: JWTVerifyGetKey = () => Promise.resolve(trusted.publicKey);

  const signWith = (key: typeof trusted.privateKey) => async (options: TokenOptions = {}): Promise<string> => {
    if (options.memberships !== undefined && options.organization !== undefined) throw new Error("Give memberships or organization, not both");
    const claims: Record<string, unknown> = {};
    if (options.azp !== undefined) claims["azp"] = options.azp;
    if (options.roles !== undefined) claims["realm_access"] = { roles: options.roles };
    if (options.memberships !== undefined) claims["organization"] = organizationClaim(options.memberships);
    if (options.organization !== undefined) claims["organization"] = options.organization;
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: options.kid ?? KEY_ID })
      .setSubject(options.sub ?? "service-account")
      .setIssuedAt()
      .setIssuer(options.issuer ?? ISSUER)
      .setAudience(options.audience ?? AUDIENCE);
    if (!options.noExpiry) jwt.setExpirationTime(Math.floor(Date.now() / 1000) + (options.expiresIn ?? DEFAULT_LIFETIME_SECONDS));
    return jwt.sign(key);
  };

  /** What the identity provider publishes: the trusted key as a key set. */
  const jwks = async (): Promise<{ keys: JWK[] }> => ({ keys: [{ ...(await exportJWK(trusted.publicKey)), alg: "RS256", use: "sig", kid: KEY_ID }] });

  /** `signWithStrangerKey` makes a token with a key the service does not trust. */
  return { getKey, jwks, sign: signWith(trusted.privateKey), signWithStrangerKey: signWith(stranger.privateKey) };
}
