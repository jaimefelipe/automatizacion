import crypto from "crypto";

export function computeSignature(secret: string, timestamp: string, body: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${body}`)
    .digest("hex");
}

export function verifySignature(
  secret: string,
  timestamp: string | undefined,
  body: string,
  signature: string | undefined,
  toleranceMs: number
): { ok: boolean; reason?: string } {
  if (!timestamp || !signature) {
    return { ok: false, reason: "missing_signature_headers" };
  }

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) {
    return { ok: false, reason: "invalid_timestamp" };
  }

  const now = Date.now();
  if (Math.abs(now - ts) > toleranceMs) {
    return { ok: false, reason: "timestamp_out_of_range" };
  }

  const expected = computeSignature(secret, timestamp, body);
  const expectedBuf = Buffer.from(expected);
  const providedBuf = Buffer.from(signature);
  if (expectedBuf.length !== providedBuf.length) {
    return { ok: false, reason: "signature_mismatch" };
  }

  const match = crypto.timingSafeEqual(expectedBuf, providedBuf);
  return match ? { ok: true } : { ok: false, reason: "signature_mismatch" };
}
