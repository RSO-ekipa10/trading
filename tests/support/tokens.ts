import { SignJWT, generateKeyPair } from "jose";
import type { JWTVerifyGetKey } from "jose";

export const ISSUER = "http://localhost:8081/realms/test";
/** The audience of the internal port in tests. */
export const AUDIENCE = "chance-internal-test";
export const KEY_ID = "test-key";

export interface TokenOptions {
  sub?: string;
  /** The client id claim of a client-credentials token (Keycloak: azp). */
  azp?: string;
  issuer?: string;
  audience?: string;
  /** Seconds from now; a negative number is a token that has expired. Default 300. */
  expiresIn?: number;
  /** Leave out the exp claim. */
  noExpiry?: boolean;
  /** The key id in the token header. */
  kid?: string;
}

/** Real RSA keys, generated for the test run: tokens are really signed and really verified, only the key fetch is local. */
export async function createTestKeys() {
  const trusted = await generateKeyPair("RS256");
  const stranger = await generateKeyPair("RS256");
  const getKey: JWTVerifyGetKey = () => Promise.resolve(trusted.publicKey);

  async function sign(options: TokenOptions = {}, key = trusted.privateKey): Promise<string> {
    const claims: Record<string, unknown> = options.azp === undefined ? {} : { azp: options.azp };
    const token = new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: options.kid ?? KEY_ID })
      .setSubject(options.sub ?? "service-account")
      .setIssuer(options.issuer ?? ISSUER)
      .setAudience(options.audience ?? AUDIENCE)
      .setIssuedAt();
    if (!options.noExpiry) token.setExpirationTime(Math.floor(Date.now() / 1000) + (options.expiresIn ?? 300));
    return token.sign(key);
  }

  /** A token signed with a key the service does not trust. */
  const signWithStrangerKey = (options: TokenOptions = {}) => sign(options, stranger.privateKey);

  return { getKey, sign, signWithStrangerKey };
}
