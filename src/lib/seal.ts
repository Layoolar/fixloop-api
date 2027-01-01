import sodium from "libsodium-wrappers";

/**
 * Seals a value with a GitHub repo's public key (libsodium sealed box), in memory. Used only by
 * "Connect Supabase", where the new read-only URL is made on our side and must go straight to
 * GitHub; every other secret is sealed in the browser or the customer's runner.
 */
export async function sealForGitHub(value: string, publicKeyBase64: string): Promise<string> {
  await sodium.ready;
  const key = sodium.from_base64(publicKeyBase64, sodium.base64_variants.ORIGINAL);
  if (key.length !== sodium.crypto_box_PUBLICKEYBYTES) throw new Error("not a sealing key");
  return sodium.to_base64(sodium.crypto_box_seal(sodium.from_string(value), key), sodium.base64_variants.ORIGINAL);
}
