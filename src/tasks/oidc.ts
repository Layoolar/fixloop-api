import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";

// Verifies GitHub Actions OIDC tokens (Plan §6). The runner proves which repo and workflow it is
// without holding any Fixloop secret.

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";

const claimsSchema = z.object({
  repository: z.string().min(1),
  repository_id: z.string().regex(/^\d+$/),
  repository_owner_id: z.string().regex(/^\d+$/),
  event_name: z.string(),
  workflow_ref: z.string(),
  run_id: z.string().regex(/^\d+$/),
  run_attempt: z.string().optional(),
  ref: z.string().optional(),
});

export type OidcClaims = z.infer<typeof claimsSchema>;

export interface OidcVerifier {
  /** Throws if the signature, issuer, audience, expiry or claim shape is wrong. */
  verify(token: string): Promise<OidcClaims>;
}

export function createOidcVerifier(opts: { audience: string; keys?: JWTVerifyGetKey; issuer?: string }): OidcVerifier {
  const issuer = opts.issuer ?? GITHUB_OIDC_ISSUER;
  const keys = opts.keys ?? createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`));
  return {
    async verify(token) {
      const { payload } = await jwtVerify(token, keys, {
        issuer,
        audience: opts.audience,
        algorithms: ["RS256"],
        clockTolerance: 30,
        maxTokenAge: "15m",
      });
      return claimsSchema.parse(payload);
    },
  };
}
