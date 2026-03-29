 // ========== PARTE 1 ==========
// Imports & supabase client
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// Env vars (defina SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY na UI)
const DATABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!DATABASE_URL || !SERVICE_ROLE_KEY) console.warn("Missing SUPABASE env vars");

// Supabase client (usado em Partes seguintes)
const supabase = createClient(DATABASE_URL!, SERVICE_ROLE_KEY!);

// sha256 helper (Deno Web Crypto) -> hex
const sha256 = async (s: string) => {
  const cleaned = String(s || "").trim().toLowerCase();
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(cleaned));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
};

// Deno serve entrypoint (as três partes compõem o body desta função)
Deno.serve(async (req) => {
  try {
    // ---- Helpers ----
    const trim = (v: any) => (v === undefined || v === null) ? "" : String(v).trim();
    const nz = (v: any) => v !== undefined && v !== null && String(v).trim() !== "";
    const stripEmpty = (obj: any) =>
      JSON.parse(JSON.stringify(obj, (k, v) =>
        (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) ? undefined : v
      ));

    // IP validators
    const isValidIPv4 = (ip: string) => /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split(".").every(n => +n >= 0 && +n <= 255);
    const isValidIPv6 = (ip: string) => /^([0-9a-fA-F]{1,4}:){1,7}[0-9a-fA-F]{1,4}$/.test(ip) || ip === '::1' || ip === '::';
    const isValidIP = (ip: string) => !!ip && (isValidIPv4(ip) || isValidIPv6(ip));
    const isPrivateIP = (ip: string) => {
      if (!isValidIP(ip)) return false;
      if (isValidIPv4(ip)) return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|127\.|169\.254\.)/.test(ip);
      return ip === '::1' || /^fe80:/i.test(ip) || /^fc00:/i.test(ip) || /^fd00:/i.test(ip);
    };

    // ---- Parse request, headers and query ----
    let rawBody: any = {};
    try { rawBody = await req.json(); } catch (_) {
      try { rawBody = await req.text(); } catch (_) { rawBody = {}; }
    }

    const url = new URL(req.url);
    const query = Object.fromEntries(url.searchParams.entries());
    const reqHeaders = Object.fromEntries(req.headers.entries());

    // Normalize incoming webhook shape (accept multiple wrapper formats)
    let webhookData: any = rawBody ?? {};
    if (typeof webhookData === "string") {
      try { webhookData = JSON.parse(webhookData); } catch {
        try { webhookData = Object.fromEntries(new URLSearchParams(webhookData)); } catch { webhookData = {}; }
      }
    }
    if (webhookData && typeof webhookData === "object") {
      if (typeof webhookData.body === "object" && Object.keys(webhookData.body).length) webhookData = webhookData.body;
      else if (typeof webhookData.event === "object" && !webhookData.email && !webhookData.meta) webhookData = webhookData.event;
      else if (typeof webhookData.data === "object" && !webhookData.email && !webhookData.meta) webhookData = webhookData.data;
    }
    if (!webhookData || typeof webhookData !== "object") webhookData = {};

    // Normalize meta if present (string/array -> object)
    let meta: any = webhookData.meta ?? {};
    if (typeof meta === "string") {
      try { meta = JSON.parse(meta); } catch { meta = {}; }
    }
    if (Array.isArray(meta)) meta = meta.reduce((acc: any, it: any) => it && typeof it === "object" ? { ...acc, ...it } : acc, {});
    if (!meta || typeof meta !== "object") meta = {};

    // Basic logs
    console.log("Incoming webhook keys:", Object.keys(webhookData || {}));

    // ---- Phone normalization helpers ----
    const onlyDigits = (s: any) => (s || "").toString().replace(/\D/g, "");
    const normalizeBRPhoneDigits = (v: any) => {
      let d = onlyDigits(v);
      if (!d) return "";
      if (d.startsWith("55")) {
        if (d.length === 12) return d.slice(0, 4) + "9" + d.slice(4);
        if (d.length === 13) return d;
        if (d.length === 11) return d.slice(0, 4) + "9" + d.slice(4);
        return d;
      }
      if (d.length === 10) return "55" + d.slice(0, 2) + "9" + d.slice(2);
      if (d.length === 11) return "55" + d;
      return d.startsWith("55") ? d : "55" + d;
    };
    const toE164BR = (v: any) => {
      const d = onlyDigits(v);
      if (!d) return "";
      if (d.startsWith("55")) return "+" + d;
      if (d.length === 11) return "+55" + d;
      return "+" + d;
    };

    // ---- Candidate phone sources (priority order) ----
    const phoneCandidates = [
      meta.utm_content,
      meta.utm_phone,
      meta.utm_telefone,
      webhookData.client_cel,
      webhookData.phone,
      webhookData.client_phone,
      webhookData.telefone,
      webhookData.whatsapp,
      webhookData.msisdn,
      webhookData.customer_phone
    ].filter(Boolean).map(String);

    let phoneRawMatch = ""

    for (const c of phoneCandidates) {
      if (!c) continue;

      // Nunca usar utm_content como telefone no checkout
      if (c === meta.utm_content) continue;

      phoneRawMatch = c;
      break;
    }

    if (!phoneRawMatch && webhookData.phone) phoneRawMatch = webhookData.phone;

    const telefoneDigitsRaw = onlyDigits(phoneRawMatch);
    const telefoneDigits = normalizeBRPhoneDigits(telefoneDigitsRaw); // digits with 55 and 9 when needed (no +)
    const telefoneE164 = toE164BR(telefoneDigits); // +55...

    // ---- UA, ctwa_clid and IP ----
    const userAgent = trim(reqHeaders["user-agent"] || reqHeaders["User-Agent"] || webhookData.user_agent || "");
    const ctwaClid = trim(
      webhookData.ctwa_clid ||
      meta.ctwa_clid ||
      query.ctwa_clid ||
      reqHeaders["ctwa_clid"] ||
      reqHeaders["ctwa-clid"] ||
      ""
    );

    const ipCandidates = [
      webhookData.client_ip,
      webhookData.client_ip_address,
      webhookData.ip,
      webhookData.client_ip_address_v4,
      webhookData.client_ip_v4,
      webhookData.ip_address,
      meta.client_ip,
      reqHeaders["x-forwarded-for"]?.split(",")?.[0],
      reqHeaders["cf-connecting-ip"],
      reqHeaders["true-client-ip"],
      reqHeaders["x-real-ip"],
      query.client_ip,
      query.ip
    ].filter(Boolean).map(String);

    let clientIp = "";
    for (const ip of ipCandidates) {
      if (isValidIP(ip) && !isPrivateIP(ip)) { clientIp = ip; break; }
    }
    if (!clientIp) {
      for (const ip of ipCandidates) {
        if (isValidIP(ip)) { clientIp = ip; break; }
      }
    }

    // ---------- Single lead lookup (no duplicate lookups) ----------
    let leadRow: any = null;
    let leadId: string | null = null;

    try {
      if (telefoneE164) {
        const { data: exact, error: exactErr } = await supabase
          .from("leads")
          .select("*")
          .eq("phone", telefoneE164)
          .maybeSingle();
        if (!exactErr && exact) {
          leadRow = exact;
          leadId = exact.id;
        }
      }

      if (!leadId && telefoneDigits) {
        const pattern = `%${telefoneDigits}%`;
        const { data: rows, error: rowsErr } = await supabase
          .from("leads")
          .select("*")
          .ilike("phone", pattern)
          .limit(1);
        if (!rowsErr && Array.isArray(rows) && rows.length) {
          leadRow = rows[0];
          leadId = rows[0].id;
        }
      }
    } catch (e) {
      console.error("Error querying leads table:", e);
    }

    console.log("telefoneDigits:", telefoneDigits, "telefoneE164:", telefoneE164, "leadId:", leadId);
    if (leadRow) {
      console.log("Lead encontrado no banco:", {
        id: leadRow.id,
        phone: leadRow.phone,
        ctwa_clid: leadRow.ctwa_clid,
        name: leadRow.name,
        utm_source: leadRow.utm_source,
        utm_campaign: leadRow.utm_campaign,
        external_id: leadRow.external_id,
        client_ip: leadRow.client_ip,
        state: leadRow.state,
        country: leadRow.country,
      });
    } else {
      console.warn("Nenhum lead encontrado no banco para este telefone");
    }

    // Keep variables for next parts:
    // webhookData, meta, telefoneDigits, telefoneE164, ctwaClid, userAgent, clientIp, leadId, leadRow
    // ========== END PARTE 1 ==========
// ========== PARTE 2 ==========
// Capturar test_event_code (preferências: body.meta -> query -> header)
const test_event_code =
  webhookData.test_event_code ||
  meta.test_event_code ||
  query.test_event_code ||
  reqHeaders["test-event-code"] ||
  null;

// === Decidir eventos a enviar (preservei a lógica típica, mais robusta que a versão simplificada) ===
const rawStatus = (
  webhookData.status ||
  webhookData.payment_status ||
  webhookData.order_status ||
  webhookData.state ||
  webhookData.trans_status ||
  ""
).toString().toLowerCase();

const statusCode = Number(
  webhookData.trans_status_code ||
  webhookData.status_code ||
  webhookData.statusId ||
  webhookData.status_id ||
  null
);

const hasCheckoutLink = !!(webhookData.checkout_url || webhookData.trans_payment_link_checkout || webhookData.trans_payment_url);

// ===== TIPO DE PAGAMENTO (Braip: trans_payment numérico OU texto) =====
// Braip trans_payment codes: 1=boleto, 2=card/cartão, 3=pix
const paymentTypeRaw = webhookData.payment_method
  || webhookData.payment_method_name
  || webhookData.paymentType
  || webhookData.trans_payment_name
  || webhookData.trans_payment_method
  || webhookData.trans_payment_type
  || webhookData.trans_payment
  || "";

let paymentHint = String(paymentTypeRaw || "").toLowerCase().trim();
const payNum = Number(paymentTypeRaw);

// Mapeia códigos numéricos da Braip
if (Number.isFinite(payNum)) {
  if ([1].includes(payNum)) paymentHint = "boleto";
  else if ([2].includes(payNum)) paymentHint = "card";
  else if ([3].includes(payNum)) paymentHint = "pix";
}

// Fallback: detectar pelo link do meio de pagamento
const payUrl = String(webhookData.trans_payment_url || webhookData.checkout_url || "").toLowerCase();
if (!paymentHint || paymentHint === "other" || paymentHint === "") {
  if (/\/pix\b|\bpix\b/.test(payUrl)) paymentHint = "pix";
  else if (/\/boleto\b|\bboleto\b/.test(payUrl)) paymentHint = "boleto";
}

const isPix    = /(^|[^a-z])(pix)([^a-z]|$)/.test(paymentHint);
const isCard   = /(cartao|credito|credit|card|debito|debit|visa|master|amex)/.test(paymentHint) || paymentHint === "card";
const isBoleto = /(boleto|bank.?slip|billet)/.test(paymentHint) || paymentHint === "boleto";

console.log("Payment type:", { paymentTypeRaw, payNum, paymentHint, isPix, isCard, isBoleto });

// ===== DETECÇÃO DE STATUS =====
// Combina trans_status (texto) + trans_status_code (numérico)
// Códigos derivados do workflow original funcional:
//   startedByStatus: texto OU codes [1,2]
//   isApproved:      texto OU codes [2,3,4]
//   (código 2 = tanto "started" quanto "approved" — cobre "Pagamento Aprovado")

const startedByStatus = /(inic|start|init|open|checkout)/.test(rawStatus) || [1, 2].includes(statusCode);
const isPending = /(aguard|pend|await|waiting)/.test(rawStatus);
const isApproved = /(aprov|paid|pago|captur|success|succeed|confirm|completa)/.test(rawStatus) || [2, 3, 4].includes(statusCode);
const isAbandoned =
  !isApproved && (
    /(abandon|abandono|abandoned|checkout[_\s-]?abandon|carrinho[_\s-]?abandon|expired|expirad|timeout|time[_\s-]?out)/
    .test(rawStatus)
    || !!webhookData.abandonment_key
  );
const isStarted = hasCheckoutLink || startedByStatus;

// Log detalhado do status detectado
console.log("Status detection:", {
  rawStatus,
  statusCode,
  isPending,
  isApproved,
  isAbandoned,
  isStarted,
  hasCheckoutLink
});

// ===== EVENTOS A ENVIAR =====
// Lógica espelhada do workflow original funcional:
// - IC: quando isStarted (tem checkout link OU status codes 1,2)
// - AddPaymentInfo: quando isPending E NÃO é boleto
// - Purchase: quando isApproved E é (PIX OU CARD) — boleto NÃO dispara Purchase
// - Abandono: limpa tudo e só envia IC
const eventsToSend = new Set<string>();

// Gatilho extra: checkout_url + telefone presente = IC
const hasUtmPhone = !!(telefoneDigits || ctwaClid);
if (hasCheckoutLink && hasUtmPhone) {
  eventsToSend.add("InitiateCheckout");
}

if (isStarted) eventsToSend.add("InitiateCheckout");

if (isPending && !isBoleto) eventsToSend.add("AddPaymentInfo");

// Purchase só para PIX ou CARD (boleto NÃO dispara Purchase)
if (isApproved && (isPix || isCard)) eventsToSend.add("Purchase");

// Abandono: limpa tudo e só IC
if (isAbandoned) {
  eventsToSend.clear();
  eventsToSend.add("InitiateCheckout");
}

console.log("Events to send:", [...eventsToSend]);

// ===== Value & currency parsing (robusta) =====
const parseMoney = (v: any) => {
  if (v == null) return NaN;
  const s = String(v).trim().replace(/\s+/g, "");
  if (!s) return NaN;
  if (s.includes(",") && s.includes(".")) return Number(s.replace(/\./g, "").replace(",", "."));
  if (s.includes(",")) return Number(s.replace(",", "."));
  return Number(s.replace(/,/g, ""));
};

// Detecta se o payload/URL indica Braip
const providerIsBraip = /braip/i.test(
  String(
    webhookData.checkout_url ||
    webhookData.trans_payment_url ||
    webhookData.trans_payment_link_checkout ||
    webhookData.event_source_url ||
    ""
  )
);

// Chaves que a Braip envia em centavos (inteiro sem separador decimal)
const CENT_KEYS = new Set([
  "trans_total_value", "trans_value", "trans_taxes_value",
  "trans_shipping_value", "trans_discount_value",
  "trans_unit_value", "trans_item_value", "price_in_cents", "amount_in_cents"
]);

// Converte valores monetários com heurística de centavos
// Se tiver separador decimal → usa parseMoney
// Se vier só dígitos: se for chave conhecida OU Braip + número > 999 → divide por 100
const toMoney = (raw: any, key?: string) => {
  const s = String(raw ?? "").trim();
  if (!s) return NaN;
  if (s.includes(",") || s.includes(".")) return parseMoney(s);
  const n = Number(s.replace(/\D/g, ""));
  if (!Number.isFinite(n)) return NaN;
  if (CENT_KEYS.has(String(key)) || (providerIsBraip && n > 999)) {
    return n / 100;
  }
  return n;
};

// Valor da compra: prioridade trans_total_value (total com juros) > trans_value > outros
const rawValueCandidate = webhookData.trans_total_value ?? webhookData.trans_value
  ?? webhookData.sale_amount ?? webhookData.value ?? webhookData.amount ?? webhookData.total;
const rawValueKey = webhookData.trans_total_value != null ? "trans_total_value"
  : webhookData.trans_value != null ? "trans_value" : "sale_amount";

let value = toMoney(rawValueCandidate, rawValueKey);
if (!Number.isFinite(value)) value = 0;

console.log("Value parsed:", { rawValueCandidate, rawValueKey, providerIsBraip, value });
const currency = (webhookData.currency || webhookData.moeda || "BRL").toString().toUpperCase();

// ===== Content / product mapping =====
const productId =
  webhookData.product_id ||
  webhookData.trans_product_id ||
  webhookData.sku ||
  webhookData.offer_id ||
  null;

const contentName =
  webhookData.product_name ||
  webhookData.trans_product_name ||
  webhookData.name ||
  null;

const quantity = Number(webhookData.quantity || webhookData.qty || webhookData.trans_quantity) || 1;

// ===== Hashing helpers for Meta CAPI =====
const clean = (s: any) => String(s || "").toLowerCase().trim();
const hashStr = async (s: any) => s ? await sha256(clean(s)) : undefined;
const hashDigits = async (s: any) => s ? await sha256(onlyDigits(s)) : undefined;

// ===== Personal identifiers =====
// Braip envia client_name com nome completo (ex: "MALTA CRISTINA DA COSTA NUNES")
const fullClientName = trim(webhookData.client_name || webhookData.name || leadRow?.name || "");
const nameParts = fullClientName.toLowerCase().split(/\s+/).filter(Boolean);
const firstName = webhookData.client_first_name || webhookData.first_name || webhookData.primeiro_nome || nameParts[0] || "";
const lastName = webhookData.client_last_name || webhookData.last_name || (nameParts.length > 1 ? nameParts.slice(1).join(" ") : "");

// Email validator
const isEmail = (e: any) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || "").trim());

