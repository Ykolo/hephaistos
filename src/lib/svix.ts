import { createHmac, timingSafeEqual } from "node:crypto";

/** Écart d'horloge toléré : au-delà, un appel capté pourrait être rejoué. */
const TOLERANCE_S = 5 * 60;

/**
 * Signature des webhooks Resend (format Svix) : HMAC-SHA256 de
 * `id.horodatage.corps`, avec la clé base64 qui suit `whsec_`. L'en-tête peut
 * porter plusieurs signatures, le temps d'une rotation de clé.
 */
export function verifySvixSignature(
  body: string,
  headers: { id: string | null; timestamp: string | null; signature: string | null },
  secret: string,
  now: Date = new Date(),
): boolean {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > TOLERANCE_S) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  if (key.length === 0) return false;
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest();
  return signature.split(" ").some((part) => {
    const [version, value] = part.split(",");
    if (version !== "v1" || !value) return false;
    const given = Buffer.from(value, "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
