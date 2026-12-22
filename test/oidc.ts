import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from "jose";
import { createOidcVerifier, GITHUB_OIDC_ISSUER, type OidcVerifier } from "../src/tasks/oidc.js";

export const TEST_AUDIENCE = "fixloop-test-audience";

/** A local stand-in for GitHub's OIDC issuer: real RS256 signatures, local JWKS. */
export class TestOidcIssuer {
  private constructor(
    private readonly key: CryptoKey,
    readonly jwk: JWK,
  ) {}

  static async create(): Promise<TestOidcIssuer> {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
    return new TestOidcIssuer(privateKey, jwk);
  }

  verifier(): OidcVerifier {
    return createOidcVerifier({ audience: TEST_AUDIENCE, keys: createLocalJWKSet({ keys: [this.jwk] }) });
  }

  async token(
    claims: Partial<{
      repository: string;
      repository_id: string;
      repository_owner_id: string;
      event_name: string;
      workflow_ref: string;
      run_id: string;
    }>,
    opts: { audience?: string; issuer?: string; expiresIn?: string | number; key?: CryptoKey } = {},
  ): Promise<string> {
    const repository = claims.repository ?? "acme/api";
    return new SignJWT({
      repository,
      repository_id: "501",
      repository_owner_id: "1110",
      event_name: "workflow_dispatch",
      workflow_ref: `${repository}/.github/workflows/fixloop.yml@refs/heads/main`,
      run_id: "9000",
      run_attempt: "1",
      ref: "refs/heads/main",
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(opts.issuer ?? GITHUB_OIDC_ISSUER)
      .setAudience(opts.audience ?? TEST_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(opts.expiresIn ?? "5m")
      .sign(opts.key ?? this.key);
  }
}