// PRIORIDADE: webhook → leadRow.email
let emailRaw =
  webhookData.client_email ||
  webhookData.email ||
  webhookData.customer_email ||
  (leadRow?.email ? String(leadRow.email).trim() : undefined) ||
  null;

if (!isEmail(emailRaw)) emailRaw = null;

const emailHash = emailRaw
  ? await sha256(String(emailRaw).trim().toLowerCase())
  : undefined;

let external_id_hash: string | undefined;
if (ctwaClid) external_id_hash = await sha256(ctwaClid);
else if (leadRow?.ctwa_clid) external_id_hash = await sha256(leadRow.ctwa_clid);
else if (telefoneDigits) external_id_hash = await sha256(telefoneDigits);
else if (leadRow?.external_id) external_id_hash = await sha256(leadRow.external_id);
else if (webhookData.order_id) external_id_hash = await sha256(webhookData.order_id);

//------------------------------------------------------
// ENRICH LEAD DATA (HASH EVERYTHING SENSITIVE)
//------------------------------------------------------

function safe(v: any) {
  return (v === undefined || v === null || String(v).trim() === "")
    ? null
    : String(v).trim();
}

async function hashIf(v: any) {
  const s = safe(v);
  return s ? await sha256(s.toLowerCase()) : undefined;
}

