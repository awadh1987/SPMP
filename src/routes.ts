import crypto from "node:crypto";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import {
  buildDownloadFilename,
  buildStorageFilename,
  getMedia,
  HttpError,
  MAX_IMAGE_BYTES,
  saveMedia,
  validateAndDetectImage,
  validateTenantSlug,
} from "./media.ts";
import {
  db,
  formatMoney,
  formatQty,
  nowIsoUtc,
  roundMoney,
  roundQty,
  type SparePartRecord,
  type TenantRecord,
  type WarehouseStockRecord,
} from "./store.ts";

const ALLOWED_CURRENCIES = new Set(["YER", "USD", "SAR"]);
const ALLOWED_VERTICALS = new Set(["auto_vehicle", "industrial_generator_machinery"]);
const ALLOWED_GRADES = new Set(["oem", "aftermarket", "refurbished", "used"]);
const ALLOWED_ORDER_STATUSES = new Set(["draft", "submitted", "confirmed", "fulfilled", "cancelled"]);
const ALLOWED_ORDER_TRANSITIONS: Record<string, Set<string>> = {
  draft: new Set(["confirmed", "cancelled"]),
  submitted: new Set(["confirmed", "cancelled"]),
  confirmed: new Set(["fulfilled", "cancelled"]),
  fulfilled: new Set(),
  cancelled: new Set(),
};
const ALLOWED_ACCENTS = new Set([
  "trading_emerald",
  "light",
  "light_crisp",
  "dark",
  "slate_dark",
  "warm_sand",
  "royal",
]);
const ALLOWED_TIERS = new Set(["starter", "pro", "enterprise"]);
const ALLOWED_BILLING_CYCLES = new Set(["monthly", "quarterly", "yearly"]);
const ALLOWED_BILLING_STATUSES = new Set(["active", "trial", "past_due", "suspended", "cancelled"]);
const ALLOWED_PAY_METHODS = new Set([
  "kuraimi",
  "jawali",
  "onecash",
  "bank_transfer",
  "card_usd",
  "cash",
]);
const CYCLE_DAYS: Record<string, number> = {
  monthly: 30,
  quarterly: 90,
  yearly: 365,
};
const CREATE_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const MAX_MONEY_AMOUNT = 999999999999.99;
const MAX_ORDER_QTY = 999999999.999;
const MAX_STOCK_QTY = 99999999999.999;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES + 1024 },
});

interface AuthResult {
  authenticated: boolean;
  role: string;
  is_admin: boolean;
  auth_configured: boolean;
}

function tokenMatches(provided: string | null, expected: string | null): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractApiKey(req: Request): string | null {
  const adminKey = req.header("X-Admin-Key");
  if (adminKey && adminKey.trim()) return adminKey.trim();
  const apiKey = req.header("X-API-Key");
  if (apiKey && apiKey.trim()) return apiKey.trim();
  const authHeader = req.header("Authorization");
  if (authHeader) {
    const trimmed = authHeader.trim();
    const spaceIdx = trimmed.indexOf(" ");
    if (spaceIdx > 0) {
      const scheme = trimmed.slice(0, spaceIdx).toLowerCase();
      const param = trimmed.slice(spaceIdx + 1).trim();
      if (scheme === "bearer" && param) return param;
    }
  }
  return null;
}

function verifyApiToken(req: Request): AuthResult {
  const staffToken = (process.env.API_WRITE_TOKEN || "").trim() || null;
  const adminToken = (process.env.API_ADMIN_TOKEN || "").trim() || null;
  const appEnv = (process.env.APP_ENV || "development").trim().toLowerCase();

  if (!staffToken && !adminToken) {
    if (appEnv === "production" || appEnv === "prod") {
      throw new HttpError(401, "API authentication token is not configured");
    }
    return { authenticated: true, role: "admin", is_admin: true, auth_configured: false };
  }

  const provided = extractApiKey(req);
  if (!provided) {
    throw new HttpError(401, "Valid X-API-Key required for write operations");
  }

  if (tokenMatches(provided, adminToken)) {
    return { authenticated: true, role: "admin", is_admin: true, auth_configured: true };
  }
  if (tokenMatches(provided, staffToken)) {
    const isAdmin = adminToken === null;
    return {
      authenticated: true,
      role: isAdmin ? "admin" : "staff",
      is_admin: isAdmin,
      auth_configured: true,
    };
  }

  throw new HttpError(401, "Valid X-API-Key required for write operations");
}

function requireStaff(req: Request, _res: Response, next: NextFunction): void {
  try {
    verifyApiToken(req);
    next();
  } catch (err) {
    next(err);
  }
}

function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
  try {
    const auth = verifyApiToken(req);
    if (!auth.is_admin) {
      throw new HttpError(403, "Admin API key required for platform administration");
    }
    next();
  } catch (err) {
    next(err);
  }
}

function requireTenantSlug(req: Request): string {
  const rawHeader = req.header("X-Tenant-Slug");
  const rawQuery = typeof req.query.tenant === "string" ? req.query.tenant : "";
  const raw = (rawHeader || rawQuery || "").trim().toLowerCase();
  if (!raw) {
    throw new HttpError(
      400,
      "Missing tenant identifier (provide X-Tenant-Slug header or tenant query param)"
    );
  }
  return validateTenantSlug(raw);
}

function validateCurrency(raw: unknown, fallback = "YER"): string {
  const cleaned = (typeof raw === "string" && raw.trim() ? raw : fallback).trim().toUpperCase();
  if (!ALLOWED_CURRENCIES.has(cleaned)) {
    throw new HttpError(400, "Invalid currency; allowed values are YER, USD, SAR");
  }
  return cleaned;
}

function parseBoolParam(raw: unknown, fallback = false): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (v === "true" || v === "1" || v === "yes") return true;
    if (v === "false" || v === "0" || v === "no") return false;
  }
  return fallback;
}

function parseFiniteNumber(raw: unknown, fieldName: string): number {
  const num = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
  if (!Number.isFinite(num)) {
    throw new HttpError(400, `Invalid numeric value for ${fieldName}`);
  }
  return num;
}

function cleanOptionalString(val: unknown): string | null {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s.length > 0 ? s : null;
}

function cleanBrandColor(raw: unknown): string | null {
  const cleaned = cleanOptionalString(raw);
  if (!cleaned) return null;
  if (!HEX_COLOR_RE.test(cleaned)) {
    throw new HttpError(400, "Invalid brand_color; expected hex color such as #10b981");
  }
  return cleaned.toLowerCase();
}

