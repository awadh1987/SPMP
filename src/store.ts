import crypto from "node:crypto";

export interface TenantRecord {
  id: string;
  slug: string;
  name: string;
  default_currency: string;
  marketplace_opt_in: boolean;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface TenantBrandingRecord {
  tenant_id: string;
  brand_name_ar: string;
  brand_name_en: string;
  tagline_ar: string | null;
  tagline_en: string | null;
  logo_url: string | null;
  favicon_url: string | null;
  city: string | null;
  phone: string | null;
  whatsapp: string | null;
  brand_color: string | null;
  accent_theme: string;
  plan_tier: string;
  billing_cycle: string;
  billing_status: string;
  payment_method: string;
  subscription_expires_at: string | null;
  updated_at: string;
}

export interface WarehouseRecord {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  city: string | null;
  is_active: boolean;
}

export interface SparePartRecord {
  id: string;
  tenant_id: string;
  sku: string;
  oem_part_number: string;
  brand: string | null;
  name: string;
  vertical: string;
  condition_grade: string;
  unit_label: string;
  currency: string;
  unit_price: number;
  warranty_notes: string | null;
  image_url: string | null;
  is_published: boolean;
  created_at: string;
  updated_at: string;
}

export interface WarehouseStockRecord {
  id: string;
  tenant_id: string;
  warehouse_id: string;
  part_id: string;
  qty_on_hand: number;
  qty_reserved: number;
  updated_at: string;
}

export interface StockMovementRecord {
  id: string;
  tenant_id: string;
  warehouse_id: string;
  part_id: string;
  order_id: string | null;
  movement_type: "adjustment" | "reserve" | "fulfill" | "release";
  delta_on_hand: number;
  delta_reserved: number;
  qty_on_hand_after: number;
  qty_reserved_after: number;
  reason: string;
  created_at: string;
}

export interface CrossReferenceRecord {
  id: string;
  part_id: string;
  reference_number: string;
  source_brand: string | null;
}

export interface FitmentRecord {
  id: string;
  part_id: string;
  make: string | null;
  model: string | null;
  year_from: number | null;
  year_to: number | null;
  equipment_spec: string | null;
}

export interface OrderRecord {
  id: string;
  tenant_id: string;
  order_number: string;
  status: string;
  currency: string;
  total_amount: number;
  customer_name: string | null;
  customer_phone: string | null;
  customer_city: string | null;
  notes: string | null;
  reserved_warehouse_id: string | null;
  created_at: string;
}

export interface OrderItemRecord {
  id: string;
  order_id: string;
  part_id: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}

export interface ThreadMessageRecord {
  id: string;
  tenant_id: string;
  order_id: string;
  sender_role: string;
  body: string;
  attachment_url: string | null;
  created_at: string;
}

export interface SaasPaymentRecord {
  id: string;
  tenant_slug: string;
  plan_tier: string;
  billing_cycle: string;
  amount: number;
  currency: string;
  payment_method: string;
  reference_no: string;
  payer_name: string | null;
  proof_url: string | null;
  status: string;
  notes: string | null;
  reviewed_at: string | null;
  created_at: string;
}

export function nowIsoUtc(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function roundMoney(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

export function roundQty(val: number): number {
  return Math.round((val + Number.EPSILON) * 1000) / 1000;
}

export function formatMoney(val: number): string {
  return roundMoney(val).toFixed(2);
}

export function formatQty(val: number): string {
  return roundQty(val).toFixed(3);
}

export interface InMemoryDb {
  tenants: Map<string, TenantRecord>;
  branding: Map<string, TenantBrandingRecord>; // keyed by tenant_id
  warehouses: Map<string, WarehouseRecord>;
  parts: Map<string, SparePartRecord>;
  stock: Map<string, WarehouseStockRecord>;
  stockMovements: StockMovementRecord[];
  crossRefs: Map<string, CrossReferenceRecord>;
  fitments: Map<string, FitmentRecord>;
  orders: Map<string, OrderRecord>;
  orderItems: Map<string, OrderItemRecord>;
  threadMessages: ThreadMessageRecord[];
  saasPayments: SaasPaymentRecord[];
}

export const db: InMemoryDb = {
  tenants: new Map(),
  branding: new Map(),
  warehouses: new Map(),
  parts: new Map(),
  stock: new Map(),
  stockMovements: [],
  crossRefs: new Map(),
  fitments: new Map(),
  orders: new Map(),
  orderItems: new Map(),
  threadMessages: [],
  saasPayments: [],
};

export function seedDemoData(): void {
  if (db.tenants.size > 0) return;

  const ts = nowIsoUtc();

  const tenantSeed = [
    {
      slug: "sanaa-auto-parts",
      name: "Sanaa Auto & Genuine Parts",
      default_currency: "YER",
      marketplace_opt_in: true,
      branding: {
        brand_name_ar: "مؤسسة صنعاء لقطع الغيار الأصلية",
        brand_name_en: "Sanaa Auto & Genuine Parts",
        tagline_ar: "قطع غيار تويوتا وهيونداي الأصلية والبديلة مع التوصيل السريع",
        tagline_en: "Genuine & aftermarket Toyota and Hyundai parts with fast delivery",
        city: "صنعاء",
        accent_theme: "trading_emerald",
        plan_tier: "pro",
        payment_method: "kuraimi",
      },
    },
    {
      slug: "yemen-power-gen",
      name: "Yemen Industrial & Generator Parts",
      default_currency: "USD",
      marketplace_opt_in: true,
      branding: {
        brand_name_ar: "مؤسسة اليمن للطاقة والمولدات",
        brand_name_en: "Yemen Industrial & Generator Parts",
        tagline_ar: "قطع غيار بيركنز وكاتربيلر وفلاتر المولدات الصناعية",
        tagline_en: "Perkins & Caterpillar genset filters and industrial spare parts",
        city: "صنعاء / عدن",
        accent_theme: "slate_dark",
        plan_tier: "enterprise",
        payment_method: "bank_transfer",
      },
    },
  ];

  const tenantIds = new Map<string, string>();
  for (const t of tenantSeed) {
    const id = crypto.randomUUID();
    tenantIds.set(t.slug, id);
    db.tenants.set(id, {
      id,
      slug: t.slug,
      name: t.name,
      default_currency: t.default_currency,
      marketplace_opt_in: t.marketplace_opt_in,
      is_active: true,
      created_at: ts,
      updated_at: ts,
    });
    db.branding.set(id, {
      tenant_id: id,
      brand_name_ar: t.branding.brand_name_ar,
      brand_name_en: t.branding.brand_name_en,
      tagline_ar: t.branding.tagline_ar,
      tagline_en: t.branding.tagline_en,
      logo_url: null,
      favicon_url: null,
      city: t.branding.city,
      phone: null,
      whatsapp: null,
      brand_color: null,
      accent_theme: t.branding.accent_theme,
      plan_tier: t.branding.plan_tier,
      billing_cycle: "monthly",
      billing_status: "active",
      payment_method: t.branding.payment_method,
      subscription_expires_at: null,
      updated_at: ts,
    });
  }

  const whSeed = [
    { slug: "sanaa-auto-parts", code: "WH-SAN-01", name: "مستودع حدة الرئيسي — صنعاء", city: "صنعاء" },
    { slug: "sanaa-auto-parts", code: "WH-ADE-02", name: "مركز ميناء عدن للمستودعات", city: "عدن" },
    { slug: "yemen-power-gen", code: "WH-GEN-01", name: "ساحة المولدات والمعدات الصناعية", city: "صنعاء" },
  ];

  const whIds = new Map<string, string>();
  for (const w of whSeed) {
    const id = crypto.randomUUID();
    const tid = tenantIds.get(w.slug)!;
    whIds.set(`${w.slug}:${w.code}`, id);
    db.warehouses.set(id, {
      id,
      tenant_id: tid,
      code: w.code,
      name: w.name,
      city: w.city,
      is_active: true,
    });
  }

  const partsSeed = [
    {
      slug: "sanaa-auto-parts",
      sku: "TOY-04465-0K350",
      oem: "04465-0K350",
      brand: "Toyota Genuine",
      name: "طقم فحمات فرامل أمامية — هايلكس / فورتشنر",
      vertical: "auto_vehicle",
      grade: "oem",
      unit: "set",
      currency: "YER",
      price: 42000.0,
      warranty: "Genuine factory spec; inspect rotors on installation",
      wh: "sanaa-auto-parts:WH-SAN-01",
      qty: 45.0,
      cross_refs: [
        { ref: "044650K350", brand: "Toyota" },
        { ref: "GDB3428", brand: "TRW" },
      ],
      fitments: [
        { make: "Toyota", model: "Hilux", year_from: 2016, year_to: 2024, spec: "2.4L / 2.8L GD Engine" },
        { make: "Toyota", model: "Fortuner", year_from: 2016, year_to: 2024, spec: "Front Axle" },
      ],
    },
    {
      slug: "sanaa-auto-parts",
      sku: "HYU-26300-35505",
      oem: "26300-35505",
      brand: "Mann-Filter",
      name: "فلتر زيت محرك خارجي — Spin-On",
      vertical: "auto_vehicle",
      grade: "aftermarket",
      unit: "piece",
      currency: "YER",
      price: 6500.0,
      warranty: "10,000 km or next oil service interval",
      wh: "sanaa-auto-parts:WH-ADE-02",
      qty: 180.0,
      cross_refs: [
        { ref: "W811/80", brand: "MANN" },
        { ref: "2630035505", brand: "Hyundai/Kia" },
      ],
      fitments: [
        { make: "Hyundai", model: "Tucson", year_from: 2015, year_to: 2023, spec: "2.0L Gasoline" },
        { make: "Kia", model: "Sportage", year_from: 2016, year_to: 2023, spec: "2.0L Gasoline" },
      ],
    },
    {
      slug: "yemen-power-gen",
      sku: "PER-26560145",
      oem: "26560145",
      brand: "Perkins",
      name: "مجموعة فلتر فاصل ماء ووقود ديزل — بيركنز",
      vertical: "industrial_generator_machinery",
      grade: "oem",
      unit: "piece",
      currency: "USD",
      price: 28.5,
      warranty: "OEM replacement for standby/prime diesel gensets",
      wh: "yemen-power-gen:WH-GEN-01",
      qty: 64.0,
      cross_refs: [
        { ref: "2656F853", brand: "Perkins" },
        { ref: "32/925915", brand: "JCB" },
      ],
      fitments: [
        { make: "Perkins", model: "1104D-44", year_from: 2012, year_to: 2026, spec: "60 kVA - 100 kVA Diesel Generator" },
        { make: "Perkins", model: "1106D-E66", year_from: 2014, year_to: 2026, spec: "150 kVA - 200 kVA Diesel Generator" },
      ],
    },
    {
      slug: "yemen-power-gen",
      sku: "CAT-352-2714",
      oem: "352-2714",
      brand: "Caterpillar",
      name: "24V Alternator / Charging Assembly (Heavy Duty)",
      vertical: "industrial_generator_machinery",
      grade: "refurbished",
      unit: "piece",
      currency: "USD",
      price: 165.0,
      warranty: "3-month bench-tested replacement warranty",
      wh: "yemen-power-gen:WH-GEN-01",
      qty: 12.0,
      cross_refs: [
        { ref: "3522714", brand: "CAT" },
        { ref: "190-2960", brand: "Caterpillar" },
      ],
      fitments: [
        { make: "Caterpillar", model: "C7.1 / C9", year_from: 2010, year_to: 2026, spec: "مولد صناعي 250 ك.ف.أ وحفارة" },
      ],
    },
  ];

  const firstPartByTenant = new Map<string, { id: string; price: number }>();

  for (const p of partsSeed) {
    const tid = tenantIds.get(p.slug)!;
    const partId = crypto.randomUUID();
    db.parts.set(partId, {
      id: partId,
      tenant_id: tid,
      sku: p.sku,
      oem_part_number: p.oem,
      brand: p.brand,
      name: p.name,
      vertical: p.vertical,
      condition_grade: p.grade,
      unit_label: p.unit,
      currency: p.currency,
      unit_price: p.price,
      warranty_notes: p.warranty,
      image_url: null,
      is_published: true,
      created_at: ts,
      updated_at: ts,
    });

    if (!firstPartByTenant.has(p.slug)) {
      firstPartByTenant.set(p.slug, { id: partId, price: p.price });
    }

    const wid = whIds.get(p.wh)!;
    const sid = crypto.randomUUID();
    db.stock.set(sid, {
      id: sid,
      tenant_id: tid,
      warehouse_id: wid,
      part_id: partId,
      qty_on_hand: p.qty,
      qty_reserved: 0,
      updated_at: ts,
    });

    for (const cr of p.cross_refs) {
      const crId = crypto.randomUUID();
      db.crossRefs.set(crId, {
        id: crId,
        part_id: partId,
        reference_number: cr.ref,
        source_brand: cr.brand,
      });
    }

    for (const f of p.fitments) {
      const fId = crypto.randomUUID();
      db.fitments.set(fId, {
        id: fId,
        part_id: partId,
        make: f.make,
        model: f.model,
        year_from: f.year_from,
        year_to: f.year_to,
        equipment_spec: f.spec,
      });
    }
  }

  const sampleOrders = [
    {
      slug: "sanaa-auto-parts",
      order_number: "ORD-AUTO-1001",
      currency: "YER",
      qty: 2,
      msg: "Please confirm Hilux front pad availability in Sanaa.",
    },
    {
      slug: "yemen-power-gen",
      order_number: "ORD-GEN-2001",
      currency: "USD",
      qty: 3,
      msg: "Need fuel separator filters dispatched for 100 kVA genset service.",
    },
  ];

  for (const so of sampleOrders) {
    const tid = tenantIds.get(so.slug)!;
    const firstPart = firstPartByTenant.get(so.slug)!;
    const oid = crypto.randomUUID();
    const lineTotal = roundMoney(so.qty * firstPart.price);
    db.orders.set(oid, {
      id: oid,
      tenant_id: tid,
      order_number: so.order_number,
      status: "submitted",
      currency: so.currency,
      total_amount: lineTotal,
      customer_name: null,
      customer_phone: null,
      customer_city: null,
      notes: null,
      reserved_warehouse_id: null,
      created_at: ts,
    });
    const itemId = crypto.randomUUID();
    db.orderItems.set(itemId, {
      id: itemId,
      order_id: oid,
      part_id: firstPart.id,
      quantity: so.qty,
      unit_price: firstPart.price,
      line_total: lineTotal,
    });
    db.threadMessages.push({
      id: crypto.randomUUID(),
      tenant_id: tid,
      order_id: oid,
      sender_role: "buyer",
      body: so.msg,
      attachment_url: null,
      created_at: ts,
    });
  }
}