async function hashDigitsIf(v: any) {
  const s = safe(v);
  return s ? await sha256(onlyDigits(s)) : undefined;
}

// -----------------------------------------------
// HASHED LEAD FIELDS
// -----------------------------------------------
let hashed_lead_data: any = {};

if (leadRow) {
  const fieldsToHash = [
    "name",
    "status_name",
    "client_ip",
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_content",
    "utm_campaign_id",
    "utm_adset_id",
    "utm_ad_id",
    "campaign_id",
    "adset_id",
    "ad_id",
    "country",
    "state",
    "source",
    "external_id",
  ];

  for (const f of fieldsToHash) {
    if (leadRow[f]) {
      hashed_lead_data[f] = await hashIf(leadRow[f]);
    }
  }

  // Hash for lead.id
  hashed_lead_data["lead_id"] = await hashIf(leadRow.id);

  // Hash ctwa_clid
  if (leadRow.ctwa_clid) {
    hashed_lead_data["ctwa_clid_hash"] = await hashIf(leadRow.ctwa_clid);
  }
}

//------------------------------------------------------
// USER_DATA + CUSTOM_DATA ENRICHED (COLOQUE NO LUGAR DO BLOCO ATUAL)
//------------------------------------------------------

// helpers já definidos: stripEmpty, sha256, onlyDigits, hashIf, hashDigitsIf, clean