function parseOptionalTimestamp(raw: unknown): string | null {
  const cleaned = cleanOptionalString(raw);
  if (!cleaned) return null;
  const d = new Date(cleaned);
  if (Number.isNaN(d.getTime())) {
    throw new HttpError(400, "Invalid subscription_expires_at ISO-8601 timestamp");
  }
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function findTenantBySlug(slug: string, activeOnly = false): TenantRecord | undefined {
  for (const t of db.tenants.values()) {
    if (t.slug === slug && (!activeOnly || t.is_active)) {
      return t;
    }
  }
  return undefined;
}

function buildTenantBrandingOut(t: TenantRecord) {
  const b = db.branding.get(t.id);
  return {
    tenant_slug: t.slug,
    tenant_name: t.name,
    brand_name_ar: b?.brand_name_ar ?? t.name,
    brand_name_en: b?.brand_name_en ?? t.slug,
    tagline_ar: b?.tagline_ar ?? null,
    tagline_en: b?.tagline_en ?? null,
    logo_url: b?.logo_url ?? null,
    favicon_url: b?.favicon_url ?? null,
    city: b?.city ?? null,
    phone: b?.phone ?? null,
    whatsapp: b?.whatsapp ?? null,
    brand_color: b?.brand_color ?? null,
    accent_theme: b?.accent_theme ?? "trading_emerald",
    plan_tier: b?.plan_tier ?? "pro",
    billing_cycle: b?.billing_cycle ?? "monthly",
    billing_status: b?.billing_status ?? "active",
    payment_method: b?.payment_method ?? "kuraimi",
    subscription_expires_at: b?.subscription_expires_at ?? null,
    default_currency: t.default_currency,
    marketplace_opt_in: t.marketplace_opt_in,
    is_active: t.is_active,
  };
}

function buildFitmentsSummary(partId: string): string | null {
  const fitments = Array.from(db.fitments.values())
    .filter((f) => f.part_id === partId)
    .sort((a, b) => {
      const ma = a.make ?? "\uffff";
      const mb = b.make ?? "\uffff";
      if (ma !== mb) return ma.localeCompare(mb);
      const moa = a.model ?? "\uffff";
      const mob = b.model ?? "\uffff";
      if (moa !== mob) return moa.localeCompare(mob);
      return (a.year_from ?? 99999) - (b.year_from ?? 99999);
    });

  if (fitments.length === 0) return null;

  const chunks = fitments
    .map((f) => {
      const parts: string[] = [];
      const mm = [f.make, f.model].filter(Boolean).join(" ").trim();
      if (mm) parts.push(mm);
      if (f.year_from !== null || f.year_to !== null) {
        parts.push(`(${f.year_from ?? ""}-${f.year_to ?? ""})`);
      }
      if (f.equipment_spec && f.equipment_spec.trim()) {
        parts.push(`[${f.equipment_spec.trim()}]`);
      }
      return parts.join(" ");
    })
    .filter(Boolean);

  return chunks.length > 0 ? chunks.join(" · ") : null;
}

function getCrossRefStrings(partId: string): string[] {
  return Array.from(db.crossRefs.values())
    .filter((cr) => cr.part_id === partId)
    .map((cr) => cr.reference_number)
    .sort((a, b) => a.localeCompare(b));
}

function getPartStockTotals(partId: string, tenantId: string) {
  let onHand = 0;
  let reserved = 0;
  for (const s of db.stock.values()) {
    if (s.part_id === partId && s.tenant_id === tenantId) {
      onHand += s.qty_on_hand;
      reserved += s.qty_reserved;
    }
  }
  const available = Math.max(0, onHand - reserved);
  return {
    on_hand_qty: formatQty(onHand),
    qty_reserved: formatQty(reserved),
    available_qty: formatQty(available),
  };
}

function buildPartOut(p: SparePartRecord, tenantSlug: string) {
  const stockTotals = getPartStockTotals(p.id, p.tenant_id);
  return {
    id: p.id,
    tenant_slug: tenantSlug,
    sku: p.sku,
    oem_part_number: p.oem_part_number,
    brand: p.brand,
    name: p.name,
    vertical: p.vertical,
    condition_grade: p.condition_grade,
    unit_label: p.unit_label,
    currency: p.currency,
    unit_price: formatMoney(p.unit_price),
    warranty_notes: p.warranty_notes,
    is_published: p.is_published,
    on_hand_qty: stockTotals.on_hand_qty,
    qty_reserved: stockTotals.qty_reserved,
    available_qty: stockTotals.available_qty,
    fitments_summary: buildFitmentsSummary(p.id),
    cross_refs: getCrossRefStrings(p.id),
    image_url: p.image_url,
  };
}

function buildPartDetailOut(p: SparePartRecord, tenantSlug: string) {
  return {
    id: p.id,
    tenant_slug: tenantSlug,
    sku: p.sku,
    oem_part_number: p.oem_part_number,
    brand: p.brand,
    name: p.name,
    vertical: p.vertical,
    condition_grade: p.condition_grade,
    unit_label: p.unit_label,
    currency: p.currency,
    unit_price: formatMoney(p.unit_price),
    warranty_notes: p.warranty_notes,
    image_url: p.image_url,
    is_published: p.is_published,
  };
}

function icontains(haystack: string | null | undefined, needle: string): boolean {
  if (!haystack) return false;
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

export function createApiRouter(): express.Router {
  const router = express.Router();

  // Health check
  router.get("/healthz", (_req, res) => {
    res.json({ status: "ok", service: "spareparts-ye" });
  });

  // Auth verify
  router.get("/api/v1/auth/verify", (req, res) => {
    const auth = verifyApiToken(req);
    const reqAdmin = parseBoolParam(req.query.require_admin, false);
    if (reqAdmin && !auth.is_admin) {
      throw new HttpError(403, "Admin API key required for platform administration");
    }
    res.json(auth);
  });

  // Platform summary
  router.get("/api/v1/platform/summary", (_req, res) => {
    const tenants = Array.from(db.tenants.values());
    const parts = Array.from(db.parts.values());
    res.json({
      total_tenants: tenants.length,
      active_tenants: tenants.filter((t) => t.is_active).length,
      marketplace_tenants: tenants.filter((t) => t.is_active && t.marketplace_opt_in).length,
      total_parts: parts.length,
      published_parts: parts.filter((p) => p.is_published).length,
      total_orders: db.orders.size,
      parts_with_images: parts.filter((p) => p.image_url !== null).length,
    });
  });

  // Tenants
  router.get("/api/v1/tenants", (_req, res) => {
    const list = Array.from(db.tenants.values())
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map(buildTenantBrandingOut);
    res.json(list);
  });

  router.post("/api/v1/tenants", requireAdmin, (req, res) => {
    const body = req.body ?? {};
    const slug = String(body.slug ?? "").trim().toLowerCase();
    const name = String(body.name ?? "").trim();
    if (!CREATE_SLUG_RE.test(slug)) throw new HttpError(400, "Invalid slug");
    if (name.length < 2 || name.length > 160) throw new HttpError(400, "Invalid tenant name");

    const accentTheme = String(body.accent_theme ?? "trading_emerald");
    const planTier = String(body.plan_tier ?? "starter");
    const billingCycle = String(body.billing_cycle ?? "monthly");
    const paymentMethod = String(body.payment_method ?? "kuraimi");

    if (!ALLOWED_ACCENTS.has(accentTheme)) throw new HttpError(400, "Invalid accent_theme");
    if (!ALLOWED_TIERS.has(planTier)) throw new HttpError(400, "Invalid plan_tier");
    if (!ALLOWED_BILLING_CYCLES.has(billingCycle)) throw new HttpError(400, "Invalid billing_cycle");
    if (!ALLOWED_PAY_METHODS.has(paymentMethod)) throw new HttpError(400, "Invalid payment_method");

    const currency = validateCurrency(body.default_currency, "YER");
    const brandColor = cleanBrandColor(body.brand_color);

    if (findTenantBySlug(slug, false)) {
      throw new HttpError(409, "Tenant slug already exists");
    }

    const ts = nowIsoUtc();
    const tid = crypto.randomUUID();
    const arName = cleanOptionalString(body.brand_name_ar) ?? name;
    const enName = cleanOptionalString(body.brand_name_en) ?? slug;
    const city = body.city !== undefined ? cleanOptionalString(body.city) : "صنعاء";

    const tenant: TenantRecord = {
      id: tid,
      slug,
      name,
      default_currency: currency,
      marketplace_opt_in: body.marketplace_opt_in !== undefined ? Boolean(body.marketplace_opt_in) : true,
      is_active: true,
      created_at: ts,
      updated_at: ts,
    };
    db.tenants.set(tid, tenant);

    db.branding.set(tid, {
      tenant_id: tid,
      brand_name_ar: arName,
      brand_name_en: enName,
      tagline_ar: cleanOptionalString(body.tagline_ar),
      tagline_en: cleanOptionalString(body.tagline_en),
      logo_url: cleanOptionalString(body.logo_url),
      favicon_url: cleanOptionalString(body.favicon_url),
      city,
      phone: cleanOptionalString(body.phone),
      whatsapp: cleanOptionalString(body.whatsapp),
      brand_color: brandColor,
      accent_theme: accentTheme,
      plan_tier: planTier,
      billing_cycle: billingCycle,
      billing_status: "active",
      payment_method: paymentMethod,
      subscription_expires_at: null,
      updated_at: ts,
    });

    const wid = crypto.randomUUID();
    db.warehouses.set(wid, {
      id: wid,
      tenant_id: tid,
      code: "WH-MAIN",
      name: `المستودع الرئيسي — ${arName}`,
      city,
      is_active: true,
    });

    res.status(201).json(buildTenantBrandingOut(tenant));
  });

  router.patch("/api/v1/tenants/:tenantSlug/branding", requireStaff, (req, res) => {
    const slug = String(req.params.tenantSlug ?? "").trim().toLowerCase();
    const body = req.body ?? {};
    const tenant = findTenantBySlug(slug, false);
    if (!tenant) throw new HttpError(404, "Tenant not found");

    const accentTheme = String(body.accent_theme ?? "trading_emerald");
    const planTier = String(body.plan_tier ?? "pro");
    const billingCycle = String(body.billing_cycle ?? "monthly");
    const billingStatus = String(body.billing_status ?? "active");
    const paymentMethod = String(body.payment_method ?? "kuraimi");

    if (!ALLOWED_ACCENTS.has(accentTheme)) throw new HttpError(400, "Invalid accent_theme");
    if (!ALLOWED_TIERS.has(planTier)) throw new HttpError(400, "Invalid plan_tier");
    if (!ALLOWED_BILLING_CYCLES.has(billingCycle)) throw new HttpError(400, "Invalid billing_cycle");
    if (!ALLOWED_BILLING_STATUSES.has(billingStatus)) throw new HttpError(400, "Invalid billing_status");
    if (!ALLOWED_PAY_METHODS.has(paymentMethod)) throw new HttpError(400, "Invalid payment_method");

    const brandNameAr = String(body.brand_name_ar ?? "").trim();
    const brandNameEn = String(body.brand_name_en ?? "").trim();
    if (brandNameAr.length < 2 || brandNameEn.length < 2) {
      throw new HttpError(400, "brand_name_ar and brand_name_en must be at least 2 characters");
    }

    const currency = validateCurrency(body.default_currency, tenant.default_currency);
    const brandColor = "brand_color" in body ? cleanBrandColor(body.brand_color) : undefined;
    const expiresAt =
      "subscription_expires_at" in body
        ? parseOptionalTimestamp(body.subscription_expires_at)
        : undefined;

    const existingB = db.branding.get(tenant.id);
    const ts = nowIsoUtc();

    tenant.default_currency = currency;
    if ("marketplace_opt_in" in body) tenant.marketplace_opt_in = Boolean(body.marketplace_opt_in);
    if ("is_active" in body) tenant.is_active = Boolean(body.is_active);
    tenant.updated_at = ts;

    db.branding.set(tenant.id, {
      tenant_id: tenant.id,
      brand_name_ar: brandNameAr,
      brand_name_en: brandNameEn,
      tagline_ar: cleanOptionalString(body.tagline_ar),
      tagline_en: "tagline_en" in body ? cleanOptionalString(body.tagline_en) : (existingB?.tagline_en ?? null),
      logo_url: "logo_url" in body ? cleanOptionalString(body.logo_url) : (existingB?.logo_url ?? null),
      favicon_url: "favicon_url" in body ? cleanOptionalString(body.favicon_url) : (existingB?.favicon_url ?? null),
      city: cleanOptionalString(body.city),
      phone: cleanOptionalString(body.phone),
      whatsapp: "whatsapp" in body ? cleanOptionalString(body.whatsapp) : (existingB?.whatsapp ?? null),
      brand_color: brandColor !== undefined ? brandColor : (existingB?.brand_color ?? null),
      accent_theme: accentTheme,
      plan_tier: planTier,
      billing_cycle: "billing_cycle" in body ? billingCycle : (existingB?.billing_cycle ?? "monthly"),
      billing_status: billingStatus,
      payment_method: paymentMethod,
      subscription_expires_at:
        expiresAt !== undefined ? expiresAt : (existingB?.subscription_expires_at ?? null),
      updated_at: ts,
    });

    res.json(buildTenantBrandingOut(tenant));
  });

  // SaaS payments
  router.get("/api/v1/saas/payments", (_req, res) => {
    const rows = [...db.saasPayments]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, 50)
      .map((r) => ({
        ...r,
        amount: formatMoney(r.amount),
      }));
    res.json(rows);
  });

  router.post("/api/v1/saas/payments", requireAdmin, (req, res) => {
    const body = req.body ?? {};
    const planTier = String(body.plan_tier ?? "pro");
    const billingCycle = String(body.billing_cycle ?? "monthly");
    const paymentMethod = String(body.payment_method ?? "kuraimi");
    const referenceNo = String(body.reference_no ?? "").trim();

    if (!ALLOWED_TIERS.has(planTier)) throw new HttpError(400, "Invalid plan_tier");
    if (!ALLOWED_BILLING_CYCLES.has(billingCycle)) throw new HttpError(400, "Invalid billing_cycle");
    if (!ALLOWED_PAY_METHODS.has(paymentMethod)) throw new HttpError(400, "Invalid payment_method");
    if (referenceNo.length < 2) throw new HttpError(400, "reference_no is required");

    const currency = validateCurrency(body.currency, "YER");
    const amount = roundMoney(parseFiniteNumber(body.amount ?? 25000, "amount"));
    if (amount <= 0 || amount > MAX_MONEY_AMOUNT) {
      throw new HttpError(400, "Invalid payment amount");
    }

    const slug = String(body.tenant_slug ?? "").trim().toLowerCase();
    const tenant = findTenantBySlug(slug, false);
    if (!tenant) throw new HttpError(404, "Tenant not found");

    const nowDate = new Date();
    const nowStr = nowDate.toISOString().replace(/\.\d{3}Z$/, "Z");
    const expiryDate = new Date(nowDate.getTime() + CYCLE_DAYS[billingCycle] * 86400 * 1000);
    const expiryStr = expiryDate.toISOString().replace(/\.\d{3}Z$/, "Z");

    const rec = {
      id: crypto.randomUUID(),
      tenant_slug: slug,
      plan_tier: planTier,
      billing_cycle: billingCycle,
      amount,
      currency,
      payment_method: paymentMethod,
      reference_no: referenceNo,
      payer_name: cleanOptionalString(body.payer_name),
      proof_url: cleanOptionalString(body.proof_url),
      status: "paid",
      notes: cleanOptionalString(body.notes),
      reviewed_at: nowStr,
      created_at: nowStr,
    };
    db.saasPayments.push(rec);

    const b = db.branding.get(tenant.id);
    if (b) {
      b.plan_tier = planTier;
      b.billing_cycle = billingCycle;
      b.billing_status = "active";
      b.payment_method = paymentMethod;
      b.subscription_expires_at = expiryStr;
      b.updated_at = nowStr;
    }

    res.status(201).json({ ...rec, amount: formatMoney(rec.amount) });
  });

  // Parts listing
  router.get("/api/v1/parts", (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const q = typeof req.query.q === "string" && req.query.q.trim() ? req.query.q.trim() : null;
    const vertical =
      typeof req.query.vertical === "string" && req.query.vertical.trim()
        ? req.query.vertical.trim()
        : null;
    const conditionGrade =
      typeof req.query.condition_grade === "string" && req.query.condition_grade.trim()
        ? req.query.condition_grade.trim()
        : null;
    const marketplace = parseBoolParam(req.query.marketplace, false);
    const includeUnpublished = parseBoolParam(req.query.include_unpublished, false);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50) || 50));

    if (includeUnpublished) {
      verifyApiToken(req);
    }
    if (vertical && !ALLOWED_VERTICALS.has(vertical)) {
      throw new HttpError(400, "Invalid vertical");
    }
    if (conditionGrade && !ALLOWED_GRADES.has(conditionGrade)) {
      throw new HttpError(400, "Invalid condition_grade");
    }

    const results: ReturnType<typeof buildPartOut>[] = [];
    const partsSorted = Array.from(db.parts.values()).sort((a, b) =>
      b.updated_at.localeCompare(a.updated_at)
    );

    for (const p of partsSorted) {
      const tenant = db.tenants.get(p.tenant_id);
      if (!tenant || !tenant.is_active) continue;

      if (!p.is_published && !(includeUnpublished && tenant.slug === tenantSlug)) continue;
      if (marketplace) {
        if (!tenant.marketplace_opt_in) continue;
      } else if (tenant.slug !== tenantSlug) {
        continue;
      }

      if (vertical && p.vertical !== vertical) continue;
      if (conditionGrade && p.condition_grade !== conditionGrade) continue;

      if (q) {
        const matchesDirect =
          icontains(p.sku, q) ||
          icontains(p.oem_part_number, q) ||
          icontains(p.brand, q) ||
          icontains(p.name, q);
        const matchesXref = Array.from(db.crossRefs.values()).some(
          (cr) => cr.part_id === p.id && icontains(cr.reference_number, q)
        );
        const matchesFitment = Array.from(db.fitments.values()).some(
          (f) =>
            f.part_id === p.id &&
            (icontains(f.make, q) || icontains(f.model, q) || icontains(f.equipment_spec, q))
        );
        if (!matchesDirect && !matchesXref && !matchesFitment) continue;
      }

      results.push(buildPartOut(p, tenant.slug));
      if (results.length >= limit) break;
    }

    res.json(results);
  });

  // Create part
  router.post("/api/v1/parts", requireStaff, (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const body = req.body ?? {};
    const vertical = String(body.vertical ?? "auto_vehicle");
    const conditionGrade = String(body.condition_grade ?? "aftermarket");
    if (!ALLOWED_VERTICALS.has(vertical)) throw new HttpError(400, "Invalid vertical");
    if (!ALLOWED_GRADES.has(conditionGrade)) throw new HttpError(400, "Invalid condition_grade");

    const tenant = findTenantBySlug(tenantSlug, true);
    if (!tenant) throw new HttpError(404, "Tenant not found");

    const sku = String(body.sku ?? "").trim().toUpperCase();
    const oem = String(body.oem_part_number ?? "").trim().toUpperCase();
    const name = String(body.name ?? "").trim();
    if (sku.length < 2) throw new HttpError(400, "SKU must be at least 2 characters");
    if (oem.length < 2) throw new HttpError(400, "oem_part_number must be at least 2 characters");
    if (name.length < 2) throw new HttpError(400, "Part name must be at least 2 characters");

    const unitPrice = roundMoney(parseFiniteNumber(body.unit_price, "unit_price"));
    if (unitPrice < 0 || unitPrice > MAX_MONEY_AMOUNT) {
      throw new HttpError(400, "unit_price out of range");
    }

    const currency = validateCurrency(body.currency, tenant.default_currency || "YER");

    for (const p of db.parts.values()) {
      if (p.tenant_id === tenant.id && p.sku === sku) {
        throw new HttpError(409, "SKU already exists for tenant");
      }
    }

    const ts = nowIsoUtc();
    const part: SparePartRecord = {
      id: crypto.randomUUID(),
      tenant_id: tenant.id,
      sku,
      oem_part_number: oem,
      brand: cleanOptionalString(body.brand),
      name,
      vertical,
      condition_grade: conditionGrade,
      unit_label: cleanOptionalString(body.unit_label) ?? "piece",
      currency,
      unit_price: unitPrice,
      warranty_notes: cleanOptionalString(body.warranty_notes),
      image_url: null,
      is_published: body.is_published !== undefined ? Boolean(body.is_published) : true,
      created_at: ts,
      updated_at: ts,
    };
    db.parts.set(part.id, part);
    res.status(201).json(buildPartDetailOut(part, tenant.slug));
  });

  // Update part
  router.patch("/api/v1/parts/:partId", requireStaff, (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const partId = String(req.params.partId);
    const body = req.body ?? {};

    if (body.vertical !== undefined && !ALLOWED_VERTICALS.has(String(body.vertical))) {
      throw new HttpError(400, "Invalid vertical");
    }
    if (body.condition_grade !== undefined && !ALLOWED_GRADES.has(String(body.condition_grade))) {
      throw new HttpError(400, "Invalid condition_grade");
    }
    if (body.currency !== undefined) {
      validateCurrency(body.currency);
    }

    const tenant = findTenantBySlug(tenantSlug, true);
    const part = db.parts.get(partId);
    if (!tenant || !part || part.tenant_id !== tenant.id) {
      throw new HttpError(404, "Part not found");
    }

    if (body.oem_part_number !== undefined) {
      const oem = String(body.oem_part_number).trim().toUpperCase();
      if (oem.length < 2) throw new HttpError(400, "Invalid oem_part_number");
      part.oem_part_number = oem;
    }
    if (body.brand !== undefined) part.brand = cleanOptionalString(body.brand);
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (name.length < 2) throw new HttpError(400, "Invalid name");
      part.name = name;
    }
    if (body.vertical !== undefined) part.vertical = String(body.vertical);
    if (body.condition_grade !== undefined) part.condition_grade = String(body.condition_grade);
    if (body.unit_label !== undefined) {
      part.unit_label = cleanOptionalString(body.unit_label) ?? part.unit_label;
    }
    if (body.currency !== undefined) part.currency = validateCurrency(body.currency);
    if (body.unit_price !== undefined) {
      const price = roundMoney(parseFiniteNumber(body.unit_price, "unit_price"));
      if (price < 0 || price > MAX_MONEY_AMOUNT) throw new HttpError(400, "unit_price out of range");
      part.unit_price = price;
    }
    if (body.warranty_notes !== undefined) {
      part.warranty_notes = cleanOptionalString(body.warranty_notes);
    }
    if (body.is_published !== undefined) part.is_published = Boolean(body.is_published);
    part.updated_at = nowIsoUtc();

    res.json(buildPartDetailOut(part, tenant.slug));
  });

  // Upload part image
  router.post(
    "/api/v1/parts/:partId/image",
    requireStaff,
    upload.single("file"),
    (req, res) => {
      const tenantSlug = requireTenantSlug(req);
      const partId = String(req.params.partId);
      const tenant = findTenantBySlug(tenantSlug, true);
      const part = db.parts.get(partId);
      if (!tenant || !part || part.tenant_id !== tenant.id) {
        throw new HttpError(404, "Spare part not found for tenant");
      }
      if (!req.file?.buffer) {
        throw new HttpError(400, "Image file is required");
      }

      const { contentType, ext } = validateAndDetectImage(req.file.buffer);
      const filename = buildStorageFilename(ext);
      saveMedia(tenant.slug, filename, { buffer: req.file.buffer, contentType, ext });

      const imageUrl = `/api/v1/media/${tenant.slug}/${filename}`;
      part.image_url = imageUrl;
      part.updated_at = nowIsoUtc();

      res.json({
        part_id: part.id,
        tenant_slug: tenant.slug,
        image_url: imageUrl,
        content_type: contentType,
        size_bytes: req.file.buffer.length,
      });
    }
  );

  // Serve media
  router.get("/api/v1/media/:tenantSlug/:filename", (req, res) => {
    const tenantSlug = validateTenantSlug(String(req.params.tenantSlug));
    const filename = String(req.params.filename);
    const media = getMedia(tenantSlug, filename);
    const download = parseBoolParam(req.query.download, false);

    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("Content-Type", media.contentType);

    if (download) {
      const relUrl = `/api/v1/media/${tenantSlug}/${filename.trim().toLowerCase()}`;
      let dlName = filename.trim().toLowerCase();
      for (const p of db.parts.values()) {
        if (p.image_url === relUrl) {
          dlName = buildDownloadFilename(p.sku, p.name, media.ext);
          break;
        }
      }
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${dlName}"; filename*=UTF-8''${encodeURIComponent(dlName)}`
      );
    }

    res.send(media.buffer);
  });

  // Warehouses
  router.get("/api/v1/warehouses", (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const tenant = findTenantBySlug(tenantSlug, true);
    if (!tenant) {
      res.json([]);
      return;
    }
    const list = Array.from(db.warehouses.values())
      .filter((w) => w.tenant_id === tenant.id)
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((w) => ({
        id: w.id,
        tenant_slug: tenant.slug,
        code: w.code,
        name: w.name,
        city: w.city,
        is_active: w.is_active,
      }));
    res.json(list);
  });

  router.post("/api/v1/warehouses", requireStaff, (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const tenant = findTenantBySlug(tenantSlug, true);
    if (!tenant) throw new HttpError(404, "Tenant not found");

    const body = req.body ?? {};
    const code = String(body.code ?? "").trim().toUpperCase();
    const name = String(body.name ?? "").trim();
    if (code.length < 2) throw new HttpError(400, "Warehouse code must be at least 2 characters");
    if (name.length < 2) throw new HttpError(400, "Warehouse name must be at least 2 characters");

    for (const w of db.warehouses.values()) {
      if (w.tenant_id === tenant.id && w.code === code) {
        throw new HttpError(409, "Warehouse code already exists");
      }
    }

    const wh = {
      id: crypto.randomUUID(),
      tenant_id: tenant.id,
      code,
      name,
      city: cleanOptionalString(body.city),
      is_active: true,
    };
    db.warehouses.set(wh.id, wh);
    res.status(201).json({
      id: wh.id,
      tenant_slug: tenant.slug,
      code: wh.code,
      name: wh.name,
      city: wh.city,
      is_active: wh.is_active,
    });
  });

  // Stock adjustment
  router.post("/api/v1/stock/adjust", requireStaff, (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const body = req.body ?? {};
    const delta = roundQty(parseFiniteNumber(body.delta_qty, "delta_qty"));
    if (delta === 0) throw new HttpError(400, "delta_qty must be non-zero");

    const tenant = findTenantBySlug(tenantSlug, true);
    if (!tenant) throw new HttpError(404, "Tenant not found");

    const wh = db.warehouses.get(String(body.warehouse_id ?? ""));
    if (!wh || wh.tenant_id !== tenant.id || !wh.is_active) {
      throw new HttpError(404, "Warehouse not found");
    }

    const part = db.parts.get(String(body.part_id ?? ""));
    if (!part || part.tenant_id !== tenant.id) {
      throw new HttpError(404, "Part not found in tenant");
    }

    let stockRec: WarehouseStockRecord | undefined;
    for (const s of db.stock.values()) {
      if (s.warehouse_id === wh.id && s.part_id === part.id) {
        stockRec = s;
        break;
      }
    }

    const currentQty = stockRec ? stockRec.qty_on_hand : 0;
    const newQty = roundQty(currentQty + delta);
    if (newQty < 0) {
      throw new HttpError(409, "Adjustment would result in negative stock on hand");
    }
    if (newQty > MAX_STOCK_QTY) {
      throw new HttpError(400, "Resulting stock exceeds maximum supported quantity");
    }

    const ts = nowIsoUtc();
    if (stockRec) {
      stockRec.qty_on_hand = newQty;
      stockRec.updated_at = ts;
    } else {
      stockRec = {
        id: crypto.randomUUID(),
        tenant_id: tenant.id,
        warehouse_id: wh.id,
        part_id: part.id,
        qty_on_hand: newQty,
        qty_reserved: 0,
        updated_at: ts,
      };
      db.stock.set(stockRec.id, stockRec);
    }

    db.stockMovements.push({
      id: crypto.randomUUID(),
      tenant_id: tenant.id,
      warehouse_id: wh.id,
      part_id: part.id,
      order_id: null,
      movement_type: "adjustment",
      delta_on_hand: delta,
      delta_reserved: 0,
      qty_on_hand_after: newQty,
      qty_reserved_after: stockRec.qty_reserved,
      reason: cleanOptionalString(body.reason) ?? "manual_adjustment",
      created_at: ts,
    });

    res.json({
      warehouse_id: wh.id,
      warehouse_code: wh.code,
      warehouse_name: wh.name,
      part_id: part.id,
      sku: part.sku,
      qty_on_hand: formatQty(stockRec.qty_on_hand),
      qty_reserved: formatQty(stockRec.qty_reserved),
    });
  });

  // Cross-references
  router.get("/api/v1/parts/:partId/cross-references", (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const tenant = findTenantBySlug(tenantSlug, false);
    const part = db.parts.get(String(req.params.partId));
    if (!tenant || !part || part.tenant_id !== tenant.id) {
      res.json([]);
      return;
    }
    const list = Array.from(db.crossRefs.values())
      .filter((cr) => cr.part_id === part.id)
      .sort((a, b) => a.reference_number.localeCompare(b.reference_number));
    res.json(list);
  });

  router.post("/api/v1/parts/:partId/cross-references", requireStaff, (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const tenant = findTenantBySlug(tenantSlug, false);
    const part = db.parts.get(String(req.params.partId));
    if (!tenant || !part || part.tenant_id !== tenant.id) {
      throw new HttpError(404, "Part not found");
    }

    const body = req.body ?? {};
    const refNum = String(body.reference_number ?? "").trim().toUpperCase();
    if (refNum.length < 2) throw new HttpError(400, "reference_number is required");
    const brand = cleanOptionalString(body.source_brand);

    for (const cr of db.crossRefs.values()) {
      if (cr.part_id === part.id && cr.reference_number === refNum) {
        if (brand) cr.source_brand = brand;
        res.status(201).json(cr);
        return;
      }
    }

    const created = {
      id: crypto.randomUUID(),
      part_id: part.id,
      reference_number: refNum,
      source_brand: brand,
    };
    db.crossRefs.set(created.id, created);
    res.status(201).json(created);
  });

  router.delete("/api/v1/parts/:partId/cross-references/:refId", requireStaff, (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const tenant = findTenantBySlug(tenantSlug, false);
    const part = db.parts.get(String(req.params.partId));
    const cr = db.crossRefs.get(String(req.params.refId));
    if (!tenant || !part || part.tenant_id !== tenant.id || !cr || cr.part_id !== part.id) {
      throw new HttpError(404, "Cross-reference not found for tenant part");
    }
    db.crossRefs.delete(cr.id);
    res.status(204).send();
  });

  // Fitments
  router.get("/api/v1/parts/:partId/fitments", (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const tenant = findTenantBySlug(tenantSlug, false);
    const part = db.parts.get(String(req.params.partId));
    if (!tenant || !part || part.tenant_id !== tenant.id) {
      res.json([]);
      return;
    }
    const list = Array.from(db.fitments.values())
      .filter((f) => f.part_id === part.id)
      .sort((a, b) => (a.make ?? "\uffff").localeCompare(b.make ?? "\uffff"));
    res.json(list);
  });

  router.post("/api/v1/parts/:partId/fitments", requireStaff, (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const tenant = findTenantBySlug(tenantSlug, false);
    const part = db.parts.get(String(req.params.partId));
    if (!tenant || !part || part.tenant_id !== tenant.id) {
      throw new HttpError(404, "Part not found");
    }

    const body = req.body ?? {};
    const yearFrom = body.year_from != null ? Number(body.year_from) : null;
    const yearTo = body.year_to != null ? Number(body.year_to) : null;
    if (yearFrom !== null && yearTo !== null && yearFrom > yearTo) {
      throw new HttpError(400, "year_from cannot exceed year_to");
    }

    const created = {
      id: crypto.randomUUID(),
      part_id: part.id,
      make: cleanOptionalString(body.make),
      model: cleanOptionalString(body.model),
      year_from: yearFrom,
      year_to: yearTo,
      equipment_spec: cleanOptionalString(body.equipment_spec),
    };
    db.fitments.set(created.id, created);
    res.status(201).json(created);
  });

  router.delete("/api/v1/parts/:partId/fitments/:fitmentId", requireStaff, (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const tenant = findTenantBySlug(tenantSlug, false);
    const part = db.parts.get(String(req.params.partId));
    const f = db.fitments.get(String(req.params.fitmentId));
    if (!tenant || !part || part.tenant_id !== tenant.id || !f || f.part_id !== part.id) {
      throw new HttpError(404, "Fitment not found for tenant part");
    }
    db.fitments.delete(f.id);
    res.status(204).send();
  });

  // Fitment & cross-reference search
  router.get("/api/v1/fitment/search", (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const make = cleanOptionalString(req.query.make);
    const model = cleanOptionalString(req.query.model);
    const year = req.query.year ? Number(req.query.year) : null;
    const equipment = cleanOptionalString(req.query.equipment);
    const ref = cleanOptionalString(req.query.ref);
    const marketplace = parseBoolParam(req.query.marketplace, false);

    const hasFitmentFilter = Boolean(make || model || year !== null || equipment);
    const matches: Array<ReturnType<typeof buildPartOut> & { part_id: string }> = [];

    for (const p of db.parts.values()) {
      const tenant = db.tenants.get(p.tenant_id);
      if (!tenant || !tenant.is_active || !p.is_published) continue;
      if (marketplace) {
        if (!tenant.marketplace_opt_in) continue;
      } else if (tenant.slug !== tenantSlug) {
        continue;
      }

      if (hasFitmentFilter) {
        const fitments = Array.from(db.fitments.values()).filter((f) => f.part_id === p.id);
        const fitOk = fitments.some((f) => {
          if (make && !icontains(f.make, make)) return false;
          if (model && !icontains(f.model, model)) return false;
          if (year !== null) {
            if (f.year_from !== null && f.year_from > year) return false;
            if (f.year_to !== null && f.year_to < year) return false;
          }
          if (equipment && !icontains(f.equipment_spec, equipment)) return false;
          return true;
        });
        if (!fitOk) continue;
      }

      if (ref) {
        const refOk =
          icontains(p.oem_part_number, ref) ||
          icontains(p.sku, ref) ||
          Array.from(db.crossRefs.values()).some(
            (cr) => cr.part_id === p.id && icontains(cr.reference_number, ref)
          );
        if (!refOk) continue;
      }

      const out = buildPartOut(p, tenant.slug);
      matches.push({ part_id: p.id, ...out });
    }

    matches.sort((a, b) => a.sku.localeCompare(b.sku) || a.tenant_slug.localeCompare(b.tenant_slug));
    res.json(matches.slice(0, 100));
  });

  // Orders list
  router.get("/api/v1/orders", (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const tenant = findTenantBySlug(tenantSlug, true);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50) || 50));
    if (!tenant) {
      res.json([]);
      return;
    }

    const list = Array.from(db.orders.values())
      .filter((o) => o.tenant_id === tenant.id)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit)
      .map((o) => {
        const itemCount = Array.from(db.orderItems.values()).filter((i) => i.order_id === o.id).length;
        return {
          id: o.id,
          tenant_slug: tenant.slug,
          order_number: o.order_number,
          status: o.status,
          currency: o.currency,
          total_amount: formatMoney(o.total_amount),
          customer_name: o.customer_name,
          customer_phone: o.customer_phone,
          customer_city: o.customer_city,
          notes: o.notes,
          reserved_warehouse_id: o.reserved_warehouse_id,
          item_count: itemCount,
          created_at: o.created_at,
        };
      });

    res.json(list);
  });

  // Public order verification
  router.get("/api/v1/public/verify-order", (req, res) => {
    const cleanRef = String(req.query.ref ?? "").trim();
    if (cleanRef.length < 2) {
      throw new HttpError(400, "Order reference is required");
    }

    const upperRef = cleanRef.toUpperCase();
    const candidates = Array.from(db.orders.values())
      .filter((o) => {
        const t = db.tenants.get(o.tenant_id);
        return t?.is_active && (o.order_number.toUpperCase() === upperRef || o.id === cleanRef);
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at));

    const order = candidates[0];
    if (!order) throw new HttpError(404, "Order reference not found");

    const tenant = db.tenants.get(order.tenant_id)!;
    const branding = db.branding.get(tenant.id);
    const items = Array.from(db.orderItems.values()).filter((i) => i.order_id === order.id);
    const totalQty = items.reduce((acc, i) => acc + i.quantity, 0);
    const wh = order.reserved_warehouse_id ? db.warehouses.get(order.reserved_warehouse_id) : undefined;

    res.json({
      verified: true,
      order_id: order.id,
      order_number: order.order_number,
      tenant_slug: tenant.slug,
      tenant_name: branding?.brand_name_ar ?? tenant.name,
      status: order.status,
      currency: order.currency,
      total_amount: formatMoney(order.total_amount),
      item_count: items.length,
      total_quantity: formatQty(totalQty),
      reserved_warehouse_code: wh?.code ?? null,
      created_at: order.created_at,
    });
  });

  // Order detail
  router.get("/api/v1/orders/:orderId", (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const tenant = findTenantBySlug(tenantSlug, true);
    const order = db.orders.get(String(req.params.orderId));
    if (!tenant || !order || order.tenant_id !== tenant.id) {
      throw new HttpError(404, "Order not found for tenant");
    }

    const wh = order.reserved_warehouse_id ? db.warehouses.get(order.reserved_warehouse_id) : undefined;
    const items = Array.from(db.orderItems.values())
      .filter((i) => i.order_id === order.id)
      .map((i) => {
        const p = db.parts.get(i.part_id);
        return {
          id: i.id,
          part_id: i.part_id,
          sku: p?.sku ?? "",
          oem_part_number: p?.oem_part_number ?? "",
          part_name: p?.name ?? "",
          unit_label: p?.unit_label ?? "piece",
          image_url: p?.image_url ?? null,
          quantity: formatQty(i.quantity),
          unit_price: formatMoney(i.unit_price),
          line_total: formatMoney(i.line_total),
        };
      })
      .sort((a, b) => a.sku.localeCompare(b.sku) || a.id.localeCompare(b.id));

    res.json({
      id: order.id,
      tenant_slug: tenant.slug,
      order_number: order.order_number,
      status: order.status,
      currency: order.currency,
      total_amount: formatMoney(order.total_amount),
      customer_name: order.customer_name,
      customer_phone: order.customer_phone,
      customer_city: order.customer_city,
      notes: order.notes,
      reserved_warehouse_id: order.reserved_warehouse_id,
      reserved_warehouse_code: wh?.code ?? null,
      item_count: items.length,
      created_at: order.created_at,
      items,
    });
  });

  // Create order
  router.post("/api/v1/orders", (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const tenant = findTenantBySlug(tenantSlug, true);
    if (!tenant) throw new HttpError(404, "Tenant not found");

    const body = req.body ?? {};
    const currency = validateCurrency(body.currency, tenant.default_currency || "YER");

    let reservedWhId: string | null = null;
    if (body.reserved_warehouse_id) {
      const wid = String(body.reserved_warehouse_id).trim();
      const wh = db.warehouses.get(wid);
      if (!wh || wh.tenant_id !== tenant.id || !wh.is_active) {
        throw new HttpError(400, "Warehouse not found for tenant");
      }
      reservedWhId = wh.id;
    }

    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (rawItems.length === 0) {
      throw new HttpError(400, "Order must contain at least one item");
    }

    const mergedQuantities = new Map<string, number>();
    for (const line of rawItems) {
      const pid = String(line?.part_id ?? "").trim();
      const qty = roundQty(parseFiniteNumber(line?.quantity, "quantity"));
      if (!pid || qty <= 0) throw new HttpError(400, "Invalid order line item");
      const nextQty = roundQty((mergedQuantities.get(pid) ?? 0) + qty);
      if (nextQty > MAX_ORDER_QTY) {
        throw new HttpError(400, "Line item quantity exceeds maximum supported quantity");
      }
      mergedQuantities.set(pid, nextQty);
    }

    let computedTotal = 0;
    const lineRecords: Array<{ part_id: string; qty: number; unit_price: number; line_total: number }> =
      [];

    for (const [partId, qty] of mergedQuantities.entries()) {
      const part = db.parts.get(partId);
      if (!part || part.tenant_id !== tenant.id) {
        throw new HttpError(400, `Part ${partId} not found in tenant catalog`);
      }
      const lineTotal = roundMoney(qty * part.unit_price);
      computedTotal = roundMoney(computedTotal + lineTotal);
      if (lineTotal > MAX_MONEY_AMOUNT || computedTotal > MAX_MONEY_AMOUNT) {
        throw new HttpError(400, "Order total exceeds maximum supported amount");
      }
      lineRecords.push({ part_id: part.id, qty, unit_price: part.unit_price, line_total: lineTotal });
    }

    const orderId = crypto.randomUUID();
    const orderNumber = `SP-${crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
    const ts = nowIsoUtc();

    const order = {
      id: orderId,
      tenant_id: tenant.id,
      order_number: orderNumber,
      status: "submitted",
      currency,
      total_amount: computedTotal,
      customer_name: cleanOptionalString(body.customer_name),
      customer_phone: cleanOptionalString(body.customer_phone),
      customer_city: cleanOptionalString(body.customer_city),
      notes: cleanOptionalString(body.notes),
      reserved_warehouse_id: reservedWhId,
      created_at: ts,
    };
    db.orders.set(orderId, order);

    for (const lr of lineRecords) {
      const itemId = crypto.randomUUID();
      db.orderItems.set(itemId, {
        id: itemId,
        order_id: orderId,
        part_id: lr.part_id,
        quantity: lr.qty,
        unit_price: lr.unit_price,
        line_total: lr.line_total,
      });
    }

    res.status(201).json({
      id: order.id,
      tenant_slug: tenant.slug,
      order_number: order.order_number,
      status: order.status,
      currency: order.currency,
      total_amount: formatMoney(order.total_amount),
      customer_name: order.customer_name,
      customer_phone: order.customer_phone,
      customer_city: order.customer_city,
      notes: order.notes,
      reserved_warehouse_id: order.reserved_warehouse_id,
      item_count: lineRecords.length,
      created_at: order.created_at,
    });
  });

  // Transition order status with stock reservation/fulfillment/release
  router.patch("/api/v1/orders/:orderId/status", requireStaff, (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const nextStatus = String(req.body?.status ?? "").trim().toLowerCase();
    if (!ALLOWED_ORDER_STATUSES.has(nextStatus)) {
      throw new HttpError(400, "Invalid order status");
    }

    const tenant = findTenantBySlug(tenantSlug, true);
    const order = db.orders.get(String(req.params.orderId));
    if (!tenant || !order || order.tenant_id !== tenant.id) {
      throw new HttpError(404, "Order not found");
    }

    const prevStatus = order.status;
    if (prevStatus === nextStatus) {
      throw new HttpError(409, `Order is already in '${prevStatus}' status`);
    }
    if (!ALLOWED_ORDER_TRANSITIONS[prevStatus]?.has(nextStatus)) {
      throw new HttpError(
        409,
        `Invalid order status transition from '${prevStatus}' to '${nextStatus}'`
      );
    }

    const items = Array.from(db.orderItems.values())
      .filter((i) => i.order_id === order.id)
      .sort((a, b) => a.part_id.localeCompare(b.part_id) || a.id.localeCompare(b.id));

    const ts = nowIsoUtc();
    const explicitWhId = order.reserved_warehouse_id;
    let reservedWhId = explicitWhId;

    const findStockForWh = (whId: string, partId: string, activeWhOnly: boolean) => {
      const wh = db.warehouses.get(whId);
      if (!wh || (activeWhOnly && !wh.is_active)) return undefined;
      for (const s of db.stock.values()) {
        if (s.tenant_id === tenant.id && s.warehouse_id === whId && s.part_id === partId) {
          return s;
        }
      }
      return undefined;
    };

    if (nextStatus === "confirmed" && (prevStatus === "draft" || prevStatus === "submitted")) {
      // Try finding a single active warehouse covering all items
      let singleWhCandidate = explicitWhId;
      if (!singleWhCandidate && items.length > 0) {
        const activeWhs = Array.from(db.warehouses.values()).filter(
          (w) => w.tenant_id === tenant.id && w.is_active
        );
        const candidates = activeWhs
          .map((w) => {
            let totalAvail = 0;
            for (const item of items) {
              const s = findStockForWh(w.id, item.part_id, true);
              const avail = s ? roundQty(s.qty_on_hand - s.qty_reserved) : 0;
              if (avail < item.quantity) return null;
              totalAvail += avail;
            }
            return { wh: w, totalAvail };
          })
          .filter((x): x is { wh: (typeof activeWhs)[number]; totalAvail: number } => x !== null)
          .sort(
            (a, b) =>
              b.totalAvail - a.totalAvail ||
              a.wh.code.localeCompare(b.wh.code) ||
              a.wh.id.localeCompare(b.wh.id)
          );
        if (candidates[0]) singleWhCandidate = candidates[0].wh.id;
      }

      // First pass: validate stock availability for all items before mutating
      const planned: Array<{ stock: WarehouseStockRecord; qty: number; partId: string }> = [];
      for (const item of items) {
        const qty = roundQty(item.quantity);
        let chosen: WarehouseStockRecord | undefined;
        if (explicitWhId) {
          chosen = findStockForWh(explicitWhId, item.part_id, true);
        } else if (singleWhCandidate) {
          chosen = findStockForWh(singleWhCandidate, item.part_id, true);
        } else {
          const allForPart = Array.from(db.stock.values())
            .filter((s) => {
              if (s.tenant_id !== tenant.id || s.part_id !== item.part_id) return false;
              const wh = db.warehouses.get(s.warehouse_id);
              return Boolean(wh?.is_active);
            })
            .sort((a, b) => {
              const availA = a.qty_on_hand - a.qty_reserved;
              const availB = b.qty_on_hand - b.qty_reserved;
              if (availB !== availA) return availB - availA;
              const codeA = db.warehouses.get(a.warehouse_id)?.code ?? "";
              const codeB = db.warehouses.get(b.warehouse_id)?.code ?? "";
              return codeA.localeCompare(codeB) || a.warehouse_id.localeCompare(b.warehouse_id);
            });
          chosen = allForPart[0];
        }

        if (!chosen || roundQty(chosen.qty_on_hand - chosen.qty_reserved) < qty) {
          throw new HttpError(409, "Insufficient available stock to confirm order");
        }
        planned.push({ stock: chosen, qty, partId: item.part_id });
      }

      // Apply mutations
      for (const p of planned) {
        p.stock.qty_reserved = roundQty(p.stock.qty_reserved + p.qty);
        p.stock.updated_at = ts;
        if (!reservedWhId) reservedWhId = p.stock.warehouse_id;
        db.stockMovements.push({
          id: crypto.randomUUID(),
          tenant_id: tenant.id,
          warehouse_id: p.stock.warehouse_id,
          part_id: p.partId,
          order_id: order.id,
          movement_type: "reserve",
          delta_on_hand: 0,
          delta_reserved: p.qty,
          qty_on_hand_after: p.stock.qty_on_hand,
          qty_reserved_after: p.stock.qty_reserved,
          reason: `order_confirm:${order.order_number}`,
          created_at: ts,
        });
      }
    } else if (nextStatus === "fulfilled" && prevStatus === "confirmed") {
      const planned: Array<{ stock: WarehouseStockRecord; qty: number; partId: string }> = [];
      for (const item of items) {
        const qty = roundQty(item.quantity);
        const lastRes = [...db.stockMovements]
          .reverse()
          .find((m) => m.order_id === order.id && m.part_id === item.part_id && m.movement_type === "reserve");
        const prefWh = lastRes?.warehouse_id ?? reservedWhId;
        const candidates = Array.from(db.stock.values())
          .filter((s) => s.tenant_id === tenant.id && s.part_id === item.part_id)
          .sort((a, b) => {
            const prefA = a.warehouse_id === prefWh ? 0 : 1;
            const prefB = b.warehouse_id === prefWh ? 0 : 1;
            if (prefA !== prefB) return prefA - prefB;
            if (b.qty_on_hand !== a.qty_on_hand) return b.qty_on_hand - a.qty_on_hand;
            const codeA = db.warehouses.get(a.warehouse_id)?.code ?? "";
            const codeB = db.warehouses.get(b.warehouse_id)?.code ?? "";
            return codeA.localeCompare(codeB);
          });
        const chosen = candidates[0];
        if (!chosen || chosen.qty_on_hand < qty) {
          throw new HttpError(409, "Insufficient on-hand stock to fulfill order");
        }
        planned.push({ stock: chosen, qty, partId: item.part_id });
      }

      for (const p of planned) {
        const released = roundQty(Math.min(p.stock.qty_reserved, p.qty));
        p.stock.qty_on_hand = roundQty(p.stock.qty_on_hand - p.qty);
        p.stock.qty_reserved = roundQty(Math.max(0, p.stock.qty_reserved - released));
        p.stock.updated_at = ts;
        if (!reservedWhId) reservedWhId = p.stock.warehouse_id;
        db.stockMovements.push({
          id: crypto.randomUUID(),
          tenant_id: tenant.id,
          warehouse_id: p.stock.warehouse_id,
          part_id: p.partId,
          order_id: order.id,
          movement_type: "fulfill",
          delta_on_hand: -p.qty,
          delta_reserved: -released,
          qty_on_hand_after: p.stock.qty_on_hand,
          qty_reserved_after: p.stock.qty_reserved,
          reason: `order_fulfill:${order.order_number}`,
          created_at: ts,
        });
      }
    } else if (nextStatus === "cancelled" && prevStatus === "confirmed") {
      for (const item of items) {
        const qty = roundQty(item.quantity);
        const lastRes = [...db.stockMovements]
          .reverse()
          .find((m) => m.order_id === order.id && m.part_id === item.part_id && m.movement_type === "reserve");
        const prefWh = lastRes?.warehouse_id ?? reservedWhId;
        const candidates = Array.from(db.stock.values())
          .filter((s) => s.tenant_id === tenant.id && s.part_id === item.part_id)
          .sort((a, b) => {
            const prefA = a.warehouse_id === prefWh ? 0 : 1;
            const prefB = b.warehouse_id === prefWh ? 0 : 1;
            if (prefA !== prefB) return prefA - prefB;
            return b.qty_reserved - a.qty_reserved;
          });
        const chosen = candidates[0];
        if (chosen) {
          const released = roundQty(Math.min(chosen.qty_reserved, qty));
          chosen.qty_reserved = roundQty(Math.max(0, chosen.qty_reserved - released));
          chosen.updated_at = ts;
          db.stockMovements.push({
            id: crypto.randomUUID(),
            tenant_id: tenant.id,
            warehouse_id: chosen.warehouse_id,
            part_id: item.part_id,
            order_id: order.id,
            movement_type: "release",
            delta_on_hand: 0,
            delta_reserved: -released,
            qty_on_hand_after: chosen.qty_on_hand,
            qty_reserved_after: chosen.qty_reserved,
            reason: `order_cancel:${order.order_number}`,
            created_at: ts,
          });
        }
      }
    }

    order.status = nextStatus;
    order.reserved_warehouse_id = reservedWhId;

    res.json({
      id: order.id,
      tenant_slug: tenant.slug,
      order_number: order.order_number,
      status: order.status,
      currency: order.currency,
      total_amount: formatMoney(order.total_amount),
      customer_name: order.customer_name,
      customer_phone: order.customer_phone,
      customer_city: order.customer_city,
      notes: order.notes,
      reserved_warehouse_id: order.reserved_warehouse_id,
    });
  });

  // Order thread messages
  router.get("/api/v1/orders/:orderId/threads", (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const tenant = findTenantBySlug(tenantSlug, false);
    const order = db.orders.get(String(req.params.orderId));
    if (!tenant || !order || order.tenant_id !== tenant.id) {
      res.json([]);
      return;
    }

    const msgs = db.threadMessages
      .filter((m) => m.order_id === order.id)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map((m) => ({
        id: m.id,
        order_id: m.order_id,
        sender_role: m.sender_role,
        body: m.body,
        attachment_url: m.attachment_url,
        created_at: m.created_at,
      }));
    res.json(msgs);
  });

  router.post("/api/v1/orders/:orderId/threads", (req, res) => {
    const tenantSlug = requireTenantSlug(req);
    const tenant = findTenantBySlug(tenantSlug, true);
    const order = db.orders.get(String(req.params.orderId));
    if (!tenant || !order || order.tenant_id !== tenant.id) {
      throw new HttpError(404, "Order not found for tenant");
    }

    const senderRole = String(req.body?.sender_role ?? "buyer");
    if (!["buyer", "staff", "seller"].includes(senderRole)) {
      throw new HttpError(400, "Invalid sender_role");
    }
    const bodyText = String(req.body?.body ?? "").trim();
    if (!bodyText) throw new HttpError(400, "Message body is required");

    const msg = {
      id: crypto.randomUUID(),
      tenant_id: tenant.id,
      order_id: order.id,
      sender_role: senderRole,
      body: bodyText,
      attachment_url: cleanOptionalString(req.body?.attachment_url),
      created_at: nowIsoUtc(),
    };
    db.threadMessages.push(msg);

    res.status(201).json({
      id: msg.id,
      order_id: msg.order_id,
      sender_role: msg.sender_role,
      body: msg.body,
      attachment_url: msg.attachment_url,
      created_at: msg.created_at,
    });
  });

  router.post(
    "/api/v1/orders/:orderId/threads/attachment",
    upload.single("file"),
    (req, res) => {
      const tenantSlug = requireTenantSlug(req);
      const tenant = findTenantBySlug(tenantSlug, true);
      const order = db.orders.get(String(req.params.orderId));
      if (!tenant || !order || order.tenant_id !== tenant.id) {
        throw new HttpError(404, "Order not found");
      }

      const senderRole = String(req.body?.sender_role ?? "buyer");
      if (!["buyer", "staff", "seller"].includes(senderRole)) {
        throw new HttpError(400, "Invalid sender_role");
      }
      if (!req.file?.buffer) {
        throw new HttpError(400, "Attachment image file is required");
      }

      const { contentType, ext } = validateAndDetectImage(req.file.buffer);
      const filename = buildStorageFilename(ext);
      saveMedia(tenant.slug, filename, { buffer: req.file.buffer, contentType, ext });
      const attachmentUrl = `/api/v1/media/${tenant.slug}/${filename}`;

      const bodyText = cleanOptionalString(req.body?.body) ?? "Attached part photo";
      const msg = {
        id: crypto.randomUUID(),
        tenant_id: tenant.id,
        order_id: order.id,
        sender_role: senderRole,
        body: bodyText,
        attachment_url: attachmentUrl,
        created_at: nowIsoUtc(),
      };
      db.threadMessages.push(msg);

      res.status(201).json({
        id: msg.id,
        order_id: msg.order_id,
        sender_role: msg.sender_role,
        body: msg.body,
        attachment_url: msg.attachment_url,
        created_at: msg.created_at,
      });
    }
  );

  return router;
}
