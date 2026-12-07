import { SignJWT, generateKeyPair } from "jose";
import type { JWTVerifyGetKey } from "jose";

export const KEY_ID = "test-key";
export const ISSUER = "http://localhost:8081/realms/test";
/** The audience of the internal port in tests. */
export const AUDIENCE = "chance-internal-test";

export interface TokenOptions {
  /** The subject; "service-account" when absent. */
  sub?: string;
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
    const jwt = new SignJWT(options.azp === undefined ? {} : { azp: options.azp })
      .setProtectedHeader({ alg: "RS256", kid: options.kid ?? KEY_ID })
      .setSubject(options.sub ?? "service-account")
      .setIssuedAt()
      .setIssuer(options.issuer ?? ISSUER)
      .setAudience(options.audience ?? AUDIENCE);
    if (!options.noExpiry) jwt.setExpirationTime(Math.floor(Date.now() / 1000) + (options.expiresIn ?? DEFAULT_LIFETIME_SECONDS));
    return jwt.sign(key);
  };

  /** `signWithStrangerKey` makes a token with a key the service does not trust. */
  return { getKey, sign: signWith(trusted.privateKey), signWithStrangerKey: signWith(stranger.privateKey) };
}