// Garante que leadRow tenha os campos completos (se existir)
const lead = leadRow || {};

// --- hashed identifiers (deterministic) ---
const leadIdHash = lead.id ? await hashIf(lead.id) : undefined;
const ctwaClidHash = lead.ctwa_clid ? await hashIf(lead.ctwa_clid) : undefined;
const phoneHash = telefoneDigits ? await hashDigitsIf(telefoneDigits) : undefined;
const fnHash = firstName ? await hashIf(firstName) : undefined;
const lnHash = lastName ? await hashIf(lastName) : undefined;
const emailHashFinal = emailHash || (webhookData.client_email ? await sha256(String(webhookData.client_email).trim().toLowerCase()) : undefined);

// --- Campos adicionais para user_data (Braip + Lead) ---
// CEP / zip (Braip: client_zip_code)
const zipRaw = trim(webhookData.client_zip_code || webhookData.zip || webhookData.cep || leadRow?.zip || "");
const zipHash = zipRaw ? await sha256(onlyDigits(zipRaw)) : undefined;

// Cidade (Braip: client_address_city, Lead: city)
const cityRaw = trim(webhookData.client_address_city || webhookData.city || leadRow?.city || "");
const ctHash = cityRaw ? await sha256(cityRaw.toLowerCase()) : undefined;

