import { createHash, timingSafeEqual } from "node:crypto";

/** The SHA-256 digest of a key: what is compared, and what a record may hold in the key's place (spec §5.5). */
export function keyDigest(key: string): Buffer {
  return createHash("sha256").update(key, "utf8").digest();
}

/**
 * Whether `presented` is one of the keys whose digests are `configured`. Compared in constant time over SHA-256
 * digests, which have one length whatever the keys', and against every key without stopping early.
 */
export function isKnownKey(presented: string, configured: readonly Buffer[]): boolean {
  const candidate = keyDigest(presented);
  let found = false;
  for (const key of configured) found = timingSafeEqual(candidate, key) || found;
  return found;
}
