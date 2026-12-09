import crypto from "node:crypto";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SAFE_FILENAME_RE = /^[a-f0-9]{12,64}\.(png|jpg|webp)$/;
const SAFE_TOKEN_RE = /[^a-z0-9_-]+/g;

export interface StoredMedia {
  buffer: Buffer;
  contentType: string;
  ext: string;
}

const mediaStore = new Map<string, StoredMedia>();

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function validateTenantSlug(tenantSlug: string): string {
  const cleaned = tenantSlug.trim().toLowerCase();
  if (!SLUG_RE.test(cleaned)) {
    throw new HttpError(400, "Invalid tenant slug");
  }
  return cleaned;
}

export function validateAndDetectImage(data: Buffer): { contentType: string; ext: string } {
  if (!data || data.length === 0 || data.length > MAX_IMAGE_BYTES) {
    throw new HttpError(400, "Image must be non-empty and at most 5 MB");
  }

  // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return { contentType: "image/png", ext: ".png" };
  }

  // JPEG magic bytes: FF D8 FF
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { contentType: "image/jpeg", ext: ".jpg" };
  }

  // WEBP magic bytes: RIFF....WEBP
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { contentType: "image/webp", ext: ".webp" };
  }

  throw new HttpError(415, "Unsupported image format; only PNG, JPEG, and WEBP are allowed");
}

export function buildStorageFilename(ext: string): string {
  return `${crypto.randomUUID().replace(/-/g, "")}${ext}`;
}

export function saveMedia(tenantSlug: string, filename: string, item: StoredMedia): void {
  const safeTenant = validateTenantSlug(tenantSlug);
  mediaStore.set(`${safeTenant}/${filename}`, item);
}

export function getMedia(tenantSlug: string, filename: string): StoredMedia {
  const safeTenant = validateTenantSlug(tenantSlug);
  const cleanName = filename.trim().toLowerCase();
  if (!SAFE_FILENAME_RE.test(cleanName)) {
    throw new HttpError(400, "Invalid media filename");
  }
  const found = mediaStore.get(`${safeTenant}/${cleanName}`);
  if (!found) {
    throw new HttpError(404, "Media file not found");
  }
  return found;
}

export function buildDownloadFilename(sku: string, name: string, ext: string): string {
  const skuPart = sku.trim().toLowerCase().replace(SAFE_TOKEN_RE, "-").replace(/^-+|-+$/g, "") || "part";
  const namePart =
    name.trim().toLowerCase().replace(SAFE_TOKEN_RE, "-").replace(/^-+|-+$/g, "").slice(0, 48) ||
    "item";
  const safeExt = ext === ".png" || ext === ".jpg" || ext === ".webp" ? ext : ".jpg";
  return `${skuPart}-${namePart}${safeExt}`;
}