// Estado (Braip: client_address_state, Lead: state)
const stateRaw = trim(webhookData.client_address_state || webhookData.state || leadRow?.state || "");
const stHash = stateRaw ? await sha256(stateRaw.toLowerCase()) : undefined;

// País (Braip: client_address_country, Lead: country)
const countryRaw = trim(webhookData.client_address_country || webhookData.country || leadRow?.country || "");
const countryHash = countryRaw ? await sha256(countryRaw.toLowerCase()) : undefined;

// Data de nascimento (Braip: client_birthday / client_birth_date)
const dobRaw = trim(webhookData.client_birthday || webhookData.client_birth_date || webhookData.birth_date || webhookData.date_of_birth || "");
const dbHash = dobRaw ? await sha256(dobRaw.replace(/\D/g, "")) : undefined;

// fbc/fbp: buscar de várias fontes (webhook, meta, query, headers, leadRow)
const fbpVal = webhookData.fbp || meta.fbp || query.fbp || reqHeaders["x-fbp"] || leadRow?.fbp || "";
const fbcRaw = webhookData.fbc || meta.fbc || query.fbc || reqHeaders["x-fbc"] || leadRow?.fbc || "";
const fbcVal = /^fb\.\d+\.\d+\.[A-Za-z0-9=_-]+$/.test(fbcRaw) ? fbcRaw : "";

// Facebook Login ID (fb_login_id)
const fbLoginId = trim(webhookData.fb_login_id || meta.fb_login_id || leadRow?.fb_login_id || "");

// --- user_data (fields that Meta expects for matching) ---
const user_data = stripEmpty({
  em: emailHashFinal ? [emailHashFinal] : undefined,
  ph: phoneHash ? [phoneHash] : undefined,
  fn: fnHash ? [fnHash] : undefined,
  ln: lnHash ? [lnHash] : undefined,
  external_id: (ctwaClidHash || leadIdHash) ? [(ctwaClidHash || leadIdHash)] : undefined,

  // Geo (hashed)
  zp: zipHash ? [zipHash] : undefined,
  ct: ctHash ? [ctHash] : undefined,
  st: stHash ? [stHash] : undefined,
  country: countryHash ? [countryHash] : undefined,

  // Data de nascimento (hashed)
  db: dbHash ? [dbHash] : undefined,

  // Facebook Login ID
  ...(fbLoginId ? { fb_login_id: fbLoginId } : {}),

  // Somente envie IP se for público validado (fallback: IP do lead/Tintim)
  ...((() => {
    const ip = clientIp || leadRow?.client_ip || "";
    return ip && isValidIP(ip) && !isPrivateIP(ip) ? { client_ip_address: ip } : {};
  })()),

  // Somente envie user-agent se for válido
  ...(userAgent ? { client_user_agent: userAgent } : {}),

  // fbp/fbc
  ...(fbpVal ? { fbp: fbpVal } : {}),
  ...(fbcVal ? { fbc: fbcVal } : {}),

  // ctwa_clid (essencial para atribuição Click-to-WhatsApp)
  // Prioridade: webhook → leadRow (dados do Tintim)
  ...((ctwaClid || leadRow?.ctwa_clid) ? { ctwa_clid: ctwaClid || leadRow?.ctwa_clid } : {})
});

// --- custom_data: incluir TUDO de interesse (não precisa hash aqui,
 // mas não exponha PII; phone pode permanecer em e164 se quiser que apareça) ---
