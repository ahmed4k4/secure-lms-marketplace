import "server-only";
import { createHmac } from "node:crypto";

const DEFAULTS = {
  widevine: "https://drm-widevine-licensing.axprod.net/AcquireLicense",
  playready: "https://drm-playready-licensing.axprod.net/AcquireLicense",
  fairplay: "https://drm-fairplay-licensing.axprod.net/AcquireLicense",
};

type AxinomPublicConfig = {
  widevineLicenseUrl: string;
  playreadyLicenseUrl: string;
  fairplayLicenseUrl: string;
  fairplayCertificateUrl: string;
};
export type AxinomContentKey = { id: string; encrypted_key: string; iv: string };

function httpsUrl(value: string | undefined, fallback?: string): string {
  const raw = value?.trim() || fallback;
  if (!raw) throw new Error("DRM_ENDPOINT_NOT_CONFIGURED");
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw new Error("DRM_ENDPOINT_INVALID"); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) throw new Error("DRM_ENDPOINT_INVALID");
  return parsed.toString();
}

export function getAxinomPublicConfig(): AxinomPublicConfig {
  return {
    widevineLicenseUrl: httpsUrl(process.env.AXINOM_LICENSE_WIDEVINE_URL, DEFAULTS.widevine),
    playreadyLicenseUrl: httpsUrl(process.env.AXINOM_LICENSE_PLAYREADY_URL, DEFAULTS.playready),
    fairplayLicenseUrl: httpsUrl(process.env.AXINOM_LICENSE_FAIRPLAY_URL, DEFAULTS.fairplay),
    fairplayCertificateUrl: httpsUrl(process.env.AXINOM_FAIRPLAY_CERTIFICATE_URL),
  };
}

function base64Url(data: Buffer | string): string {
  return Buffer.from(data).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function decodeCanonicalBase64(value: string): Buffer {
  const decoded = Buffer.from(value, "base64");
  if (!value || decoded.toString("base64").replace(/=+$/, "") !== value.replace(/=+$/, "")) throw new Error("DRM_KEY_PAYLOAD_INVALID");
  return decoded;
}

/**
 * Creates a short-lived, key-scoped Axinom License Service Message.
 * Content keys themselves never leave the isolated transcoder: only AES-CBC wrapped
 * `encrypted_key` values (wrapped with the Axinom Communication Key) are persisted.
 */
export function createAxinomLicenseToken(contentKeys: AxinomContentKey[], lifetimeSeconds = 300): string {
  const communicationKeyId = process.env.AXINOM_COMMUNICATION_KEY_ID?.trim();
  const communicationKeyEncoded = process.env.AXINOM_COMMUNICATION_KEY_BASE64?.trim();
  if (!communicationKeyId || !communicationKeyEncoded) throw new Error("DRM_CREDENTIALS_NOT_CONFIGURED");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(communicationKeyId)) throw new Error("DRM_CREDENTIALS_INVALID");
  const secret = decodeCanonicalBase64(communicationKeyEncoded);
  if (secret.length !== 32) throw new Error("DRM_CREDENTIALS_INVALID");

  const keysById = new Map<string, AxinomContentKey>();
  for (const item of contentKeys) {
    const id = String(item?.id ?? "").toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new Error("DRM_KEY_IDS_INVALID");
    const wrappedKey = decodeCanonicalBase64(String(item.encrypted_key ?? ""));
    const iv = decodeCanonicalBase64(String(item.iv ?? ""));
    if (wrappedKey.length !== 16 || iv.length !== 16) throw new Error("DRM_KEY_PAYLOAD_INVALID");
    if (keysById.has(id)) throw new Error("DRM_KEY_IDS_INVALID");
    keysById.set(id, { id, encrypted_key: item.encrypted_key, iv: item.iv });
  }
  if (!keysById.size || keysById.size > 32) throw new Error("DRM_KEY_IDS_INVALID");

  const now = Date.now();
  const begin = new Date(now - 10_000).toISOString();
  const expires = new Date(now + Math.max(60, Math.min(lifetimeSeconds, 300)) * 1000).toISOString();
  const configuredLicenseDuration = Number(process.env.AXINOM_LICENSE_DURATION_SECONDS ?? 14400);
  if (!Number.isInteger(configuredLicenseDuration) || configuredLicenseDuration < 900 || configuredLicenseDuration > 43200) throw new Error("DRM_LICENSE_DURATION_INVALID");
  const licenseDurationSeconds = configuredLicenseDuration;
  const payload = {
    version: 1,
    com_key_id: communicationKeyId,
    begin_date: begin,
    expiration_date: expires,
    message: {
      type: "entitlement_message",
      version: 2,
      license: { duration: licenseDurationSeconds, allow_persistence: false },
      content_keys_source: { inline: [...keysById.values()].map(({ id, encrypted_key }) => ({ id, encrypted_key })) },
    },
  };
  const header = base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64Url(JSON.stringify(payload));
  const signed = `${header}.${body}`;
  const signature = createHmac("sha256", secret).update(signed).digest();
  return `${signed}.${base64Url(signature)}`;
}
