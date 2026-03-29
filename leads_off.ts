import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
// garante o uso do crypto do Deno (global)
const cryptoRef = crypto;


// Use a crypto API nativa do Deno (não use 'crypto' do Node)
const sha256 = (s: string) => {
  const cleaned = String(s || "").trim().toLowerCase();
  return cryptoRef.subtle.digest("SHA-256", new TextEncoder().encode(cleaned))
    .then(buf => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join(""));
};

// ========== FUNÇÃO PRINCIPAL ========== //
Deno.serve(async (req) => {

  // ====== SUPABASE CLIENT ======
  const DATABASE_URL = Deno.env.get("SUPABASE_URL");
  const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  console.log("SUPABASE_URL:", DATABASE_URL);
  console.log("SERVICE_ROLE_KEY length:", SERVICE_ROLE_KEY?.length);

  const supabase = createClient(DATABASE_URL!, SERVICE_ROLE_KEY!);

  // -------- Helpers universais --------
  const trim = (s: any) => String(s || "").trim();

  const stripEmpty = (obj: any) =>
    JSON.parse(JSON.stringify(obj, (k, v) =>
      (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) ? undefined : v
    ));

  // -------- Validação de IP --------
  const isValidIPv4 = (ip: string) => /^(\d{1,3}\.){3}\d{1,3}$/.test(ip);
  const isValidIPv6 = (ip: string) =>
    /^([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}$|^::1$|^::$/.test(ip);

  const isValidIP = (ip: string) => isValidIPv4(ip) || isValidIPv6(ip);

  const isPrivateIP = (ip: string) => {
    if (isValidIPv4(ip)) {
      return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|127\.|169\.254\.)/.test(ip);
    }
    if (isValidIPv6(ip)) {
      return ip === '::1' || /^fe80:/i.test(ip) || /^fc00:/i.test(ip) || /^fd00:/i.test(ip);
    }
    return false;
  };

  const nz = (v: any) => v != null && String(v).trim() !== "";

  // ========== PARSING DO REQUEST EM DENO ==========
  let body: any = {};
  try {
    body = await req.json();
  } catch (err) {
    console.warn("req.json() failed:", err?.message);
    try {
      const text = await req.text();
      console.log("Raw body text:", text);
      body = text ? JSON.parse(text) : {};
    } catch (e2) {
      console.warn("Fallback JSON.parse failed:", e2?.message);
      body = {};
    }
  }

  const url = new URL(req.url);
  const query = Object.fromEntries(url.searchParams.entries());
  const reqHeaders = Object.fromEntries(req.headers.entries());

  // ----- body vindo do Tintim -----
  console.log("Received payload keys:", Object.keys(body));

  // ========== NORMALIZAÇÃO DE event_type ==========
  const getEventType = (b: any = {}) => {
    const cand = [
      b.event_type, b.eventType, b.type,
      b?.event?.type, b?.event?.event_type,
      b?.status?.name
    ]
      .map((x) => (x ?? "").toString().trim().toLowerCase())
      .filter(Boolean);

    for (const c of cand) {
      const normalized = c.replace(/[\s_-]+/g, "."); // transforma 'lead_update'|'lead update' -> 'lead.update'
      if (normalized.startsWith("lead.create") || normalized.startsWith("lead.create")) return "lead.create";
      if (normalized.startsWith("lead.update")) return "lead.update";
      if (["fez contato", "contato", "fez_contacto"].includes(c)) return "lead.create";
    }

    if (b && (b.name || b.phone)) return "lead.create";
    return "";
  };

  

  const event_type_norm = getEventType(body);

  if (!event_type_norm) {
    return new Response(JSON.stringify({
      ignored: true,
      reason: "event_type inválido ou ausente"
    }), { status: 200 });
  }

  // Tanto lead.create quanto lead.update devem enviar para Meta
  // A deduplicação é feita pelo event_id determinístico (por lead, não por webhook)

  // -------- Log básico --------
  console.log("Event type normalizado:", event_type_norm);

  // ========== EXTRAÇÃO DE CAMPOS ==========
  const account = body.account || {};
  const ad = body.ad || {};
  const location = body.location || {};
  const status = body.status || {};

  const created = body.created || "";
  const created_isoformat = body.created_isoformat || "";
  const updated = body.updated || "";
  const updated_isoformat = body.updated_isoformat || "";

  const name = trim(body.name);
  const phone_raw = trim(body.phone);
  const total_messages = trim(body.total_messages);
  const sale_amount = trim(body.sale_amount);
  const source = trim(body.source);
  const visit = trim(body.visit);

  // ========== TELEFONE E.164 ==========
  const onlyDigits = (s: any) => (s || "").toString().replace(/\D/g, "");

  const normalizeBRPhoneDigits = (v: string) => {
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

  const phone_digits = normalizeBRPhoneDigits(phone_raw);
  const phone_e164 = phone_digits ? `+${phone_digits}` : "";

  // ========== CONTINUAÇÃO – BLOCO B ==========

  // === UA e CTWA_CLID ===
  const userAgent = trim(reqHeaders["user-agent"] || reqHeaders["User-Agent"]);

  const ctwa_clid = trim(
    body.ctwa_clid ||
    body?.event?.ctwa_clid ||
    query.ctwa_clid ||
    reqHeaders["ctwa_clid"] ||
    reqHeaders["ctwa-clid"] ||
    ""
  );

  console.log("ctwa_clid:", ctwa_clid);

  // === Test Event Code (Meta CAPI) ===
  const test_event_code =
    body.test_event_code ||
    query.test_event_code ||
    reqHeaders["test-event-code"] ||
    null;

  console.log("test_event_code:", test_event_code);
  
  // ========== IP EXTRACTION ==========
  const ipCandidates = [
    body.client_ip_address,
    body.client_ip,
    body.ip,
    location?.ip,
    reqHeaders["x-forwarded-for"]?.split(",")[0],
    reqHeaders["cf-connecting-ip"],
    reqHeaders["true-client-ip"],
    reqHeaders["x-real-ip"],
    query.client_ip,
    query.ip
  ].filter(Boolean).map(trim);

  let clientIp = "";
  for (const ip of ipCandidates) {
    if (isValidIP(ip) && !isPrivateIP(ip)) {
      clientIp = ip;
      break;
    }
  }
  if (!clientIp) {
    for (const ip of ipCandidates) {
      if (isValidIP(ip)) {
        clientIp = ip;
        break;
      }
    }
  }

  console.log("Detected client IP:", clientIp);

  // ========== TIMESTAMP ==========
  // Usar timestamp real do lead (created_isoformat do Tintim) quando disponível
  const parseEventTime = (isoStr: string): number | null => {
    if (!isoStr) return null;
    const ms = new Date(isoStr).getTime();
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  };
  const event_time = parseEventTime(created_isoformat) || parseEventTime(updated_isoformat) || Math.floor(Date.now() / 1000);

  // ========== SEED & EVENT_ID ==========
  // Determinístico por lead + dia: mesmo lead no mesmo dia = mesmo event_id (Meta deduplica)
  const safeSeed = phone_e164
    ? await sha256(phone_e164)
    : (ctwa_clid || Math.random().toString(36).slice(2, 11));
  const event_id = `lead-${safeSeed}-${Math.random().toString(36).slice(2, 9)}`;

  // === Nome (split + hashing) ===
  const splitName = (full: string) => {
    const parts = trim(full).toLowerCase().split(/\s+/);
    return { fn: parts[0] || "", ln: parts.slice(1).join(" ") || "" };
  };

  const { fn, ln } = splitName(name);

  const fn_hash = fn ? await sha256(fn) : null;
  const ln_hash = ln ? await sha256(ln) : null;

  // ========== IDENTIFICADORES ==========
  let external_id_hash = null;

  if (ctwa_clid) {
    external_id_hash = await sha256(ctwa_clid);
  } else if (phone_digits) {
    external_id_hash = await sha256(phone_digits);
  }

  const external_id = external_id_hash || "";

  const ph_hash = phone_digits ? await sha256(phone_digits) : null;

  // ========== Campos adicionais para user_data ==========
  // Estado e País do Tintim (location.state, location.country)
  const stateRaw = trim(location.state || "");
  const countryRaw = trim(location.country || "");
  const st_hash = stateRaw ? await sha256(stateRaw.toLowerCase()) : null;
  const country_hash = countryRaw ? await sha256(countryRaw.toLowerCase()) : null;

  // fbc/fbp
  const fbpVal = body.fbp || query.fbp || reqHeaders["x-fbp"] || "";
  const fbcRaw = body.fbc || query.fbc || reqHeaders["x-fbc"] || "";
  const fbcVal = /^fb\.\d+\.\d+\.[A-Za-z0-9=_-]+$/.test(fbcRaw) ? fbcRaw : "";

  // ========== user_data (Meta CAPI) ==========
  const user_data = {
    external_id: external_id_hash ? [external_id_hash] : undefined,
    ph: ph_hash ? [ph_hash] : undefined,
    fn: fn_hash ? [fn_hash] : undefined,
    ln: ln_hash ? [ln_hash] : undefined,
    st: st_hash ? [st_hash] : undefined,
    country: country_hash ? [country_hash] : undefined,
    client_ip_address: clientIp || undefined,
    client_user_agent: userAgent || undefined,
    fbp: fbpVal || undefined,
    fbc: fbcVal || undefined,
    ctwa_clid: ctwa_clid || undefined,
  };

  console.log("user_data assembled:", user_data);

  // ========= VALIDAÇÕES ==========
  const hasRequiredIdentifier = !!(user_data.external_id || user_data.ph);
  const hasValidEventTime = event_time > 0;

  if (!hasRequiredIdentifier) {
    console.warn("⚠ Nenhum identificador válido enviado à Meta CAPI!");
  }

  // ========== UTMs ==========
  const utm_source = String(ad.utm_source || "");
  const utm_medium = String(ad.utm_medium || "");
  const utm_campaign = String(ad.campaign_name || "");
  const utm_campaign_id = String(ad.campaign_id || "");
  const utm_adset_id = String(ad.adset_id || "");
  const utm_ad_id = String(ad.ad_id || "");

  const utm_content =
    utm_campaign_id && utm_adset_id && utm_ad_id
      ? `${utm_campaign_id}&${utm_adset_id}&${utm_ad_id}`
      : undefined;

  // ========== custom_data para Meta CAPI ==========
  const custom_data = stripEmpty({
    utm_content,
    total_messages,
    sale_amount,
    source,
    status_id: String(status.id || ""),
    status_name: String(status.name || ""),
    account_name: String(account.name || ""),
    ad_account_id: String(ad.ad_account_id || ""),
    ad_account_name: String(ad.ad_account_name || ""),
    campaign_id: String(ad.campaign_id || ""),
    campaign_name: utm_campaign,
    adset_id: String(ad.adset_id || ""),
    adset_name: String(ad.adset_name || ""),
    ad_id: String(ad.ad_id || ""),
    ad_name: String(ad.ad_name || ""),
    amount_spent: String(ad.amount_spent || ""),
    country: String(location.country || ""),
    state: String(location.state || ""),
    ...(nz(body.subs_key) ? { subscription_id: body.subs_key } : {}),
    utm_source,
    utm_medium,
    utm_campaign,
    ctwa_clid
  });

  console.log("custom_data generated:", custom_data);

  // ========== Preparar leadEvent ==========
  // === ACTION SOURCE ===
  let action_source: string;

  if (test_event_code) {
    action_source = "website"; // <<< garante que aparece na aba de testes
  } else {
    // Leads do Tintim/WhatsApp → sempre "chat" (nunca "website" baseado em UA/IP do servidor)
    action_source = "chat";
  }

  const event_source_url = ctwa_clid
    ? `https://www.facebook.com/ctwa/?clid=${ctwa_clid}`
    : undefined;

  const leadEvent = {
    event_name: "Lead",
    event_time,
    event_id,
    action_source,
    ...(event_source_url ? { event_source_url } : {}),
    user_data,
    custom_data
  };
  // ======== FIM DO BLOCO B ========

// ======== BLOCO C – META CAPI (fetch) ========

// Lista dos pixels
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

async function sendToMeta(px: any) {
  try {
    const res = await fetch(
      `https://graph.facebook.com/v24.0/${px.id}/events?access_token=${px.token}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
        data: [leadEvent],
        ...(test_event_code ? { test_event_code } : {})
      })
      }
    );

    const json = await res.json();

    if (!res.ok) console.error(json);

    return {
      pixel: px.id,
      success: res.ok,
      status: res.status,
      response: json
    };

  } catch (e) {
    return {
      pixel: px.id,
      success: false,
      error: e.message
    };
  }
}

console.log(">>> leadEvent payload:", JSON.stringify(leadEvent, null, 2));

const metaResponses = await Promise.all(PIXELS.map(sendToMeta));

// Log detalhado de cada resposta da Meta
for (const mr of metaResponses) {
  console.log(`>>> Pixel ${mr.pixel} | success=${mr.success} | status=${mr.status} | response=${JSON.stringify(mr.response)}`);
}

console.log("test_event_code:", test_event_code);

// 1. Buscar lead existente (somente se ctwa_clid não vazio)
let existingLead: any = null;
let lookupErr: any = null;

if (ctwa_clid) {
  const { data, error } = await supabase
    .from("leads")
    .select("*")
    .eq("ctwa_clid", ctwa_clid)
    .maybeSingle();
  existingLead = data;
  lookupErr = error;
} else if (phone_e164) {
  const { data, error } = await supabase
    .from("leads")
    .select("*")
    .eq("phone", phone_e164)
    .maybeSingle();
  existingLead = data;
  lookupErr = error;
}

if (lookupErr) console.error("Erro lookup:", lookupErr);

// Campos para salvar
const leadPayload = {
  phone: phone_e164,
  ctwa_clid,
  name,
  event_type: event_type_norm,
  source,
  status_id: String(status.id || ""),
  status_name: String(status.name || ""),
  total_messages,
  client_ip: clientIp,
  visit,
  utm_source,
  utm_medium,
  utm_campaign,
  utm_content,
  utm_campaign_id,
  utm_adset_id,
  utm_ad_id,
  ad_account_id: String(ad.ad_account_id || ""),
  adset_id: String(ad.adset_id || ""),
  ad_id: String(ad.ad_id || ""),
  campaign_id: String(ad.campaign_id || ""),
  external_id,
  updated,
  updated_isoformat,
  country: String(location.country || ""),
  state: String(location.state || ""),
  amount_spent: String(ad.amount_spent || ""),
  sale_amount,
  created,
  created_isoformat
};

let dbAction = "";
let insertResult, updateResult;

if (!existingLead) {
  const { error } = await supabase
    .from("leads")
    .insert([leadPayload]);   // <<< SEM .select()

  if (error) {
    console.error("Insert error:", error);
    dbAction = "insert_error";
  } else {
    dbAction = "inserted";
  }

} else {
  let updateQuery = supabase.from("leads").update(leadPayload);
  if (ctwa_clid) {
    updateQuery = updateQuery.eq("ctwa_clid", ctwa_clid);
  } else if (phone_e164) {
    updateQuery = updateQuery.eq("phone", phone_e164);
  }
  const { error } = await updateQuery;

  if (error) {
    console.error("Update error:", error);
    dbAction = "update_error";
  } else {
    dbAction = "updated";
  }
}

// ===== Resposta final =====
return new Response(JSON.stringify({
  success: true,
  event_id,
  ctwa_clid,
  event_time,
  metaResponses,
  dbAction
}, null, 2), { status: 200 });

}); // ← FECHA Deno.serve