const custom_data = stripEmpty({
  // ---------------------------------------------
  // VALORES PADRÕES DO EVENTO
  // ---------------------------------------------
  value,
  currency,
  quantity,
  content_name: contentName || undefined,
  content_ids: productId ? [String(productId)] : (leadIdHash ? [`lead_${leadIdHash}`] : undefined),

  order_id: webhookData.order_id || webhookData.trans_id || webhookData.transaction_id || undefined,
  // ---------------------------------------------
  // UTMs DO LEAD + DA ORIGEM + DO WEBHOOK
  // ---------------------------------------------
  utm_source: lead.utm_source || meta.utm_source || webhookData.utm_source || undefined,
  utm_medium: lead.utm_medium || meta.utm_medium || webhookData.utm_medium || undefined,
  utm_campaign: lead.utm_campaign || meta.utm_campaign || webhookData.utm_campaign || undefined,

  // reconstrução correta do Pipedream
  utm_content:
    lead.utm_content ||
    meta.utm_content ||
    (
      (lead.utm_campaign_id || lead.utm_adset_id || lead.utm_ad_id) ?
      `${lead.utm_campaign_id || ''}&${lead.utm_adset_id || ''}&${lead.utm_ad_id || ''}` :
      webhookData.utm_content
    ) ||
    undefined,

  utm_term: lead.utm_term || webhookData.utm_term || undefined,

  // IDs de campanha
  utm_campaign_id: lead.utm_campaign_id || meta.utm_campaign_id || webhookData.utm_campaign_id || undefined,
  utm_adset_id: lead.utm_adset_id || meta.utm_adset_id || webhookData.utm_adset_id || undefined,
  utm_ad_id: lead.utm_ad_id || meta.utm_ad_id || webhookData.utm_ad_id || undefined,

  // ---------------------------------------------
  // TRACKING IDS COMPLETOS
  // ---------------------------------------------
  fbclid: webhookData.fbclid || meta.fbclid || undefined,
  fbc: webhookData.fbc || undefined,
  fbp: webhookData.fbp || undefined,

  gclid: webhookData.gclid || meta.gclid || undefined,
  gbraid: webhookData.gbraid || meta.gbraid || undefined,
  wbraid: webhookData.wbraid || meta.wbraid || undefined,
  msclkid: webhookData.msclkid || meta.msclkid || undefined,
  ttclid: webhookData.ttclid || meta.ttclid || undefined,
  ysclid: webhookData.ysclid || meta.ysclid || undefined,

  click_id: webhookData.click_id || undefined,

  // ---------------------------------------------
  // GEO, DEVICE, SOURCE
  // ---------------------------------------------
  country: lead.country || webhookData.country || undefined,
  state: lead.state || webhookData.state || undefined,
  city: webhookData.city || undefined,
  zip: webhookData.zip || webhookData.cep || undefined,

  browser: webhookData.browser || undefined,
  os: webhookData.os || undefined,

  source: lead.source || webhookData.source || undefined,

  // ---------------------------------------------
  // DADOS DE PAGAMENTO
  // ---------------------------------------------
  payment_method:
    webhookData.payment_method ||
    webhookData.payment_method_name ||
    webhookData.paymentType ||
    undefined,

  payment_type: webhookData.payment_type || undefined,
  installments: webhookData.installments || webhookData.trans_installments || undefined,

  is_pix: /pix/i.test(webhookData.payment_method || webhookData.paymentType || ""),
  is_card: /card|credito|credit/i.test(webhookData.payment_method || webhookData.paymentType || ""),
  is_boleto: /boleto|slip|billet/i.test(webhookData.payment_method || webhookData.paymentType || ""),

  sale_amount: webhookData.sale_amount || lead.sale_amount || undefined,
  subtotal: webhookData.subtotal || undefined,
  tax: webhookData.tax || undefined,
  shipping: webhookData.shipping || undefined,
  discount: webhookData.discount || undefined,
  coupon: webhookData.coupon || webhookData.cupom || undefined,

  // ---------------------------------------------
  // MULTI-ITENS (Braip / Payt / CartX / etc)
  // ---------------------------------------------
  num_items: webhookData.num_items || quantity || 1,

  contents: webhookData.items || webhookData.products || webhookData.contents || undefined,

  content_type:
    webhookData.content_type ||
    (Array.isArray(webhookData.items) ? "product" : undefined),

  // ---------------------------------------------
  // CAMPANHA/ADS COMPLETO DO LEAD
  // ---------------------------------------------
  ad_account_id: lead.ad_account_id || undefined,
  ad_account_name: lead.ad_account_name || undefined,
  account_name: lead.account_name || undefined,

  campaign_id: lead.campaign_id || undefined,
  adset_id: lead.adset_id || undefined,
  ad_id: lead.ad_id || undefined,

  campaign_name: lead.campaign_name || undefined,
  adset_name: lead.adset_name || undefined,
  ad_name: lead.ad_name || undefined,

  // ---------------------------------------------
  // STATUS E METADADOS
  // ---------------------------------------------
  status_id: lead.status_id || webhookData.status_id || webhookData.trans_status_code || undefined,
  status_name: lead.status_name || webhookData.status || webhookData.payment_status || undefined,

  created_at_lead: lead.created_at || lead.created_isoformat || undefined,
  updated_at_lead: lead.updated_at || lead.updated_isoformat || undefined,

  lead_id_hash: leadIdHash || undefined,
  ctwa_clid: leadRow?.ctwa_clid || ctwaClid || undefined,
  external_id_hash: lead.external_id ? await hashIf(lead.external_id) : undefined,

  // ---------------------------------------------
  // OPCIONAL – DEBBUGING
  // webhook_original: webhookData  // (recomendado NÃO enviar para a Meta)
});

// ===== baseEvent =====
// Usar timestamp do webhook se recente (< 7 dias), senão usar agora.
// Meta rejeita eventos com mais de 7 dias.
const parseEventTime = (v: any): number | null => {
  if (!v) return null;
  const ms = new Date(String(v)).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};
const MAX_AGE_SECONDS = 6 * 24 * 60 * 60; // 6 dias (margem de segurança)
const nowSec = Math.floor(Date.now() / 1000);
const webhookTime = parseEventTime(webhookData.created_at || webhookData.trans_createdate || webhookData.trans_updatedate || webhookData.trans_date || webhookData.order_date || webhookData.purchase_date || webhookData.trans_payment_date);
const event_time = (webhookTime && (nowSec - webhookTime) < MAX_AGE_SECONDS) ? webhookTime : nowSec;
// event_id determinístico: mesmo webhook → mesmo event_id (permite dedup pela Meta)
const metaPixelEventId = Array.isArray(meta.pixels) && meta.pixels.length > 0 ? meta.pixels[0].event_id : null;
const deterministicSeed = webhookData.event_id
  || webhookData.trans_key
  || webhookData.id_rastreamento
  || webhookData.transaction_id
  || webhookData.order_id
  || webhookData.trans_id
  || metaPixelEventId
  || null;
const base_event_id = deterministicSeed
  ? String(deterministicSeed)
  : `wf-checkout-${await sha256((telefoneDigits || ctwaClid || "") + "-" + rawStatus + "-" + String(value))}`;
const baseEvent = {
  event_time,
  event_id: base_event_id,
  action_source: test_event_code
  ? "website"            // garante que aparece no Test Events
  : (hasCheckoutLink ? "website" : "chat"),
  ...(webhookData.checkout_url || webhookData.product_url
    ? { event_source_url: webhookData.checkout_url || webhookData.product_url }
    : (ctwaClid ? { event_source_url: `https://www.facebook.com/ctwa/?clid=${ctwaClid}` } : {})),
  user_data,
  custom_data
};

// ===== PIXELS list (use your real tokens) =====
const PIXELS = [
  { id: "24335217109424274", token: "EAAVzolHIOXMBPNeF9wj4zZAKvHYQGC3mUq8jHUwFduJgPjeD3P3mmupbla4JxmBE3l96242JUESfX3k0ftGVQ7jX8dtNuVEDHvuU8VFmPetpaaPkrp3pCztxNZA8ST95qfEYktDRsJmcqVgks0Xq2Ah23WsKsPGdtVaDA9V7G8KoKIzBMwGtz6rgsDfgZDZD" },
  { id: "2692556461129757", token: "EAAMvPPHORNUBRMyiFCiCwZCrnAB0ZBZBxBsrZBbA3kfc70eZAxtSlDDlZAjZB9ugDj3wrt8h0BqSHCje7mZCDEfvvBI4ZC7kw4XUwQuyMEHUjUpIGQOZAG4nhyOt1YRMGUsmRCFxWye1zeDtC3E0Li0WeU6cp2RnFV7r3qPgrCPBK9ml40cgQ9HyTlWo52fN9BbQZDZD" },
  { id: "750788654576882", token: "EAAKsyd1A2xUBPEoMCGdomB3gfIc6azLjiJw5XjlPJf3BkSucY1z8J30UEcNirAXnckaXlciZA8PRl6Y4ZCWPZCuqHg2C6mHd0vOViq41CXHLTSSWDb1wvAu2memdxkGhJKWIc4h44ZCCzIrmaEYHIytqEh5ahjQTMCEuh0sNOCwYQafmbC2nmbFOEO1NDgZDZD" },
  { id: "1502977447581281", token: "EAAUCrOZC1uSkBPKEPvT3zQXseLJAjoaIaNPDA2hBwZCuEhwQuCFo58T31sKKuDOBExVvj9BbB2LadeZBEBBOfS4AcuYPBW9hfxVclnS3dFTDrYdushQXNq4D0wbMeZCZBXiZA0HoMrD6TWALnFefuXFFM2G61PsuMNtniQU7ybqEBX0cxGx895hfmpuDEScQJCKAZDZD" },
  { id: "24272539999101399", token: "EAANj5wnRJSYBPNMzlGixewzOXx4cnAcyx8sCPGHdmRGZCwTxhaeJLup5WlrVoZA6idmlnWE9BZCa2zimW2RzdKzW5ndHgsHe6wkYq1gcbkfaZBle07uq43yOZAEnZCkCdsMdjfe0rEV8gGI6VGUIRZB5wwEzOXcj2pRo6BjYtr3PjUazRAG1WSew4dRLdouHiUxEwZDZD" },
  { id: "1226236662636140", token: "EAAKsyd1A2xUBPFxJLYaKgSPNGNmgK96fZBiKSB8QYrYYd5RDDnNX1CyrOMVwKNAt2muylN9sa6E6f4gZBvrBrUdwn2g116hEJSbmmMn2r06ScxQvq0y5BpM8jDDj8SsVlGaB7rE9wIJWleGdvh2NIX6PJCVFx3tO31EzUWEXTY4stvxm33D7SmICXOuwZDZD" },
  { id: "733567292772229", token: "EAAMvPPHORNUBPJBvSKLDkz6ZBFZCZAEEJzRlvvZB6R2bZAZAnaNEmMyLJDP794NOh7X96OM5IGpXyWVs6oSSLdRqXvWgdrZCp6EPbNIuyXUxpLbt2XSZCqLiBXo1yoz3PlrH3qSvEyTikYaKCc76qyVZC0Il3JClb84wE58K5cN8haQ10fc9bdnTsOaZBiEzg35OzqrgZDZD" },
  { id: "1230064125166251", token: "EAAMvPPHORNUBPOpgWLhaADHykaZCN5wqTfPMdNLPrNO1lgxdZCeB6qLquFDzP3cPfDoqDMlugcv5o0gMfyJbOix1dewppz3gmbyVdFkRstf5jYdEZCz17QcrhlNB7yRA7D4o6KhBvMZCfRNR9AZACNK0b1dnz27hgyCx3ZBgxVJ63hHGIUym7T6oj4oD8ZC7QcfigZDZD" },
  { id: "520511647791956", token: "EAAKsyd1A2xUBPPaZCbaHObJuV01ZA9QF0EyZAMpfPcja3xLOpFOnNLKWv1eygRG5r3YqEmIne9GpCKl4lX4lEw35htQtdRmfsZCjaUldnSwyZAHlTUTlDQuQPr4dsx2KD88TkLRVoHtvWBbdnp9eEEAOYXSWsefMq86Ao19H3WvR9qrcB3lcaL3nD1bg1BgZDZD" },
  { id: "817921836771558", token: "EAAMvPPHORNUBPE5RRR46YURyCqbLH8PJln56ZCoLAgJ5t3Kxs2Ny7cq5lPhisNZBs4GLq3p79w8rKfroyqmBmYCpZBCsDOZB4O7KUMsznu1rH1ZCDTGXZBPAZB4AKEaAlZB7SPFh52a3YiUos9vloyHC8tlc2E7K5smVLmUbtRQkp2SejW2llVxpNOEVZCJK9U0xGSwZDZD" }
];

// ===== sendToMeta (includes test_event_code when present) =====
async function sendToMeta(pixel: any, eventName: string) {
  // Quando test_event_code presente, sufixo aleatório no event_id
  // para evitar dedup da própria Meta (48h window)
  const eventId = test_event_code
    ? `${baseEvent.event_id}:${eventName}:test-${Math.random().toString(36).slice(2, 9)}`
    : `${baseEvent.event_id}:${eventName}`;
  const payload = {
    data: [
      {
        ...baseEvent,
        event_name: eventName,
        event_id: eventId
      }
    ],
    ...(test_event_code ? { test_event_code } : {})
  };

  try {
    const res = await fetch(`https://graph.facebook.com/v24.0/${pixel.id}/events?access_token=${pixel.token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const json = await res.json().catch(() => ({}));
    return {
      pixel_id: pixel.id,
      event_name: eventName,
      status_code: res.status,
      success: res.ok,
      response: json,
      payload_sent: payload
    };
  } catch (e) {
    return {
      pixel_id: pixel.id,
      event_name: eventName,
      status_code: 0,
      success: false,
      error_message: e?.message || String(e),
      payload_sent: payload
    };
  }
}

// ===== Deduplicação: pular se test_event_code presente (permite re-testar livremente) =====
const eventsToSendFiltered = new Set<string>();
if (test_event_code) {
  console.log("test_event_code presente, pulando deduplicação.");
  for (const ev of eventsToSend) eventsToSendFiltered.add(ev);
} else {
  for (const ev of eventsToSend) {
    const dedupId = `${base_event_id}:${ev}`;
    const { data: existing } = await supabase
      .from("eventos")
      .select("id")
      .eq("event_id", dedupId)
      .eq("status", "success")
      .limit(1);

    if (existing && existing.length > 0) {
      console.log(`Evento ${dedupId} já enviado anteriormente, ignorando.`);
    } else {
      eventsToSendFiltered.add(ev);
    }
  }
}

// ===== send events to all pixels (somente eventos não duplicados) =====
const eventResults: any[] = [];
for (const ev of eventsToSendFiltered) {
  for (const px of PIXELS) {
    const r = await sendToMeta(px, ev);
    eventResults.push(r);
  }
}

// ========== END PARTE 2 ==========
// ========== PARTE 3 CORRIGIDA ==========
// Save each event result into `eventos` table and return response

const savedEvents: any[] = [];

for (const er of eventResults) {
  const {
    pixel_id,
    event_name,
    status_code,
    success,
    response,
    payload_sent,
    error_message
  } = er;

  const event_id_computed =
    payload_sent?.data?.[0]?.event_id ||
    baseEvent.event_id;

  // ========= AJUSTE PARA SCHEMA =========
  // success é TEXT na tabela → converter para "true"/"false"
  const successText = success ? "true" : "false";

  // status_code deve ser numeric → enviar Number()
  const statusCodeNumeric = Number(status_code) || 0;

  // timestamp = new Date(), col é "timestamp"
  const timestampValue = new Date().toISOString();

  // Inserção corrigida
  const { data: inserted, error: insertErr } = await supabase
    .from("eventos")
    .insert([{
      event_name,
      event_id: event_id_computed,
      pixel_id,
      value,
      currency,
      lead_id: leadId || null,
      payload_raw: payload_sent,        // jsonb OK
      timestamp: timestampValue,
      status: success ? "success" : "error",
      phone: telefoneE164,
      success: successText,             // TEXT
      status_code: statusCodeNumeric,   // NUMERIC
      error_message: success ? null : (error_message || JSON.stringify(response || {}).slice(0, 200))
    }]);

  if (insertErr) {
    console.error("Insert event error:", insertErr);
    savedEvents.push({ pixel_id, event_name, inserted: false, error: insertErr });
  } else {
    savedEvents.push({ pixel_id, event_name, inserted: true });
  }
}

// Final response
return new Response(JSON.stringify({
  ok: true,
  received_at: new Date().toISOString(),
  lead_found: !!leadId,
  lead_id: leadId,
  phone: telefoneE164,
  events_detected: Array.from(eventsToSend),
  events_sent: Array.from(eventsToSendFiltered),
  events_deduped: Array.from(eventsToSend).filter(e => !eventsToSendFiltered.has(e)),
  sent_to_pixels: eventResults,
  saved_to_db: savedEvents
}, null, 2), { status: 200 });

} catch (err) {
  console.error("Unhandled error in function:", err);
  return new Response(JSON.stringify({ ok: false, error: String(err) }, null, 2), { status: 500 });
}
}); // end Deno.serve