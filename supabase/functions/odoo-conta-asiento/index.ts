import "jsr:@supabase/functions-js/edge-runtime.d.ts";
// ====== odoo-conta-asiento v2 — asientos contables de lote FIJO (Rosaint, company 2) ======
// Solo hace operaciones predefinidas y aprobadas por Dirección; nada genérico.
// Entra únicamente con la clave interna (x-cron-key): no se llama desde las pantallas.
// Body: { lote: "<nombre>", paso: "...", dry_run?: true }
//
// Lote "iva_combustible" (aprobado 13-oct-2026): el IVA de 12 tickets de combustible
// ($104.742,11) no se computó en las DDJJ F.2051 de mayo a agosto 2026 (decisión/error del
// contador anterior); se toma en la DDJJ de septiembre.
//   paso "reclasificar" (31/08/2026): IVA crédito fiscal → IVA crédito fiscal a recuperar.
//   paso "recuperar"    (30/09/2026): la vuelta, cuando la contadora confirme que lo computó.
const ODOO_URL = Deno.env.get("ODOO_URL")!;
const ODOO_DB = Deno.env.get("ODOO_DB")!;
const ODOO_LOGIN = Deno.env.get("ODOO_LOGIN")!;
const ODOO_KEY = Deno.env.get("ODOO_KEY")!;
const C = 2;
const CTX = { lang: "es_ES", allowed_company_ids: [C] };
type Rec = Record<string, unknown>;

async function rpc(service: string, method: string, args: unknown[]): Promise<unknown> {
  const res = await fetch(`${ODOO_URL}/jsonrpc`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: { service, method, args }, id: Math.floor(Math.random() * 1e9) }) });
  const j = await res.json();
  if (j.error) throw new Error("Odoo: " + JSON.stringify(j.error?.data?.message || j.error?.message || j.error));
  return j.result;
}
let _uid: number | null = null;
async function uid(): Promise<number> {
  if (_uid) return _uid;
  const u = await rpc("common", "authenticate", [ODOO_DB, ODOO_LOGIN, ODOO_KEY, {}]);
  if (!u || typeof u !== "number") throw new Error("Auth Odoo fallida");
  return (_uid = u);
}
// ── Odoo 19: read_group → formatted_read_group ──────────────────────────────────────
// Cambia el orden de los argumentos, los agregados se piden "campo:sum", no acepta `lazy`
// y los grupos por fecha vuelven como [iso, texto] y sin __range. `agrupar` habla con las
// dos versiones y devuelve siempre el formato de la vieja. Ver odoo-19-renombres-api.
let _serieOdoo: number | null = null;
async function serieOdoo(): Promise<number> {
  if (_serieOdoo === null) {
    try {
      let _od = String(Deno.env.get("ODOO_URL") ?? "");
      while (_od.endsWith("/")) _od = _od.slice(0, -1);
      const r = await fetch(_od + "/jsonrpc", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: { service: "common", method: "version", args: [] }, id: 1 }),
      });
      const j = await r.json();
      const m = String(j?.result?.server_serie ?? "18").match(/\d+/);
      _serieOdoo = m ? Number(m[0]) : 18;
    } catch { _serieOdoo = 18; }
  }
  return _serieOdoo;
}
// deno-lint-ignore no-explicit-any
type ExecOdoo = (model: string, method: string, args: unknown[], kw?: Record<string, unknown>) => Promise<any>;
// deno-lint-ignore no-explicit-any
async function agrupar(exec: ExecOdoo, model: string, dom: unknown[], campos: string[], groupby: string[], kw: Record<string, unknown> = {}): Promise<any[]> {
  if (await serieOdoo() < 19) return await exec(model, "read_group", [dom, campos, groupby], { lazy: false, ...kw });
  const agg = [...campos.map((c) => c.includes(":") ? c : c + ":sum"), "__count"];
  // deno-lint-ignore no-explicit-any
  const filas = await exec(model, "formatted_read_group", [dom, groupby, agg], kw) as Record<string, any>[];
  return filas.map((f) => {
    // deno-lint-ignore no-explicit-any
    const o: Record<string, any> = { __count: f.__count ?? 0 };
    for (const g of groupby) {
      const v = f[g];
      if (g.includes(":") && Array.isArray(v)) {
        o[g] = v[1];                                    // el texto, igual que lo devolvía la 18
        const campo = g.split(":")[0];
        // deno-lint-ignore no-explicit-any
        const conds = (((f.__extra_domain as unknown[]) || []).filter((x) => Array.isArray(x) && x[0] === campo)) as any[][];
        o.__range = { ...(o.__range || {}), [g]: { from: conds.find((c) => c[1] === ">=")?.[2], to: conds.find((c) => c[1] === "<")?.[2] } };
      } else o[g] = v;
    }
    for (const a of agg) if (a !== "__count") o[a.slice(0, a.lastIndexOf(":"))] = f[a];
    return o;
  });
}

const ex = async (model: string, method: string, args: unknown[], kw: Rec = {}) =>
  rpc("object", "execute_kw", [ODOO_DB, await uid(), ODOO_KEY, model, method, args, { ...kw, context: { ...CTX, ...((kw.context as Rec) || {}) } }]);

const LOTE = {
  importe: 104742.11,
  cuenta_iva: "1.1.4.04.010",
  cuenta_nueva: { code: "1.1.4.04.060", name: "IVA crédito fiscal a recuperar (no computado)" },
  detalle: "IVA combustible no computado en DDJJ may-ago 2026 (may 28.092,46 · jun 19.214,29 · jul 28.601,27 · ago 28.834,09) — 12 tickets",
  pasos: {
    reclasificar: { fecha: "2026-08-31", ref: "IVA-COMB-NO-COMPUTADO-MAY-AGO", debe: "nueva", haber: "iva" },
    recuperar: { fecha: "2026-09-30", ref: "IVA-COMB-RECUPERADO-SEP", debe: "iva", haber: "nueva" },
  } as Record<string, { fecha: string; ref: string; debe: string; haber: string }>,
};

async function cuenta(code: string): Promise<number | null> {
  const r = await ex("account.account", "search_read", [[["code", "=", code], ["company_ids", "in", [C]]]], { fields: ["id"] }) as Rec[];
  return r.length ? r[0].id as number : null;
}

async function iva_combustible(body: Rec): Promise<Rec> {
  const p = LOTE.pasos[String(body.paso || "")];
  if (!p) return { ok: false, error: "paso desconocido (reclasificar | recuperar)" };
  const dry = !!body.dry_run;
  const log: string[] = [];
  // ya cargado? (idempotente)
  const ya = await ex("account.move", "search_read", [[["ref", "=", p.ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name", "state", "date"] }) as Rec[];
  if (ya.length) return { ok: true, ya_existia: ya };
  const idIva = await cuenta(LOTE.cuenta_iva); if (!idIva) return { ok: false, error: "no encuentro la cuenta " + LOTE.cuenta_iva };
  let idNueva = await cuenta(LOTE.cuenta_nueva.code);
  if (!idNueva) {
    if (body.paso === "recuperar") return { ok: false, error: "la cuenta a recuperar no existe" };
    log.push("crear cuenta " + LOTE.cuenta_nueva.code + " " + LOTE.cuenta_nueva.name);
    if (!dry) idNueva = await ex("account.account", "create", [{ code: LOTE.cuenta_nueva.code, name: LOTE.cuenta_nueva.name, account_type: "asset_current", reconcile: false, company_ids: [[6, 0, [C]]] }]) as number;
  }
  const diario = await ex("account.journal", "search_read", [[["company_id", "=", C], ["type", "=", "general"], ["code", "in", ["MISC", "VARIO", "Vario"]]]], { fields: ["id", "name", "code"] }) as Rec[];
  const diarioG = diario.length ? diario : await ex("account.journal", "search_read", [[["company_id", "=", C], ["type", "=", "general"]]], { fields: ["id", "name", "code"], limit: 1 }) as Rec[];
  if (!diarioG.length) return { ok: false, error: "no hay diario de operaciones varias" };
  const cta = (k: string) => k === "iva" ? idIva : idNueva;
  const linea = (acc: number | null, debit: number, credit: number) => [0, 0, { account_id: acc, name: LOTE.detalle, debit, credit, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }];
  const vals = { move_type: "entry", journal_id: diarioG[0].id, date: p.fecha, ref: p.ref, company_id: C,
    line_ids: [linea(cta(p.debe), LOTE.importe, 0), linea(cta(p.haber), 0, LOTE.importe)] };
  log.push(`asiento ${p.fecha} en ${diarioG[0].name}: Debe ${p.debe === "iva" ? LOTE.cuenta_iva : LOTE.cuenta_nueva.code} / Haber ${p.haber === "iva" ? LOTE.cuenta_iva : LOTE.cuenta_nueva.code} por ${LOTE.importe}`);
  if (dry) return { ok: true, dry_run: true, log };
  const mid = await ex("account.move", "create", [vals]) as number;
  await ex("account.move", "action_post", [[mid]]);
  const m = await ex("account.move", "read", [[mid], ["name", "state", "date", "ref"]]) as Rec[];
  const ls = await ex("account.move.line", "search_read", [[["move_id", "=", mid]]], { fields: ["account_id", "debit", "credit", "tax_line_id"] }) as Rec[];
  return { ok: true, log, asiento: m[0], lineas: ls };
}

// ---------------------------------------------------------------------------------------------
// Lote "combustible_internos" (aprobado 13-oct-2026): los 19 tickets de combustible pasan de
// "renglón gravado + renglón de tributos con IVA 0%" a "un renglón gravado con IVA 21% +
// Impuestos internos (+ Percepción IVA RG 2408 en Pan American)". Total, neto e IVA no cambian
// (verificado contra las DDJJ presentadas); el interno pasa a su casillero del libro de IVA.
//   paso "config": Impuestos internos (149) al 1% (se pisa con el importe real, como las
//                  percepciones) y a la cuenta 5.2.1.01.050 Movilidad y viáticos (opción 2).
//   paso "ticket" {nombre}: corrige UN ticket con controles; si algo no da exacto no lo valida.
type T = { neto: number; iva: number; interno: number; perc: number; total: number };
const TICKETS: Record<string, T> = {
  "TF-A 00024-00073500": { neto: 20330.59, iva: 4269.42, interno: 5399.93, perc: 0, total: 29999.94 },
  "TF-A 00024-00074036": { neto: 20667.82, iva: 4340.24, interno: 4991.92, perc: 0, total: 29999.98 },
  "TF-A 00019-00048466": { neto: 50004.15, iva: 10500.87, interno: 9566.01, perc: 0, total: 70071.03 },
  "FA-A 08888-00049218": { neto: 35296.7, iva: 7412.31, interno: 7291.07, perc: 0, total: 50000.08 },
  "TF-A 00020-00089604": { neto: 34876.12, iva: 7323.99, interno: 7800, perc: 0, total: 50000.11 },
  "TF-A 00020-00090070": { neto: 34876.14, iva: 7323.99, interno: 7799.98, perc: 0, total: 50000.11 },
  "TF-A 00023-00066262": { neto: 64021.35, iva: 13444.48, interno: 14547.07, perc: 0, total: 92012.9 },
  "TF-A 00020-00091140": { neto: 67435.34, iva: 14161.42, interno: 15403.33, perc: 0, total: 97000.09 },
  "TF-A 05422-00001384": { neto: 35320.73, iva: 7417.35, interno: 7261.88, perc: 1059.62, total: 51059.58 },
  "TF-A 00023-00068294": { neto: 20857.48, iva: 4380.07, interno: 4762.51, perc: 0, total: 30000.06 },
  "TF-A 05463-00001745": { neto: 35318.45, iva: 7416.87, interno: 7264.64, perc: 1059.55, total: 51059.51 },
  "TF-A 05422-00001757": { neto: 73501.19, iva: 15435.25, interno: 16084.58, perc: 2205.04, total: 107226.06 },
  "TF-A 05422-00001780": { neto: 27994.83, iva: 5878.91, interno: 6126.23, perc: 839.84, total: 40839.81 },
  "TF-A 00019-00040639": { neto: 34700.5, iva: 7287.11, interno: 8012.37, perc: 0, total: 49999.98 },
  "TF-A 05422-00001992": { neto: 34859.99, iva: 7320.6, interno: 7860.39, perc: 1045.8, total: 51086.78 },
  "FA-A 08318-00054982": { neto: 67833.99, iva: 14245.14, interno: 15922.85, perc: 0, total: 98001.98 },
  "TF-A 00019-00041839": { neto: 34611.19, iva: 7268.35, interno: 8120.56, perc: 0, total: 50000.1 },
  "TF-A 00046-00016396": { neto: 34578.9, iva: 7261.57, interno: 8159.56, perc: 0, total: 50000.03 },
  "TF-A 00019-00042776": { neto: 34621.83, iva: 7270.58, interno: 8107.65, perc: 0, total: 50000.06 },
};
// Tickets nuevos a cargar con el método nuevo (datos del ticket impreso)
type N = { partner: number; alta?: { name: string; vat: string; street?: string; city?: string }; diario: number; tipo_doc: number; numero: string; fecha: string; contable?: string; neto: number; iva: number; interno: number; perc: number; total: number };
const NUEVOS: Record<string, N> = {
  // Monfran 22/09/2026 (no estaba cargado): se imputa en OCTUBRE (septiembre ya presentado). MP 22/09 $50.000 «appypfcomb».
  "TF-A 00019-00043279": { partner: 1491, diario: 33, tipo_doc: 56, numero: "00019-00043279", fecha: "2026-09-22", contable: "2026-10-01", neto: 34605.83, iva: 7267.22, interno: 8126.96, perc: 0, total: 50000.01 },
  // Saby Hermanos 18/10/2026: es FACTURA A electrónica (cód. 001, CAE 86428318132439), no tique. MP 18/10 $117.003,92.
  "FA-A 00021-00172444": { partner: 2319, diario: 33, tipo_doc: 1, numero: "00021-00172444", fecha: "2026-10-18", neto: 82300.52, iva: 17283.11, interno: 17420.29, perc: 0, total: 117003.92 },
  // Servifranck (YPF, Franck, Santa Fe) 18/10/2026 20:23: neto 51.713,89 · IVA 10.859,92 · "10 Impuesto interno" 11.713,57 + "07 IDC" 717,52
  // (otros tributos 12.431,09, todo a internos como el resto) · total 75.004,90. MP 18/10 $75.004,89 «Appypf 00930» + $0,01 en efectivo.
  "TF-A 00007-00089551": { partner: 0, alta: { name: "Servifranck S.R.L.", vat: "30-58941076-5", street: "San Martín 1311", city: "Franck" }, diario: 33, tipo_doc: 56, numero: "00007-00089551", fecha: "2026-10-18", neto: 51713.89, iva: 10859.92, interno: 12431.09, perc: 0, total: 75004.9 },
  // Pan American, foto del 13-oct-2026: neto 35.543,11 · IVA 7.464,05 · "10 Impuesto interno" 6.992,82 · "09 IVA RI" 1.066,29 · total 51.066,27
  "TF-A 05422-00002555": { partner: 892, diario: 33, tipo_doc: 56, numero: "05422-00002555", fecha: "2026-10-01", neto: 35543.11, iva: 7464.05, interno: 6992.82, perc: 1066.29, total: 51066.27 },
};
// Proveedor del ticket: si viene con alta y no existe (por CUIT), se crea como RI.
async function partnerDe(n: N, dry: boolean): Promise<number> {
  if (n.partner) return n.partner;
  if (!n.alta) return 0;
  const ya = await ex("res.partner", "search_read", [[["vat", "in", [n.alta.vat, n.alta.vat.replace(/[^0-9]/g, "")]]]], { fields: ["id"], context: { active_test: false } }) as Rec[];
  if (ya.length) return ya[0].id as number;
  if (dry) return 0;
  // Odoo 19 dejó `is_company` de solo lectura: al crear lo ignora, hay que escribirlo aparte
  const _pid = await ex("res.partner", "create", [{ name: n.alta.name, vat: n.alta.vat, is_company: true, l10n_latam_identification_type_id: 4, l10n_ar_afip_responsibility_type_id: 1, country_id: 10, supplier_rank: 1, street: n.alta.street || false, city: n.alta.city || false }]) as number;
  await ex("res.partner", "write", [[_pid], { is_company: true }]);
  return _pid;
}
const TAX_IVA = 188, TAX_INT = 149, TAX_PERC = 195, PROD_GRAV = 256, CTA_MOVILIDAD = 766;
const r2 = (x: number) => Math.round(x * 100) / 100;
const m2o = (v: unknown) => Array.isArray(v) ? (v as unknown[])[0] as number : null;

async function combustible_internos(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run;
  if (body.paso === "config") {
    const t = (await ex("account.tax", "read", [[TAX_INT], ["amount", "invoice_repartition_line_ids", "refund_repartition_line_ids"]]) as Rec[])[0];
    const repIds = [...(t.invoice_repartition_line_ids as number[]), ...(t.refund_repartition_line_ids as number[])];
    const reps = await ex("account.tax.repartition.line", "read", [repIds, ["repartition_type", "account_id"]]) as Rec[];
    const antes = { amount: t.amount, cuentas: reps.map(r => [r.id, r.repartition_type, r.account_id]) };
    if (dry) return { ok: true, dry_run: true, antes };
    const cmd = (ids: number[]) => reps.filter(r => ids.includes(r.id as number) && r.repartition_type === "tax").map(r => [1, r.id, { account_id: CTA_MOVILIDAD }]);
    await ex("account.tax", "write", [[TAX_INT], { amount: 1, invoice_repartition_line_ids: cmd(t.invoice_repartition_line_ids as number[]), refund_repartition_line_ids: cmd(t.refund_repartition_line_ids as number[]) }]);
    const t2 = (await ex("account.tax", "read", [[TAX_INT], ["amount"]]) as Rec[])[0];
    const reps2 = await ex("account.tax.repartition.line", "read", [repIds, ["repartition_type", "account_id"]]) as Rec[];
    return { ok: true, antes, despues: { amount: t2.amount, cuentas: reps2.map(r => [r.id, r.repartition_type, r.account_id]) } };
  }
  // paso "productos": que la carga nueva salga sola con el método nuevo y no se pueda volver al viejo.
  //   GA06 trae por defecto IVA 21% + Impuestos internos; GA07 (renglón de tributos al 0%) se archiva.
  //   Si alguien cargara el método viejo, el 1% de internos haría que el total no cierre contra el ticket.
  if (body.paso === "productos") {
    const antes = await ex("product.product", "read", [[PROD_GRAV, 388], ["display_name", "supplier_taxes_id", "active"]]) as Rec[];
    if (dry) return { ok: true, dry_run: true, antes };
    await ex("product.template", "write", [[256], { supplier_taxes_id: [[6, 0, [TAX_IVA, TAX_INT]]] }]);
    await ex("product.template", "write", [[388], { active: false }]);
    const despues = await ex("product.product", "read", [[PROD_GRAV, 388], ["display_name", "supplier_taxes_id", "active"]], { context: { active_test: false } }) as Rec[];
    return { ok: true, antes, despues };
  }
  // paso "cargar" {nombre}: carga un ticket NUEVO con el método nuevo, desde la tabla fija NUEVOS (datos
  // tomados del ticket impreso). Controla duplicado, IVA = 21% del neto y total = el del ticket.
  if (body.paso === "cargar") {
    const n = NUEVOS[String(body.nombre || "")];
    if (!n) return { ok: false, error: "ticket fuera de la tabla de nuevos" };
    const pid = await partnerDe(n, dry);
    const dup = pid ? await ex("account.move", "search_read", [[["partner_id", "=", pid], ["name", "ilike", n.numero], ["move_type", "=", "in_invoice"], ["state", "!=", "cancel"]]], { fields: ["name", "state"] }) as Rec[] : [];
    if (dup.length) return { ok: false, error: "ya está cargado", dup };
    if (r2(n.neto * 0.21) !== n.iva || r2(n.neto + n.iva + n.interno + n.perc) !== n.total) return { ok: false, error: "los importes del ticket no cierran", n };
    if (dry) return { ok: true, dry_run: true, a_cargar: n };
    const taxes = [TAX_IVA, TAX_INT, ...(n.perc ? [TAX_PERC] : [])];
    const id = await ex("account.move", "create", [{ move_type: "in_invoice", partner_id: pid, journal_id: n.diario, l10n_latam_document_type_id: n.tipo_doc,
      l10n_latam_document_number: n.numero, invoice_date: n.fecha, date: n.contable || n.fecha, company_id: C,
      invoice_line_ids: [[0, 0, { product_id: PROD_GRAV, name: "[GA06] Combustible – Neto gravado", quantity: 1, price_unit: n.neto, tax_ids: [[6, 0, taxes]] }]] }]) as number;
    const leerN = async () => await ex("account.move.line", "search_read", [[["move_id", "=", id]]], { fields: ["display_type", "tax_line_id", "balance", "debit", "credit"] }) as Rec[];
    let ls = await leerN();
    const cmds: unknown[] = [];
    const li = ls.find(l => m2o(l.tax_line_id) === TAX_INT); if (!li) return { ok: false, error: "Odoo no generó la línea de internos; quedó en BORRADOR", id };
    cmds.push([1, li.id, { balance: n.interno, amount_currency: n.interno }]);
    if (n.perc) { const lp = ls.find(l => m2o(l.tax_line_id) === TAX_PERC); if (!lp) return { ok: false, error: "Odoo no generó la percepción; quedó en BORRADOR", id }; cmds.push([1, lp.id, { balance: n.perc, amount_currency: n.perc }]); }
    const tt = ls.find(l => l.display_type === "payment_term")!;
    cmds.push([1, tt.id, { balance: -n.total, amount_currency: -n.total }]);
    await ex("account.move", "write", [[id], { line_ids: cmds }]);
    ls = await leerN();
    const sum = (tid: number) => r2(ls.filter(l => m2o(l.tax_line_id) === tid).reduce((a, l) => a + (l.balance as number), 0));
    const chk = { iva: sum(TAX_IVA), interno: sum(TAX_INT), perc: sum(TAX_PERC), total: r2(-ls.filter(l => l.display_type === "payment_term").reduce((a, l) => a + (l.balance as number), 0)),
      debe: r2(ls.reduce((a, l) => a + (l.debit as number), 0)), haber: r2(ls.reduce((a, l) => a + (l.credit as number), 0)) };
    if (chk.iva !== n.iva || chk.interno !== n.interno || chk.perc !== n.perc || chk.total !== n.total || chk.debe !== chk.haber) return { ok: false, error: "no cerró exacto; quedó en BORRADOR para revisar", id, chk, n };
    await ex("account.move", "action_post", [[id]]);
    const fin = (await ex("account.move", "read", [[id], ["name", "state", "amount_total", "amount_untaxed", "amount_tax", "payment_state"]]) as Rec[])[0];
    return { ok: fin.state === "posted", chk, comprobante: fin };
  }
  // paso "pagar" {nombre}: registra el pago de un ticket de NUEVOS como los demás tickets de combustible:
  // diario Mercado Pago (42), método Manual, fecha del ticket, por el total, memo = número del comprobante.
  if (body.paso === "pagar") {
    const n = NUEVOS[String(body.nombre || "")];
    if (!n) return { ok: false, error: "ticket fuera de la tabla de nuevos" };
    const mv = await ex("account.move", "search_read", [[["partner_id", "=", await partnerDe(n, true)], ["name", "ilike", n.numero], ["move_type", "=", "in_invoice"], ["state", "=", "posted"]]], { fields: ["id", "name", "amount_total", "amount_residual", "payment_state"] }) as Rec[];
    if (mv.length !== 1) return { ok: false, error: "no encuentro el ticket validado", mv };
    if (mv[0].payment_state !== "not_paid" || mv[0].amount_residual !== n.total) return { ok: false, error: "el ticket ya tiene pagos o no está por el total", ticket: mv[0] };
    if (dry) return { ok: true, dry_run: true, ticket: mv[0], pago: { diario: "Mercado Pago", fecha: n.fecha, importe: n.total } };
    const ctx = { active_model: "account.move", active_ids: [mv[0].id] };
    const wid = await ex("account.payment.register", "create", [{ journal_id: 42, payment_method_line_id: 22, payment_date: n.fecha, amount: n.total, communication: mv[0].name }], { context: ctx }) as number;
    await ex("account.payment.register", "action_create_payments", [[wid]], { context: ctx });
    const fin = (await ex("account.move", "read", [[mv[0].id], ["name", "amount_total", "amount_residual", "payment_state"]]) as Rec[])[0];
    const pagos = await ex("account.payment", "search_read", [[["memo", "=", mv[0].name], ["journal_id", "=", 42]]], { fields: ["name", "date", "amount", "state"] }) as Rec[];
    return { ok: fin.amount_residual === 0, ticket: fin, pagos };
  }
  // paso "ajustar" {id}: corrige un ticket YA cargado (borrador o publicado, de octubre en adelante) con los importes
  // del papel: neto, IVA, internos, percepción y total; opcionalmente el tipo de comprobante. Revincula el pago.
  if (body.paso === "ajustar") {
    const AJ: Record<string, T & { tipo_doc?: number }> = {
      // Pan American 09/10: el ticket separa "10 Impuesto interno" 14.942,95 y "09 IVA RI" (percepción RG 2408) 2.392,61
      "47021": { neto: 79753.75, iva: 16748.29, interno: 14942.95, perc: 2392.61, total: 113837.6 },
      // Saby Hermanos 18/10: Factura A electrónica (cód. 001), total cobrado 117.003,92 (el papel suma 117.003,93: 1 centavo de redondeo en no gravados)
      "47025": { neto: 82300.52, iva: 17283.11, interno: 17420.29, perc: 0, total: 117003.92, tipo_doc: 1 },
      // Pan American 03/11 (cargado a mano el 6-nov): la percepción "09 IVA RI" 2.399,03 quedó sumada a los internos (19.651,90)
      "47055": { neto: 79967.78, iva: 16793.23, interno: 17252.87, perc: 2399.03, total: 116412.91 },
    };
    const id = Number(body.id); const e = AJ[String(id)];
    if (!e) return { ok: false, error: "ticket fuera de la tabla de ajustes" };
    if (r2(e.neto * 0.21) !== e.iva || r2(e.neto + e.iva + e.interno + e.perc) !== e.total) return { ok: false, error: "los importes no cierran", e };
    const mv = (await ex("account.move", "read", [[id], ["name", "state", "date", "invoice_date", "move_type", "partner_id"]]) as Rec[])[0];
    if (!mv || mv.move_type !== "in_invoice" || String(mv.date) < "2026-10-01") return { ok: false, error: "no es un ticket de octubre en adelante", mv };
    const leerA = async () => await ex("account.move.line", "search_read", [[["move_id", "=", id]]], { fields: ["display_type", "tax_ids", "tax_line_id", "balance", "debit", "credit"] }) as Rec[];
    let ls = await leerA();
    const prod = ls.filter(l => l.display_type === "product");
    if (prod.length !== 1) return { ok: false, error: "el ticket tiene más de un renglón", prod };
    const term0 = ls.find(l => l.display_type === "payment_term")!;
    const parc = await ex("account.partial.reconcile", "search_read", [[["credit_move_id", "=", term0.id]]], { fields: ["debit_move_id"] }) as Rec[];
    const contra = parc.map(p => m2o(p.debit_move_id) as number);
    if (dry) return { ok: true, dry_run: true, ticket: mv.name, estado: mv.state, a: e, pagos_a_revincular: contra.length };
    if (contra.length) await ex("account.move.line", "remove_move_reconcile", [[term0.id]]);
    if (mv.state === "posted") await ex("account.move", "button_draft", [[id]]);
    const taxes = [TAX_IVA, TAX_INT, ...(e.perc ? [TAX_PERC] : [])];
    const head: Rec = {}; if (e.tipo_doc) head.l10n_latam_document_type_id = e.tipo_doc;
    if (e.tipo_doc === 1 && String(mv.name).startsWith("TF-A ")) head.name = "FA-A " + String(mv.name).slice(5);
    await ex("account.move", "write", [[id], { ...head, invoice_line_ids: [[1, prod[0].id, { product_id: PROD_GRAV, name: "[GA06] Combustible – Neto gravado", quantity: 1, price_unit: e.neto, discount: 0, tax_ids: [[6, 0, taxes]] }]] }]);
    ls = await leerA();
    const cmds: unknown[] = [];
    const li = ls.find(l => m2o(l.tax_line_id) === TAX_INT); if (!li) return { ok: false, error: "sin línea de internos; quedó en BORRADOR" };
    cmds.push([1, li.id, { balance: e.interno, amount_currency: e.interno }]);
    if (e.perc) { const lp = ls.find(l => m2o(l.tax_line_id) === TAX_PERC); if (!lp) return { ok: false, error: "sin línea de percepción; quedó en BORRADOR" }; cmds.push([1, lp.id, { balance: e.perc, amount_currency: e.perc }]); }
    const t1 = ls.find(l => l.display_type === "payment_term")!;
    cmds.push([1, t1.id, { balance: -e.total, amount_currency: -e.total }]);
    await ex("account.move", "write", [[id], { line_ids: cmds }]);
    ls = await leerA();
    const sum = (tid: number) => r2(ls.filter(l => m2o(l.tax_line_id) === tid).reduce((a, l) => a + (l.balance as number), 0));
    const chk = { iva: sum(TAX_IVA), interno: sum(TAX_INT), perc: sum(TAX_PERC), total: r2(-ls.filter(l => l.display_type === "payment_term").reduce((a, l) => a + (l.balance as number), 0)),
      debe: r2(ls.reduce((a, l) => a + (l.debit as number), 0)), haber: r2(ls.reduce((a, l) => a + (l.credit as number), 0)) };
    if (chk.iva !== e.iva || chk.interno !== e.interno || chk.perc !== e.perc || chk.total !== e.total || chk.debe !== chk.haber) return { ok: false, error: "no cerró exacto; quedó en BORRADOR", chk, e };
    await ex("account.move", "action_post", [[id]]);
    if (contra.length) { const tn = (await leerA()).find(l => l.display_type === "payment_term")!; await ex("account.move.line", "reconcile", [[tn.id, ...contra]]); }
    return { ok: true, chk, ticket: (await ex("account.move", "read", [[id], ["name", "state", "date", "amount_total", "payment_state"]]) as Rec[])[0] };
  }
  if (body.paso !== "ticket") return { ok: false, error: "paso desconocido (config | productos | ticket | cargar | pagar | ajustar)" };
  const nombre = String(body.nombre || ""); const e = TICKETS[nombre];
  if (!e) return { ok: false, error: "ticket fuera del lote: " + nombre };
  const mv = await ex("account.move", "search_read", [[["name", "=", nombre], ["company_id", "=", C], ["move_type", "=", "in_invoice"]]], { fields: ["id", "state", "amount_total", "payment_state"] }) as Rec[];
  if (mv.length !== 1) return { ok: false, error: "no encuentro el ticket" };
  const id = mv[0].id as number;
  const leer = async () => await ex("account.move.line", "search_read", [[["move_id", "=", id]]], { fields: ["display_type", "product_id", "tax_ids", "tax_line_id", "balance", "debit", "credit", "price_unit", "quantity", "account_id"] }) as Rec[];
  const resumen = (ls: Rec[]) => {
    const tl = (tid: number) => r2(ls.filter(l => m2o(l.tax_line_id) === tid).reduce((a, l) => a + (l.balance as number), 0));
    const prod = ls.filter(l => l.display_type === "product");
    return { renglones: prod.length, neto_iva: r2(prod.filter(l => (l.tax_ids as number[]).includes(TAX_IVA)).reduce((a, l) => a + (l.balance as number), 0)),
      iva: tl(TAX_IVA), interno: tl(TAX_INT), perc: tl(TAX_PERC), total: r2(-ls.filter(l => l.display_type === "payment_term").reduce((a, l) => a + (l.balance as number), 0)),
      debe: r2(ls.reduce((a, l) => a + (l.debit as number), 0)), haber: r2(ls.reduce((a, l) => a + (l.credit as number), 0)),
      cuentas_gasto: [...new Set(ls.filter(l => l.display_type === "product" || m2o(l.tax_line_id) === TAX_INT).map(l => (l.account_id as unknown[])[1]))] };
  };
  const ls0 = await leer(); const r0 = resumen(ls0);
  if (r0.renglones === 1 && r0.interno === e.interno && r0.perc === e.perc && r0.total === e.total) return { ok: true, ya_corregido: true, estado: r0 };
  // controles de partida: tiene que estar como lo dejó la carga original
  if (mv[0].state !== "posted" || r0.renglones !== 2 || r0.neto_iva !== e.neto || r0.iva !== e.iva || r0.total !== e.total)
    return { ok: false, error: "el ticket no está como se esperaba; no toco nada", estado: r0, esperado: e };
  const grav = ls0.find(l => l.display_type === "product" && (l.tax_ids as number[]).includes(TAX_IVA))!;
  const trib = ls0.find(l => l.display_type === "product" && !(l.tax_ids as number[]).includes(TAX_IVA))!;
  const term = ls0.find(l => l.display_type === "payment_term")!;
  const parciales = await ex("account.partial.reconcile", "search_read", [[["credit_move_id", "=", term.id]]], { fields: ["debit_move_id", "amount"] }) as Rec[];
  const contrapartes = parciales.map(p => m2o(p.debit_move_id)).filter((x): x is number => !!x);
  const plan = { ticket: nombre, estado_pago: mv[0].payment_state, antes: r0,
    despues_esperado: { renglones: 1, neto_iva: e.neto, iva: e.iva, interno: e.interno, perc: e.perc, total: e.total }, pagos_a_revincular: parciales };
  if (dry) return { ok: true, dry_run: true, plan };
  if ((await ex("account.tax", "read", [[TAX_INT], ["amount"]]) as Rec[])[0].amount !== 1) return { ok: false, error: "falta el paso config (Impuestos internos al 1%)" };

  await ex("account.move", "button_draft", [[id]]);
  const taxes = [TAX_IVA, TAX_INT, ...(e.perc ? [TAX_PERC] : [])];
  await ex("account.move", "write", [[id], { invoice_line_ids: [
    [1, grav.id, { product_id: PROD_GRAV, name: "[GA06] Combustible – Neto gravado", quantity: 1, price_unit: e.neto, discount: 0, tax_ids: [[6, 0, taxes]] }],
    [2, trib.id, false],
  ] }]);
  // pisar los importes calculados al 1% por los del ticket y llevar el total al original
  let ls1 = await leer();
  const linea = (tid: number) => ls1.find(l => m2o(l.tax_line_id) === tid);
  const cmds: unknown[] = [];
  const li = linea(TAX_INT); if (!li) return { ok: false, error: "Odoo no generó la línea de Impuestos internos; el ticket quedó en BORRADOR para revisar", estado: resumen(ls1) };
  cmds.push([1, li.id, { balance: e.interno, amount_currency: e.interno }]);
  if (e.perc) { const lp = linea(TAX_PERC); if (!lp) return { ok: false, error: "Odoo no generó la percepción; el ticket quedó en BORRADOR para revisar", estado: resumen(ls1) }; cmds.push([1, lp.id, { balance: e.perc, amount_currency: e.perc }]); }
  const t1 = ls1.find(l => l.display_type === "payment_term")!;
  cmds.push([1, t1.id, { balance: -e.total, amount_currency: -e.total }]);
  await ex("account.move", "write", [[id], { line_ids: cmds }]);
  ls1 = await leer(); const r1 = resumen(ls1);
  const ok = r1.renglones === 1 && r1.neto_iva === e.neto && r1.iva === e.iva && r1.interno === e.interno && r1.perc === e.perc && r1.total === e.total && r1.debe === r1.haber;
  if (!ok) return { ok: false, error: "los importes no dieron exactos; el ticket quedó en BORRADOR para revisar", estado: r1, esperado: e };
  await ex("account.move", "action_post", [[id]]);
  const ls2 = await leer(); const r2_ = resumen(ls2);
  const termNuevo = ls2.find(l => l.display_type === "payment_term")!;
  if (contrapartes.length) await ex("account.move.line", "reconcile", [[termNuevo.id, ...contrapartes]]);
  const fin = (await ex("account.move", "read", [[id], ["state", "amount_total", "amount_residual", "payment_state"]]) as Rec[])[0];
  return { ok: fin.state === "posted" && fin.amount_residual === 0, ticket: nombre, antes: r0, despues: r2_, estado: fin };
}

// ---------------------------------------------------------------------------------------------
// Lote "compras": facturas de compra que faltaban en Odoo (cruce con Mis Comprobantes de ARCA).
// Tabla FIJA con los datos del comprobante; controla duplicado, IVA = 21% del neto y total exacto;
// pisa los importes de percepción con los del comprobante; valida y registra el pago indicado.
type Compra = { partner: number | { name: string; vat: string }; tipo_doc: number; numero: string; fecha: string; producto: number;
  neto: number; iva: number; otros: { tax: number; importe: number }[]; total: number; pago: { diario: number; fecha: string } };
const COMPRAS: Record<string, Compra> = {
  // dLocal (Pago Nube), sep-2026, PDF 533877.pdf: neto 104.640,20 · IVA 21.974,44 · Perc IIBB CABA 1% 1.046,40 · total 127.661,04
  // Igual que la de agosto (FA-A 00007-00264643): GC03 Comisiones Medios de Pago + Perc IIBB CABA (124), pagada por Mercado Pago.
  "FA-A 00007-00287537": { partner: 975, tipo_doc: 1, numero: "00007-00287537", fecha: "2026-09-30", producto: 0 /* GC03, se busca */,
    neto: 104640.20, iva: 21974.44, otros: [{ tax: 124, importe: 1046.40 }], total: 127661.04, pago: { diario: 42, fecha: "2026-09-30" } },
  // Frances Gustavo César (ferretería), FA-A del 14/09 según ARCA. La B 00005-00000881 y su NC B 00005-00000034 se anulan
  // entre sí y no se cargan. Gastos varios de producción (GP02). Pagada en efectivo.
  "FA-A 00005-00007425": { partner: { name: "Frances Gustavo César", vat: "20-18215120-4" }, tipo_doc: 1, numero: "00005-00007425", fecha: "2026-09-14", producto: 0 /* GP02 */,
    neto: 28889.02, iva: 6066.69, otros: [], total: 34955.71, pago: { diario: 38, fecha: "2026-09-14" } },
};
const PROD_COMPRA: Record<string, string> = { "FA-A 00007-00287537": "GC03", "FA-A 00005-00007425": "GP02" };

async function compras(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const nombre = String(body.nombre || ""); const c = COMPRAS[nombre];
  if (!c) return { ok: false, error: "comprobante fuera de la tabla" };
  if (r2(c.neto * 0.21) !== c.iva || r2(c.neto + c.iva + c.otros.reduce((a, o) => a + o.importe, 0)) !== c.total) return { ok: false, error: "los importes del comprobante no cierran", c };
  const prod = await ex("product.product", "search_read", [[["default_code", "=", PROD_COMPRA[nombre]]]], { fields: ["id", "display_name"] }) as Rec[];
  if (prod.length !== 1) return { ok: false, error: "no encuentro el producto " + PROD_COMPRA[nombre] };
  // proveedor
  let partner: number | null = typeof c.partner === "number" ? c.partner : null;
  if (!partner) {
    const p = c.partner as { name: string; vat: string };
    const ya = await ex("res.partner", "search_read", [[["vat", "in", [p.vat, p.vat.replace(/\D/g, "")]]]], { fields: ["id", "name"], context: { active_test: false } }) as Rec[];
    if (ya.length) partner = ya[0].id as number;
  }
  const dupDom = partner ? [["partner_id", "=", partner], ["name", "ilike", c.numero], ["move_type", "=", "in_invoice"], ["state", "!=", "cancel"]] : null;
  if (dupDom) { const dup = await ex("account.move", "search_read", [dupDom], { fields: ["name", "state"] }) as Rec[]; if (dup.length) return { ok: false, error: "ya está cargado", dup }; }
  if (dry) return { ok: true, dry_run: true, producto: prod[0].display_name, proveedor: partner || ("crear: " + JSON.stringify(c.partner)), c };
  if (!partner) {
    const p = c.partner as { name: string; vat: string };
    partner = await ex("res.partner", "create", [{ name: p.name, vat: p.vat, is_company: false, country_id: 10, l10n_latam_identification_type_id: 4, l10n_ar_afip_responsibility_type_id: 1, supplier_rank: 1 }]) as number;
  }
  const taxes = [TAX_IVA, ...c.otros.map(o => o.tax)];
  const id = await ex("account.move", "create", [{ move_type: "in_invoice", partner_id: partner, journal_id: 33, l10n_latam_document_type_id: c.tipo_doc,
    l10n_latam_document_number: c.numero, invoice_date: c.fecha, date: c.fecha, company_id: C,
    invoice_line_ids: [[0, 0, { product_id: prod[0].id, quantity: 1, price_unit: c.neto, tax_ids: [[6, 0, taxes]] }]] }]) as number;
  const leerC = async () => await ex("account.move.line", "search_read", [[["move_id", "=", id]]], { fields: ["display_type", "tax_line_id", "balance", "debit", "credit"] }) as Rec[];
  let ls = await leerC();
  const cmds: unknown[] = [];
  for (const o of c.otros) { const l = ls.find(x => m2o(x.tax_line_id) === o.tax); if (!l) return { ok: false, error: "Odoo no generó la línea del impuesto " + o.tax + "; quedó en BORRADOR", id }; cmds.push([1, l.id, { balance: o.importe, amount_currency: o.importe }]); }
  const tt = ls.find(l => l.display_type === "payment_term")!;
  cmds.push([1, tt.id, { balance: -c.total, amount_currency: -c.total }]);
  await ex("account.move", "write", [[id], { line_ids: cmds }]);
  ls = await leerC();
  const sum = (tid: number) => r2(ls.filter(l => m2o(l.tax_line_id) === tid).reduce((a, l) => a + (l.balance as number), 0));
  const chk = { iva: sum(TAX_IVA), otros: c.otros.map(o => [o.tax, sum(o.tax)]), total: r2(-ls.filter(l => l.display_type === "payment_term").reduce((a, l) => a + (l.balance as number), 0)),
    debe: r2(ls.reduce((a, l) => a + (l.debit as number), 0)), haber: r2(ls.reduce((a, l) => a + (l.credit as number), 0)) };
  if (chk.iva !== c.iva || chk.total !== c.total || chk.debe !== chk.haber || c.otros.some(o => sum(o.tax) !== o.importe)) return { ok: false, error: "no cerró exacto; quedó en BORRADOR para revisar", id, chk };
  await ex("account.move", "action_post", [[id]]);
  const ctx = { active_model: "account.move", active_ids: [id] };
  const mvn = (await ex("account.move", "read", [[id], ["name"]]) as Rec[])[0];
  const wid = await ex("account.payment.register", "create", [{ journal_id: c.pago.diario, payment_date: c.pago.fecha, amount: c.total, communication: mvn.name }], { context: ctx }) as number;
  await ex("account.payment.register", "action_create_payments", [[wid]], { context: ctx });
  const fin = (await ex("account.move", "read", [[id], ["name", "state", "amount_total", "amount_residual", "payment_state", "partner_id"]]) as Rec[])[0];
  return { ok: fin.state === "posted" && fin.amount_residual === 0, chk, comprobante: fin };
}

// Lote "compras_b": factura B + su nota de crédito B que la anula (como las carga Dirección siempre:
// un renglón con "IVA No Aplica" (178), la NC como reversión de la factura, y las dos conciliadas entre sí).
type ParB = { partner_vat: string; producto: string; fa: { numero: string; fecha: string; total: number }; nc: { numero: string; fecha: string; total: number } };
const COMPRAS_B: Record<string, ParB> = {
  // Frances Gustavo César: FA-B 00005-00000881 y NC-B 00005-00000034 del 14/09 (después hizo la FA-A 00005-00007425). Importes de ARCA.
  "frances_sep": { partner_vat: "20-18215120-4", producto: "GP02", fa: { numero: "00005-00000881", fecha: "2026-09-14", total: 34955.71 }, nc: { numero: "00005-00000034", fecha: "2026-09-14", total: 34955.72 } },
};
// Lote "personales": facturas B de compras del titular. Mismo criterio que FA-B 00003-00004125 (Bertolino):
// producto GN01 "Gastos varios no operativos" (5.9.1.01.010), IVA No Aplica (178), pagada por "Pagos internos" (55).
type Personal = { proveedor: { name: string; vat: string }; numero: string; fecha: string; total: number };
const PERSONALES: Record<string, Personal> = {
  "graells_108173": { proveedor: { name: "Graells Nelson Antonio", vat: "20-05410060-5" }, numero: "00338-00108173", fecha: "2026-09-13", total: 200000 },
  "indumentaria_5810": { proveedor: { name: "Industria Argentina de la Indumentaria S.A.", vat: "30-59990459-6" }, numero: "00065-00005810", fecha: "2026-09-13", total: 87000 },
  "indumentaria_5811": { proveedor: { name: "Industria Argentina de la Indumentaria S.A.", vat: "30-59990459-6" }, numero: "00065-00005811", fecha: "2026-09-13", total: 84000 },
};
async function personales(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const p = PERSONALES[String(body.nombre || "")];
  if (!p) return { ok: false, error: "comprobante fuera de la tabla" };
  const ya = await ex("res.partner", "search_read", [[["vat", "in", [p.proveedor.vat, p.proveedor.vat.replace(/\D/g, "")]]]], { fields: ["id", "name"], context: { active_test: false } }) as Rec[];
  let partner = ya.length ? ya[0].id as number : null;
  if (partner) {
    const dup = await ex("account.move", "search_read", [[["partner_id", "=", partner], ["name", "ilike", p.numero], ["move_type", "=", "in_invoice"], ["state", "!=", "cancel"]]], { fields: ["name"] }) as Rec[];
    if (dup.length) return { ok: false, error: "ya está cargado", dup };
  }
  const prod = await ex("product.product", "search_read", [[["default_code", "=", "GN01"]]], { fields: ["id"] }) as Rec[];
  if (dry) return { ok: true, dry_run: true, proveedor: partner ? ya[0].name : "crear " + p.proveedor.name, p };
  if (!partner) {
    // Odoo 19 dejó `is_company` de solo lectura: al crear lo ignora, hay que escribirlo aparte
    const _esEmp = /S\.A\./.test(p.proveedor.name);
    partner = await ex("res.partner", "create", [{ name: p.proveedor.name, vat: p.proveedor.vat, is_company: _esEmp, country_id: 10, l10n_latam_identification_type_id: 4, l10n_ar_afip_responsibility_type_id: 1, supplier_rank: 1 }]) as number;
    if (_esEmp) await ex("res.partner", "write", [[partner], { is_company: true }]);
  }
  const id = await ex("account.move", "create", [{ move_type: "in_invoice", partner_id: partner, journal_id: 33, l10n_latam_document_type_id: 6, l10n_latam_document_number: p.numero,
    invoice_date: p.fecha, date: p.fecha, company_id: C, invoice_line_ids: [[0, 0, { product_id: prod[0].id, quantity: 1, price_unit: p.total, tax_ids: [[6, 0, [178]]] }]] }]) as number;
  const m = (await ex("account.move", "read", [[id], ["amount_total", "amount_tax"]]) as Rec[])[0];
  if (m.amount_total !== p.total || m.amount_tax !== 0) return { ok: false, error: "no cerró; quedó en BORRADOR", id, m };
  await ex("account.move", "action_post", [[id]]);
  const ctx = { active_model: "account.move", active_ids: [id] };
  const nm = (await ex("account.move", "read", [[id], ["name"]]) as Rec[])[0].name;
  const wid = await ex("account.payment.register", "create", [{ journal_id: 55, payment_date: p.fecha, amount: p.total, communication: nm }], { context: ctx }) as number;
  await ex("account.payment.register", "action_create_payments", [[wid]], { context: ctx });
  return { ok: true, comprobante: (await ex("account.move", "read", [[id], ["name", "state", "amount_total", "amount_residual", "payment_state", "partner_id"]]) as Rec[])[0] };
}

// Lote "tipo_cambio": corrige el TC de una factura en USD al que figura impreso en el comprobante.
// Solo facturas NO pagadas. Controla que el IVA en pesos quede = IVA en USD × TC (lo que informa ARCA).
const TC_FACTURAS: Record<string, { tc: number; neto_usd: number; iva_usd: number; total_usd: number }> = {
  // Invalcos, PDF FAC-A-0004-00002019: "TC: 1.545,00", neto U$s 138,00, IVA U$s 28,98, total U$s 166,98 (Odoo tenía 1.550)
  "FA-A 00004-00002019": { tc: 1545, neto_usd: 138, iva_usd: 28.98, total_usd: 166.98 },
};
async function tipo_cambio(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const nombre = String(body.nombre || ""); const t = TC_FACTURAS[nombre];
  if (!t) return { ok: false, error: "factura fuera de la tabla" };
  const mv = await ex("account.move", "search_read", [[["name", "=", nombre], ["move_type", "=", "in_invoice"], ["company_id", "=", C]]], { fields: ["id", "state", "payment_state", "invoice_currency_rate", "amount_total", "amount_tax", "amount_total_signed"] }) as Rec[];
  if (mv.length !== 1) return { ok: false, error: "no encuentro la factura" };
  const m = mv[0]; const id = m.id as number;
  if (m.payment_state !== "not_paid") return { ok: false, error: "la factura tiene pagos; no la toco", m };
  if (m.amount_total !== t.total_usd || m.amount_tax !== t.iva_usd) return { ok: false, error: "los importes en USD no coinciden con el comprobante", m };
  const esperado = { iva_ars: r2(t.iva_usd * t.tc), total_ars: r2(t.total_usd * t.tc) };
  if (dry) return { ok: true, dry_run: true, tc_actual: r2(1 / (m.invoice_currency_rate as number)), tc_nuevo: t.tc, total_ars_actual: m.amount_total_signed, esperado };
  await ex("account.move", "button_draft", [[id]]);
  await ex("account.move", "write", [[id], { invoice_currency_rate: 1 / t.tc }]);
  const ls = await ex("account.move.line", "search_read", [[["move_id", "=", id]]], { fields: ["display_type", "tax_line_id", "balance", "debit", "credit"] }) as Rec[];
  const iva = r2(ls.filter(l => m2o(l.tax_line_id) === TAX_IVA).reduce((a, l) => a + (l.balance as number), 0));
  const total = r2(-ls.filter(l => l.display_type === "payment_term").reduce((a, l) => a + (l.balance as number), 0));
  const debe = r2(ls.reduce((a, l) => a + (l.debit as number), 0)), haber = r2(ls.reduce((a, l) => a + (l.credit as number), 0));
  if (iva !== esperado.iva_ars || total !== esperado.total_ars || debe !== haber) return { ok: false, error: "no dio exacto; quedó en BORRADOR para revisar", iva, total, debe, haber, esperado };
  await ex("account.move", "action_post", [[id]]);
  const fin = (await ex("account.move", "read", [[id], ["name", "state", "invoice_currency_rate", "amount_total", "amount_total_signed", "payment_state"]]) as Rec[])[0];
  return { ok: fin.state === "posted", iva_ars: iva, total_ars: total, tc: r2(1 / (fin.invoice_currency_rate as number)), comprobante: fin };
}

// Lote "first_label_anulada": FA-A 00004-01962205 (07/09, en borrador) y la NC-A 00004-00170958 que la anula.
// No hay PDF: la factura juntaba las dos compras que después se refacturaron por separado (FA-A 1962909 café +
// FA-A 1962417 jabón, con PDF). Neto 34.810,24 = 24.991,75 + 9.818,48 y total 43.132,52 = 30.943,78 + 12.188,74,
// así que las percepciones son la suma de las dos: CABA 242,05+106,06 · Neuquén 242,05+106,06 · Tucumán 219,66+96,26
// = 1.012,14, exacto contra "Otros tributos" de ARCA. IVA 7.310,14 según ARCA.
const FL = { borrador: 44582, partner_numero_nc: "00004-00170958", fecha: "2026-09-07", neto: 34810.24, iva: 7310.14, total: 43132.52,
  perc: [{ tax: 124, importe: 348.11 }, { tax: 143, importe: 348.11 }, { tax: 138, importe: 315.92 }] };
async function first_label_anulada(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run;
  const m = (await ex("account.move", "read", [[FL.borrador], ["name", "state", "partner_id", "amount_total", "amount_untaxed"]]) as Rec[])[0];
  const leerM = async (id: number) => await ex("account.move.line", "search_read", [[["move_id", "=", id]]], { fields: ["display_type", "tax_line_id", "balance", "debit", "credit"] }) as Rec[];
  const ajustar = async (id: number, signo: number) => {
    const ls = await leerM(id); const cmds: unknown[] = [];
    for (const p of FL.perc) { const l = ls.find(x => m2o(x.tax_line_id) === p.tax); if (!l) throw new Error("falta la línea del impuesto " + p.tax); cmds.push([1, l.id, { balance: signo * p.importe, amount_currency: signo * p.importe }]); }
    const li = ls.find(x => m2o(x.tax_line_id) === TAX_IVA)!; cmds.push([1, li.id, { balance: signo * FL.iva, amount_currency: signo * FL.iva }]);
    const t = ls.find(x => x.display_type === "payment_term")!; cmds.push([1, t.id, { balance: -signo * FL.total, amount_currency: -signo * FL.total }]);
    await ex("account.move", "write", [[id], { line_ids: cmds }]);
    const l2 = await leerM(id);
    const s = (tid: number) => r2(Math.abs(l2.filter(x => m2o(x.tax_line_id) === tid).reduce((a, x) => a + (x.balance as number), 0)));
    const debe = r2(l2.reduce((a, x) => a + (x.debit as number), 0)), haber = r2(l2.reduce((a, x) => a + (x.credit as number), 0));
    const ok = s(TAX_IVA) === FL.iva && FL.perc.every(p => s(p.tax) === p.importe) && debe === haber && debe === r2(FL.total);
    return { ok, iva: s(TAX_IVA), perc: FL.perc.map(p => [p.tax, s(p.tax)]), debe, haber };
  };
  if (m.state !== "draft" || m.amount_total !== FL.total || m.amount_untaxed !== FL.neto) return { ok: false, error: "el borrador no está como se esperaba", m };
  if (dry) return { ok: true, dry_run: true, factura: m.name, ajustes: FL };
  const cf = await ajustar(FL.borrador, 1);
  if (!cf.ok) return { ok: false, error: "la factura no cerró; sigue en BORRADOR", cf };
  await ex("account.move", "action_post", [[FL.borrador]]);
  const prod = await ex("product.product", "search_read", [[["default_code", "=", "GN01"]]], { fields: ["id"] }) as Rec[];
  const nc = await ex("account.move", "create", [{ move_type: "in_refund", partner_id: m2o(m.partner_id), journal_id: 33, l10n_latam_document_type_id: 3,
    l10n_latam_document_number: FL.partner_numero_nc, invoice_date: FL.fecha, date: FL.fecha, company_id: C, reversed_entry_id: FL.borrador,
    invoice_line_ids: [[0, 0, { product_id: prod[0].id, quantity: 1, price_unit: FL.neto, tax_ids: [[6, 0, [TAX_IVA, 124, 138, 143]]] }]] }]) as number;
  const cn = await ajustar(nc, -1);
  if (!cn.ok) return { ok: false, error: "la nota de crédito no cerró; quedó en BORRADOR (la factura ya se validó)", cn, nc };
  await ex("account.move", "action_post", [[nc]]);
  let fin = await ex("account.move", "read", [[FL.borrador, nc], ["name", "state", "amount_total", "amount_residual", "payment_state"]]) as Rec[];
  if (fin.some(x => x.amount_residual !== 0)) {
    const term = await ex("account.move.line", "search_read", [[["move_id", "in", [FL.borrador, nc]], ["display_type", "=", "payment_term"], ["reconciled", "=", false]]], { fields: ["id"] }) as Rec[];
    if (term.length === 2) await ex("account.move.line", "reconcile", [term.map(t => t.id)]);
    fin = await ex("account.move", "read", [[FL.borrador, nc], ["name", "state", "amount_total", "amount_residual", "payment_state"]]) as Rec[];
  }
  return { ok: true, factura: cf, nota_credito: cn, comprobantes: fin };
}

// Lote "personal_a": completa un borrador de factura A de compra personal del titular. Mismo criterio que
// FA-A 00013-00015346 (Mundo Autopartes): GN01 con IVA 21% (el IVA se toma) y pago por "Pagos internos" (55).
const PERSONAL_A: Record<string, { borrador: number; neto: number; iva: number; total: number }> = {
  // J y O Rodamientos, tapafugas para el auto (PDF invoice-2000018325729788): neto 24.565,08 · IVA 5.158,67 · total 29.723,75
  "FA-A 00011-00001002": { borrador: 44536, neto: 24565.08, iva: 5158.67, total: 29723.75 },
};
// Facturas A personales que no estaban en Odoo (datos de Mis Comprobantes de ARCA): se crean con el mismo criterio.
const PERSONAL_A_NUEVAS: Record<string, { proveedor: { name: string; vat: string }; numero: string; fecha: string; neto: number; iva: number; total: number }> = {
  // Yanani Martín Ramón: no se identificó la compra; Dirección decidió cargarlas como gasto personal (13-oct-2026).
  "FA-A 00004-00013539": { proveedor: { name: "Yanani Martín Ramón", vat: "23-25430261-9" }, numero: "00004-00013539", fecha: "2026-09-03", neto: 27271.90, iva: 5727.10, total: 32999.00 },
  "FA-A 00004-00013541": { proveedor: { name: "Yanani Martín Ramón", vat: "23-25430261-9" }, numero: "00004-00013541", fecha: "2026-09-03", neto: 27271.90, iva: 5727.10, total: 32999.00 },
};
async function personal_a_nueva(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const nombre = String(body.nombre || ""); const p = PERSONAL_A_NUEVAS[nombre];
  if (!p) return { ok: false, error: "fuera de la tabla" };
  if (r2(p.neto * 0.21) !== p.iva || r2(p.neto + p.iva) !== p.total) return { ok: false, error: "los importes no cierran" };
  const ya = await ex("res.partner", "search_read", [[["vat", "in", [p.proveedor.vat, p.proveedor.vat.replace(/\D/g, "")]]]], { fields: ["id", "name"], context: { active_test: false } }) as Rec[];
  let partner = ya.length ? ya[0].id as number : null;
  if (partner) {
    const dup = await ex("account.move", "search_read", [[["partner_id", "=", partner], ["name", "ilike", p.numero], ["move_type", "=", "in_invoice"], ["state", "!=", "cancel"]]], { fields: ["name"] }) as Rec[];
    if (dup.length) return { ok: false, error: "ya está cargado", dup };
  }
  if (dry) return { ok: true, dry_run: true, proveedor: partner ? ya[0].name : "crear " + p.proveedor.name, p };
  if (!partner) partner = await ex("res.partner", "create", [{ name: p.proveedor.name, vat: p.proveedor.vat, is_company: false, country_id: 10, l10n_latam_identification_type_id: 4, l10n_ar_afip_responsibility_type_id: 1, supplier_rank: 1 }]) as number;
  const prod = await ex("product.product", "search_read", [[["default_code", "=", "GN01"]]], { fields: ["id"] }) as Rec[];
  const id = await ex("account.move", "create", [{ move_type: "in_invoice", partner_id: partner, journal_id: 33, l10n_latam_document_type_id: 1, l10n_latam_document_number: p.numero,
    invoice_date: p.fecha, date: p.fecha, company_id: C, invoice_line_ids: [[0, 0, { product_id: prod[0].id, quantity: 1, price_unit: p.neto, tax_ids: [[6, 0, [TAX_IVA]]] }]] }]) as number;
  const mm = (await ex("account.move", "read", [[id], ["amount_total", "amount_tax"]]) as Rec[])[0];
  if (mm.amount_total !== p.total || mm.amount_tax !== p.iva) return { ok: false, error: "no cerró; quedó en BORRADOR", id, mm };
  await ex("account.move", "action_post", [[id]]);
  const ctx = { active_model: "account.move", active_ids: [id] };
  const wid = await ex("account.payment.register", "create", [{ journal_id: 55, payment_date: p.fecha, amount: p.total, communication: nombre }], { context: ctx }) as number;
  await ex("account.payment.register", "action_create_payments", [[wid]], { context: ctx });
  return { ok: true, comprobante: (await ex("account.move", "read", [[id], ["name", "state", "amount_untaxed", "amount_tax", "amount_total", "amount_residual", "payment_state", "partner_id"]]) as Rec[])[0] };
}

async function personal_a(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const nombre = String(body.nombre || ""); const p = PERSONAL_A[nombre];
  if (!p) return { ok: false, error: "fuera de la tabla" };
  const m = (await ex("account.move", "read", [[p.borrador], ["name", "state", "invoice_line_ids", "invoice_date"]]) as Rec[])[0];
  if (m.name !== nombre || m.state !== "draft" || (m.invoice_line_ids as number[]).length) return { ok: false, error: "el borrador no está como se esperaba", m };
  if (r2(p.neto * 0.21) !== p.iva || r2(p.neto + p.iva) !== p.total) return { ok: false, error: "los importes no cierran" };
  if (dry) return { ok: true, dry_run: true, m, p };
  const prod = await ex("product.product", "search_read", [[["default_code", "=", "GN01"]]], { fields: ["id"] }) as Rec[];
  await ex("account.move", "write", [[p.borrador], { invoice_line_ids: [[0, 0, { product_id: prod[0].id, quantity: 1, price_unit: p.neto, tax_ids: [[6, 0, [TAX_IVA]]] }]] }]);
  const mm = (await ex("account.move", "read", [[p.borrador], ["amount_total", "amount_tax", "amount_untaxed"]]) as Rec[])[0];
  if (mm.amount_total !== p.total || mm.amount_tax !== p.iva) return { ok: false, error: "no cerró; sigue en BORRADOR", mm };
  await ex("account.move", "action_post", [[p.borrador]]);
  const ctx = { active_model: "account.move", active_ids: [p.borrador] };
  const wid = await ex("account.payment.register", "create", [{ journal_id: 55, payment_date: m.invoice_date, amount: p.total, communication: nombre }], { context: ctx }) as number;
  await ex("account.payment.register", "action_create_payments", [[wid]], { context: ctx });
  return { ok: true, comprobante: (await ex("account.move", "read", [[p.borrador], ["name", "state", "amount_untaxed", "amount_tax", "amount_total", "amount_residual", "payment_state"]]) as Rec[])[0] };
}

// Lote "iibb_liquidacion": asiento mensual de IIBB Convenio Multilateral armado desde la CM03 final de cada mes
// (script liq_iibb.js). Solo acepta cuentas de IIBB: gasto 5.4.2.01.*, percepciones/retenciones/saldos a favor
// 1.1.4.02.* e IIBB a pagar 2.1.3.02.010. Debe = haber obligatorio; idempotente por ref.
// Lote "iva_liquidacion": igual, para la DDJJ mensual de IVA (F.2051). Cuentas: IVA débito 2.1.3.03.010,
// IVA crédito 1.1.4.04.010, percepciones 1.1.4.04.020, saldo de libre disponibilidad 1.1.4.04.050,
// IVA saldo a pagar 2.1.3.03.020 y ajuste por redondeo 4.2.1.01.030 (diferencias de centavos de facturas en USD).
const IVA_CTAS = new Set(["2.1.3.03.010", "1.1.4.04.010", "1.1.4.04.020", "1.1.4.04.050", "2.1.3.03.020", "4.2.1.01.030"]);
const iva_liquidacion = (body: Rec) => liquidacion(body, /^IVA-2026-\d{2}$/, (c) => IVA_CTAS.has(c));
// IIBB-AJ-RET-2026-MM: ajuste de restos viejos en cuentas de retención (lo que una CM03 ya presentada restó sin comprobante
// en Odoo, o al revés) contra el gasto IIBB de la jurisdicción. 1.º: dic-26, Diego 15/12 «muy chicos y ya presentados».
const iibb_liquidacion = (body: Rec) => liquidacion(body, /^IIBB-(CM|AJ-RET)-2026-\d{2}$/, (c) => c.startsWith("5.4.2.01.") || c.startsWith("1.1.4.02.") || c === "2.1.3.02.010");
// Lote "iibb_saf_inicial": saldos a favor de IIBB CM que venían de DDJJ anteriores a la carga en Odoo (VELAZQUEZ
// arranca en marzo 2026). Santa Fe 25.267,75: la CM03 03/2026 lo resta sin impuesto del mes (sale de las DDJJ
// 2021–2024). Debe saldo a favor / Haber 3.3.1.01.030 Ajuste de ejercicios anteriores, al 28/02/2026.
const iibb_saf_inicial = (body: Rec) => liquidacion(body, /^IIBB-SAF-INICIAL$/, (c) => c.startsWith("1.1.4.02.") || c === "3.3.1.01.030");
// Lote "reclasif_mo" (19-oct-2026): la fabricación WH/MO/00136 (Gel Criógeno, 21/03/2026) se valuó con las cuentas
// viejas de producción (5.1.2.01.040 consumo / 5.1.1.01.900 gastos de producción) en vez de stock intermedio
// (1.1.7.01.020) como todas las demás. Se anulan entre sí: el asiento las deja en cero sin cambiar el resultado.
const reclasif_mo = (body: Rec) => liquidacion(body, /^RECLASIF-MO-00136$/, (c) => c === "5.1.1.01.900" || c === "5.1.2.01.040");
async function liquidacion(body: Rec, refOk: RegExp, permitida: (c: string) => boolean): Promise<Rec> {
  const dry = !!body.dry_run; const ref = String(body.ref || ""), fecha = String(body.fecha || ""), glosa = String(body.glosa || ref);
  const lineas = (body.lineas || []) as { code: string; debe: number; haber: number; nombre?: string }[];
  if (!refOk.test(ref) || !/^2026-\d{2}-\d{2}$/.test(fecha) || !lineas.length) return { ok: false, error: "faltan ref/fecha/lineas" };
  if (lineas.some(l => !permitida(l.code))) return { ok: false, error: "cuenta no permitida", malas: lineas.filter(l => !permitida(l.code)) };
  const debe = r2(lineas.reduce((a, l) => a + (l.debe || 0), 0)), haber = r2(lineas.reduce((a, l) => a + (l.haber || 0), 0));
  if (debe !== haber || !debe) return { ok: false, error: "no balancea", debe, haber };
  const ya = await ex("account.move", "search_read", [[["ref", "=", ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name", "state"] }) as Rec[];
  if (ya.length && !body.reemplazar) return { ok: true, ya_existia: ya };
  const codes = [...new Set(lineas.map(l => l.code))];
  const accs = await ex("account.account", "search_read", [[["code", "in", codes], ["company_ids", "in", [C]]]], { fields: ["id", "code"] }) as Rec[];
  const id = Object.fromEntries(accs.map(a => [a.code, a.id]));
  const faltan = codes.filter(c => !id[c]); if (faltan.length) return { ok: false, error: "cuentas inexistentes", faltan };
  if (ya.length) return await reemplazarAsiento(ya[0].id as number, lineas.map(l => ({ account_id: id[l.code], name: l.nombre || glosa, debit: r2(l.debe || 0), credit: r2(l.haber || 0) })), fecha, dry);
  if (dry) return { ok: true, dry_run: true, ref, fecha, renglones: lineas.length, debe, haber };
  const diario = await ex("account.journal", "search_read", [[["company_id", "=", C], ["type", "=", "general"], ["code", "in", ["MISC", "VARIO", "Vario"]]]], { fields: ["id"] }) as Rec[];
  const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: diario[0].id, date: fecha, ref, company_id: C,
    line_ids: lineas.map(l => [0, 0, { account_id: id[l.code], name: l.nombre || glosa, debit: r2(l.debe || 0), credit: r2(l.haber || 0), tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }]) }]) as number;
  await ex("account.move", "action_post", [[mid]]);
  const m = (await ex("account.move", "read", [[mid], ["name", "state", "date", "amount_total"]]) as Rec[])[0];
  return { ok: m.state === "posted", asiento: m };
}

// Reemplaza los renglones de un asiento ya posteado (p. ej. cuando se rectifica la DDJJ de la que salió) sin
// perder sus conciliaciones: guarda con qué renglones estaba conciliada cada cuenta, lo pasa a borrador, cambia
// los renglones, lo vuelve a postear y reconcilia de nuevo cuenta por cuenta.
async function reemplazarAsiento(mid: number, nuevas: { account_id: number; name: string; debit: number; credit: number }[], fecha: string, dry: boolean): Promise<Rec> {
  const viejas = await ex("account.move.line", "search_read", [[["move_id", "=", mid]]], { fields: ["account_id", "debit", "credit", "matched_debit_ids", "matched_credit_ids"] }) as Rec[];
  const pid = viejas.flatMap(l => [...(l.matched_debit_ids as number[]), ...(l.matched_credit_ids as number[])]);
  const parciales = pid.length ? await ex("account.partial.reconcile", "read", [pid, ["debit_move_id", "credit_move_id"]]) as Rec[] : [];
  const propias = new Set(viejas.map(l => l.id as number));
  const contra: Record<number, number[]> = {};   // account_id → renglones de OTROS asientos con los que estaba conciliada
  for (const p of parciales) for (const [a, b] of [[m2o(p.debit_move_id)!, m2o(p.credit_move_id)!], [m2o(p.credit_move_id)!, m2o(p.debit_move_id)!]])
    if (propias.has(a) && !propias.has(b)) { const acc = m2o(viejas.find(l => l.id === a)!.account_id)!; (contra[acc] ||= []).includes(b) || contra[acc].push(b); }
  const cuadro = (ls: Rec[]) => { const o: Record<string, number> = {}; for (const l of ls) { const k = String(typeof l.account_id === "number" ? l.account_id : m2o(l.account_id)); o[k] = r2((o[k] || 0) + (l.debit as number) - (l.credit as number)); } return o; };
  const antes = cuadro(viejas), despues = cuadro(nuevas);
  const cambios = [...new Set([...Object.keys(antes), ...Object.keys(despues)])].filter(k => r2((antes[k] || 0) - (despues[k] || 0)) !== 0).map(k => ({ account_id: Number(k), antes: antes[k] || 0, despues: despues[k] || 0 }));
  const conciliadas = Object.keys(contra).map(Number);
  if (conciliadas.some(a => cambios.some(c => c.account_id === a))) return { ok: false, error: "cambia el saldo de una cuenta conciliada; revisar a mano", cambios, conciliadas };
  if (dry) return { ok: true, dry_run: true, reemplaza: mid, cambios, reconcilia: contra };
  if (!cambios.length) return { ok: true, sin_cambios: mid };
  await ex("account.move.line", "remove_move_reconcile", [[...propias]]);
  await ex("account.move", "button_draft", [[mid]]);
  await ex("account.move", "write", [[mid], { date: fecha, line_ids: [...[...propias].map(i => [2, i]), ...nuevas.map(l => [0, 0, { ...l, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }])] }]);
  await ex("account.move", "action_post", [[mid]]);
  const reconc: Rec[] = [];
  for (const acc of conciliadas) {
    const mias = await ex("account.move.line", "search_read", [[["move_id", "=", mid], ["account_id", "=", acc]]], { fields: ["id"] }) as Rec[];
    const ids = [...mias.map(l => l.id as number), ...contra[acc]];
    await ex("account.move.line", "reconcile", [ids]);
    reconc.push({ account_id: acc, renglones: ids });
  }
  const m = (await ex("account.move", "read", [[mid], ["name", "state", "date", "amount_total"]]) as Rec[])[0];
  return { ok: m.state === "posted", reemplazado: m, cambios, reconc };
}

// Lote "iibb_pago": pago de un VEP de IIBB CM contra "IIBB a pagar" (2.1.3.02.010), conciliado con la
// liquidación del mes (ref IIBB-CM-AAAA-MM). Tabla fija: importe = total del VEP verificado contra la cuenta
// corriente de SIFERE; fecha = vencimiento (día de presentación de la CM03); pagado desde Mercado Pago.
const IIBB_PAGOS: Record<string, { fecha: string; importe: number; diario: number }> = {
  "2026-03": { fecha: "2026-04-15", importe: 36458.11, diario: 42 },
  "2026-04": { fecha: "2026-05-15", importe: 25182.18, diario: 42 },
  "2026-09": { fecha: "2026-10-16", importe: 353544.53, diario: 42 }, // pagado por Mercado Pago el 16/10 (avisado por Diego)
};
async function iibb_pago(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const mes = String(body.mes || ""); const p = IIBB_PAGOS[mes];
  if (!p) return { ok: false, error: "mes fuera de la tabla" };
  const ref = `IIBB-CM-${mes}-PAGO`;
  const ya = await ex("account.move", "search_read", [[["ref", "=", ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name"] }) as Rec[];
  if (ya.length) return { ok: true, ya_existia: ya };
  const liq = await ex("account.move.line", "search_read", [[["move_id.ref", "=", `IIBB-CM-${mes}`], ["account_id.code", "=", "2.1.3.02.010"], ["parent_state", "=", "posted"]]], { fields: ["id", "credit", "reconciled", "amount_residual"] }) as Rec[];
  if (liq.length !== 1 || r2(liq[0].credit as number) !== p.importe || liq[0].reconciled) return { ok: false, error: "la liquidación del mes no está como se esperaba", liq };
  const j = (await ex("account.journal", "read", [[p.diario], ["default_account_id"]]) as Rec[])[0];
  const acc = await ex("account.account", "search_read", [[["code", "=", "2.1.3.02.010"]]], { fields: ["id"] }) as Rec[];
  if (dry) return { ok: true, dry_run: true, ref, fecha: p.fecha, importe: p.importe, desde: j.default_account_id };
  const glosa = `Pago VEP IIBB Convenio Multilateral ${mes}`;
  const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: p.diario, date: p.fecha, ref, company_id: C, line_ids: [
    [0, 0, { account_id: acc[0].id, name: glosa, debit: p.importe, credit: 0, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }],
    [0, 0, { account_id: m2o(j.default_account_id), name: glosa, debit: 0, credit: p.importe, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }],
  ] }]) as number;
  await ex("account.move", "action_post", [[mid]]);
  const lp = await ex("account.move.line", "search_read", [[["move_id", "=", mid], ["account_id", "=", acc[0].id]]], { fields: ["id"] }) as Rec[];
  await ex("account.move.line", "reconcile", [[lp[0].id, liq[0].id]]);
  const fin = await ex("account.move.line", "read", [[liq[0].id], ["reconciled", "amount_residual"]]) as Rec[];
  return { ok: !!fin[0].reconciled, asiento: (await ex("account.move", "read", [[mid], ["name", "date", "state"]]) as Rec[])[0], liquidacion: fin[0] };
}

// Lote "iva_pago": pago del VEP de IVA de un mes contra "IVA saldo a pagar" (2.1.3.03.020), conciliado con la
// liquidación del mes (ref IVA-AAAA-MM). Si el VEP se pagó después del vencimiento, la diferencia entre lo pagado
// y el saldo de la DDJJ son intereses resarcitorios → 5.5.1.01.040 Intereses fiscales.
const IVA_PAGOS: Record<string, { fecha: string; capital: number; total: number; diario: number; nota: string }> = {
  "2026-07": { fecha: "2026-10-20", capital: 355663.56, total: 355989.59, diario: 42, nota: "pagado por Mercado Pago el 20/10 (vencía el 19/10), avisado por Diego" },
  // 09/12/2026: intimado (SCT planilla 50002505511 nro. 1459); VEP consolidado 1717890654 = capital 875.847,77 + intereses 16.860,13; MP op. 193105536145
  "2026-08": { fecha: "2026-12-09", capital: 875847.77, total: 892707.90, diario: 42, nota: "VEP 1717890654 pagado por Mercado Pago el 09/12 (op. 193105536145)" },
};
// Lote "ret_sircar": retenciones de IIBB sufridas que la CM03 computó y nunca entraron a Odoo (el cobro se registra
// por el total, así que la retención no aparecía y la cuenta de retención quedaba negativa).
// Debe retención sufrida de cada jurisdicción / Haber la cuenta donde se descontó (Mercado Pago o el banco).
// Fuentes (SIFERE web, bajadas el 22/10/2026), todas cruzadas al centavo contra lo que restó cada CM03 final:
//   SIRCAR 905 Corrientes de Mercado Libre (listado 01/2024–10/2026: las 4 retenciones, con comprobante y fecha);
//   SIRTAC (tarjetas / sistemas de pago) de Mercado Libre, períodos 03 y 04/2026 (después, solo registros informativos en 0);
//   SIRCREB del Santander, CBU 0720362488000001774940, julio 2026 $1.548,91 (el único mes con importe).
type RetLinea = { cuenta: string; jur: string; importe: number };
const RET_SIRCAR: Record<string, { fecha: string; diario: number; regimen: string; nota: string; lineas: RetLinea[] }> = {
  "2026-05-905": { fecha: "2026-05-30", diario: 42, regimen: "Mercado Libre (SIRCAR)", nota: "SIRCAR comprobante 16093984669, 2% s/ 31.425,00", lineas: [{ cuenta: "1.1.4.02.140", jur: "Corrientes", importe: 628.50 }] },
  "2026-07-905": { fecha: "2026-07-20", diario: 42, regimen: "Mercado Libre (SIRCAR)", nota: "SIRCAR comprobante 16965530796, 2% s/ 36.426,00", lineas: [{ cuenta: "1.1.4.02.140", jur: "Corrientes", importe: 728.52 }] },
  "2026-08-905": { fecha: "2026-08-04", diario: 42, regimen: "Mercado Libre (SIRCAR)", nota: "SIRCAR comprobante 17120116411, 2% s/ 65.100,00", lineas: [{ cuenta: "1.1.4.02.140", jur: "Corrientes", importe: 1302.00 }] },
  "2026-09-905": { fecha: "2026-09-03", diario: 42, regimen: "Mercado Libre (SIRCAR)", nota: "SIRCAR comprobante 17702882706, 2% s/ 374.199,50", lineas: [{ cuenta: "1.1.4.02.140", jur: "Corrientes", importe: 7483.99 }] },
  "SIRTAC-2026-03": { fecha: "2026-03-31", diario: 42, regimen: "Mercado Libre (SIRTAC)", nota: "listado SIRTAC 202603, total 30.504,82", lineas: [
    { cuenta: "1.1.4.02.050", jur: "Buenos Aires", importe: 17723.85 }, { cuenta: "1.1.4.02.110", jur: "Córdoba", importe: 2136.05 },
    { cuenta: "1.1.4.02.170", jur: "Entre Ríos", importe: 702.92 }, { cuenta: "1.1.4.02.230", jur: "Mendoza", importe: 1444.04 },
    { cuenta: "1.1.4.02.560", jur: "Misiones", importe: 1397.56 }, { cuenta: "1.1.4.02.590", jur: "Neuquén", importe: 822.80 },
    { cuenta: "1.1.4.02.650", jur: "Río Negro", importe: 1704.31 }, { cuenta: "1.1.4.02.320", jur: "San Juan", importe: 1006.33 },
    { cuenta: "1.1.4.02.350", jur: "San Luis", importe: 1990.52 }, { cuenta: "1.1.4.02.680", jur: "Santa Cruz", importe: 1576.44 }] },
  "SIRTAC-2026-04": { fecha: "2026-04-30", diario: 42, regimen: "Mercado Libre (SIRTAC)", nota: "listado SIRTAC 202604, total 32.839,65", lineas: [
    { cuenta: "1.1.4.02.050", jur: "Buenos Aires", importe: 14597.71 }, { cuenta: "1.1.4.02.110", jur: "Córdoba", importe: 1897.10 },
    { cuenta: "1.1.4.02.470", jur: "Chaco", importe: 1725.26 }, { cuenta: "1.1.4.02.500", jur: "Chubut", importe: 3280.78 },
    { cuenta: "1.1.4.02.170", jur: "Entre Ríos", importe: 1139.66 }, { cuenta: "1.1.4.02.230", jur: "Mendoza", importe: 1212.41 },
    { cuenta: "1.1.4.02.590", jur: "Neuquén", importe: 2252.29 }, { cuenta: "1.1.4.02.650", jur: "Río Negro", importe: 2901.67 },
    { cuenta: "1.1.4.02.290", jur: "Salta", importe: 1740.75 }, { cuenta: "1.1.4.02.320", jur: "San Juan", importe: 2092.02 }] },
  "SIRCREB-2026-07": { fecha: "2026-07-31", diario: 54, regimen: "Santander (SIRCREB)", nota: "SIRCREB 07/2026, CBU 0720362488000001774940, total 1.548,91", lineas: [
    { cuenta: "1.1.4.02.020", jur: "CABA", importe: 180.13 }, { cuenta: "1.1.4.02.050", jur: "Buenos Aires", importe: 813.17 },
    { cuenta: "1.1.4.02.110", jur: "Córdoba", importe: 359.19 }, { cuenta: "1.1.4.02.500", jur: "Chubut", importe: 1.23 },
    { cuenta: "1.1.4.02.260", jur: "La Rioja", importe: 15.64 }, { cuenta: "1.1.4.02.230", jur: "Mendoza", importe: 77.13 },
    { cuenta: "1.1.4.02.590", jur: "Neuquén", importe: 2.01 }, { cuenta: "1.1.4.02.650", jur: "Río Negro", importe: 30.51 },
    { cuenta: "1.1.4.02.320", jur: "San Juan", importe: 2.16 }, { cuenta: "1.1.4.02.350", jur: "San Luis", importe: 2.01 },
    { cuenta: "1.1.4.02.680", jur: "Santa Cruz", importe: 27.41 }, { cuenta: "1.1.4.02.410", jur: "Santiago del Estero", importe: 22.30 },
    { cuenta: "1.1.4.02.710", jur: "Tierra del Fuego", importe: 16.02 }] },
  // 17-11-2026 (SIFERE web + certificados de Pago Nube, cruzados al centavo; ver memoria rosaint-percepciones-retenciones-contadora)
  "2026-07-911": { fecha: "2026-07-31", diario: 42, regimen: "Mercado Libre (SIRCAR)", nota: "SIRCAR comprobante 170039812977, 2,5% s/ 161.424,00 (la CM03 07/2026 ya la descontó)", lineas: [{ cuenta: "1.1.4.02.620", jur: "La Pampa", importe: 4035.60 }] },
  "2026-10-905": { fecha: "2026-10-03", diario: 42, regimen: "Mercado Libre (SIRCAR)", nota: "SIRCAR comprobante 182255869374, 2% s/ 277.566,00", lineas: [{ cuenta: "1.1.4.02.140", jur: "Corrientes", importe: 5551.32 }] },
  "SIRTAC-2026-10": { fecha: "2026-10-31", diario: 42, regimen: "Mercado Libre y Pago Nube/dLocal (SIRTAC)", nota: "listado SIRTAC 202610, monto distribuido 73.932,40 (Mercado Libre 64.436,31 + dLocal 9.496,09)", lineas: [{ cuenta: "1.1.4.02.050", jur: "Buenos Aires", importe: 9226.75 }, { cuenta: "1.1.4.02.110", jur: "Córdoba", importe: 22904.25 }, { cuenta: "1.1.4.02.500", jur: "Chubut", importe: 12065.78 }, { cuenta: "1.1.4.02.170", jur: "Entre Ríos", importe: 170.01 }, { cuenta: "1.1.4.02.530", jur: "Formosa", importe: 88.73 }, { cuenta: "1.1.4.02.620", jur: "La Pampa", importe: 2070.11 }, { cuenta: "1.1.4.02.230", jur: "Mendoza", importe: 5308.31 }, { cuenta: "1.1.4.02.560", jur: "Misiones", importe: 6010.70 }, { cuenta: "1.1.4.02.590", jur: "Neuquén", importe: 3193.88 }, { cuenta: "1.1.4.02.650", jur: "Río Negro", importe: 4110.64 }, { cuenta: "1.1.4.02.320", jur: "San Juan", importe: 2240.15 }, { cuenta: "1.1.4.02.350", jur: "San Luis", importe: 1079.42 }, { cuenta: "1.1.4.02.680", jur: "Santa Cruz", importe: 2565.45 }, { cuenta: "1.1.4.02.710", jur: "Tierra del Fuego", importe: 2898.22 }] },
  // 15-12-2026 (SIFERE web: SIRCAR 905 y SIRTAC 202611; el SIRTAC de dLocal = certificado de Pago Nube nov 3.739,70)
  "2026-11-905": { fecha: "2026-11-04", diario: 42, regimen: "Mercado Libre (SIRCAR)", nota: "SIRCAR comprobante 186766578661, 2% s/ 140.105,00", lineas: [{ cuenta: "1.1.4.02.140", jur: "Corrientes", importe: 2802.10 }] },
  "SIRTAC-2026-11": { fecha: "2026-11-30", diario: 42, regimen: "Mercado Libre y Pago Nube/dLocal (SIRTAC)", nota: "listado SIRTAC 202611, monto distribuido 80.148,90 (Mercado Libre 76.409,20 + dLocal 3.739,70)", lineas: [{ cuenta: "1.1.4.02.050", jur: "Buenos Aires", importe: 10210.93 }, { cuenta: "1.1.4.02.110", jur: "Córdoba", importe: 23034.79 }, { cuenta: "1.1.4.02.500", jur: "Chubut", importe: 13168.49 }, { cuenta: "1.1.4.02.170", jur: "Entre Ríos", importe: 160.33 }, { cuenta: "1.1.4.02.530", jur: "Formosa", importe: 328.62 }, { cuenta: "1.1.4.02.620", jur: "La Pampa", importe: 2380.42 }, { cuenta: "1.1.4.02.230", jur: "Mendoza", importe: 5882.92 }, { cuenta: "1.1.4.02.560", jur: "Misiones", importe: 6099.33 }, { cuenta: "1.1.4.02.590", jur: "Neuquén", importe: 2805.21 }, { cuenta: "1.1.4.02.650", jur: "Río Negro", importe: 5498.20 }, { cuenta: "1.1.4.02.320", jur: "San Juan", importe: 2075.87 }, { cuenta: "1.1.4.02.350", jur: "San Luis", importe: 1290.39 }, { cuenta: "1.1.4.02.680", jur: "Santa Cruz", importe: 2188.09 }, { cuenta: "1.1.4.02.410", jur: "Santiago del Estero", importe: 2757.12 }, { cuenta: "1.1.4.02.710", jur: "Tierra del Fuego", importe: 2268.19 }] },
  "PNCABA-2026-04": { fecha: "2026-04-30", diario: 42, regimen: "Pago Nube/dLocal 30-71577872-2 (AGIP RG 352/2022)", nota: "certificado 38582026007000059760, 2,5% s/ 145.276,89", lineas: [{ cuenta: "1.1.4.02.020", jur: "CABA", importe: 3631.92 }] },
  "PNCABA-2026-05": { fecha: "2026-05-31", diario: 42, regimen: "Pago Nube/dLocal 30-71577872-2 (AGIP RG 352/2022)", nota: "certificado 38582026007000064812, 2,5% s/ 126.140,00", lineas: [{ cuenta: "1.1.4.02.020", jur: "CABA", importe: 3153.50 }] },
  "PNCABA-2026-07": { fecha: "2026-07-31", diario: 42, regimen: "Pago Nube/dLocal 30-71577872-2 (AGIP RG 352/2022)", nota: "certificado 38582026007000074184, 2,5% s/ 54.280,00", lineas: [{ cuenta: "1.1.4.02.020", jur: "CABA", importe: 1357.00 }] },
  "PNCABA-2026-10": { fecha: "2026-10-31", diario: 42, regimen: "Pago Nube/dLocal 30-71577872-2 (AGIP RG 352/2022)", nota: "certificado 38582026007000082369, 2,5% s/ 138.230,00", lineas: [{ cuenta: "1.1.4.02.020", jur: "CABA", importe: 3455.75 }] },
};
async function ret_sircar(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const out: Rec[] = [];
  const codes = [...new Set(Object.values(RET_SIRCAR).flatMap(r => r.lineas.map(l => l.cuenta)))];
  const acc = await ex("account.account", "search_read", [[["code", "in", codes], ["company_ids", "in", [C]]]], { fields: ["id", "code"] }) as Rec[];
  const id: Rec = {}; for (const a of acc) id[a.code as string] = a.id;
  const faltan = codes.filter(c => !id[c]); if (faltan.length) return { ok: false, error: "cuentas inexistentes", faltan };
  for (const [k, r] of Object.entries(RET_SIRCAR)) {
    const ref = /^(SIR|PN)/.test(k) ? `RET-${k}` : `RET-SIRCAR-${k}`;
    const total = r2(r.lineas.reduce((a, l) => a + l.importe, 0));
    const ya = await ex("account.move", "search_read", [[["ref", "=", ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name"] }) as Rec[];
    if (ya.length) {
      const m = (await ex("account.move", "read", [[ya[0].id], ["date", "line_ids"]]) as Rec[])[0];
      if (m.date === r.fecha) { out.push({ ref, ya_existia: ya }); continue; }
      if (dry) { out.push({ ref, corrige_fecha: [m.date, r.fecha] }); continue; }
      const ls = await ex("account.move.line", "read", [m.line_ids, ["debit"]]) as Rec[];
      await ex("account.move", "button_draft", [[ya[0].id]]);
      await ex("account.move", "write", [[ya[0].id], { date: r.fecha, line_ids: ls.map(l => [1, l.id, { name: (l.debit as number) > 0 ? `Retención IIBB ${r.lineas[0].jur} sufrida · ${r.regimen} · ${r.nota}` : `Retenciones IIBB · ${r.regimen} · ${r.nota}` }]) }]);
      await ex("account.move", "action_post", [[ya[0].id]]);
      out.push({ ref, fecha_corregida: (await ex("account.move", "read", [[ya[0].id], ["name", "date", "state"]]) as Rec[])[0] }); continue;
    }
    if (dry) { out.push({ ref, fecha: r.fecha, diario: r.diario, total }); continue; }
    const j = (await ex("account.journal", "read", [[r.diario], ["default_account_id"]]) as Rec[])[0];
    const sinImp = { tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] };
    const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: r.diario, date: r.fecha, ref, company_id: C, line_ids: [
      ...r.lineas.map(l => [0, 0, { account_id: id[l.cuenta], name: `Retención IIBB ${l.jur} sufrida · ${r.regimen} · ${r.nota}`, debit: l.importe, credit: 0, ...sinImp }]),
      [0, 0, { account_id: m2o(j.default_account_id), name: `Retenciones IIBB · ${r.regimen} · ${r.nota}`, debit: 0, credit: total, ...sinImp }]] }]) as number;
    await ex("account.move", "action_post", [[mid]]);
    out.push({ ref, asiento: (await ex("account.move", "read", [[mid], ["name", "date", "state", "amount_total"]]) as Rec[])[0] });
  }
  return { ok: true, dry_run: dry, asientos: out };
}

async function iva_pago(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const mes = String(body.mes || ""); const p = IVA_PAGOS[mes];
  if (!p) return { ok: false, error: "mes fuera de la tabla" };
  const ref = `IVA-${mes}-PAGO`;
  const ya = await ex("account.move", "search_read", [[["ref", "=", ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name"] }) as Rec[];
  if (ya.length) return { ok: true, ya_existia: ya };
  const liq = await ex("account.move.line", "search_read", [[["move_id.ref", "=", `IVA-${mes}`], ["account_id.code", "=", "2.1.3.03.020"], ["parent_state", "=", "posted"]]], { fields: ["id", "credit", "reconciled", "amount_residual"] }) as Rec[];
  if (liq.length !== 1 || r2(liq[0].credit as number) !== p.capital || liq[0].reconciled) return { ok: false, error: "la liquidación del mes no está como se esperaba", liq };
  const interes = r2(p.total - p.capital);
  const j = (await ex("account.journal", "read", [[p.diario], ["default_account_id"]]) as Rec[])[0];
  const acc = await ex("account.account", "search_read", [[["code", "in", ["2.1.3.03.020", "5.5.1.01.040"]], ["company_ids", "in", [C]]]], { fields: ["id", "code"] }) as Rec[];
  const id: Rec = {}; for (const a of acc) id[a.code as string] = a.id;
  if (dry) return { ok: true, dry_run: true, ref, fecha: p.fecha, capital: p.capital, intereses: interes, total: p.total, desde: j.default_account_id };
  const glosa = `Pago VEP IVA ${mes}`;
  const lineas: unknown[] = [[0, 0, { account_id: id["2.1.3.03.020"], name: glosa, debit: p.capital, credit: 0, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }]];
  if (interes > 0) lineas.push([0, 0, { account_id: id["5.5.1.01.040"], name: `${glosa} · intereses resarcitorios (pago fuera de término)`, debit: interes, credit: 0, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }]);
  lineas.push([0, 0, { account_id: m2o(j.default_account_id), name: glosa, debit: 0, credit: p.total, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }]);
  const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: p.diario, date: p.fecha, ref, company_id: C, line_ids: lineas }]) as number;
  await ex("account.move", "action_post", [[mid]]);
  const lp = await ex("account.move.line", "search_read", [[["move_id", "=", mid], ["account_id", "=", id["2.1.3.03.020"]]]], { fields: ["id"] }) as Rec[];
  await ex("account.move.line", "reconcile", [[lp[0].id, liq[0].id]]);
  const fin = await ex("account.move.line", "read", [[liq[0].id], ["reconciled", "amount_residual"]]) as Rec[];
  return { ok: !!fin[0].reconciled, asiento: (await ex("account.move", "read", [[mid], ["name", "date", "state"]]) as Rec[])[0], liquidacion: fin[0], intereses: interes };
}

// Lote "iva_plan_cuota": pago de una cuota del plan W633513. La cuota fija (216.292,51) es sistema francés al
// 2,75% mensual sobre 1.534.447,10 (verificado: da la cuota y el interés total 195.892,98 al centavo).
// Capital → Debe 2.1.3.03.050 Plan IVA a pagar; interés de financiación y, si se pagó tarde, el resarcitorio
// (pagado − cuota) → Debe 5.5.1.01.040 Intereses fiscales; Haber el diario con que se pagó.
const PLAN_CUOTAS: Record<string, { capital: number; interes: number; fecha?: string; pagado?: number; diario?: number; nota?: string }> = {
  "1": { capital: 174095.22, interes: 42197.29, fecha: "2026-10-20", pagado: 217085.58, diario: 42, nota: "no se debitó del Santander el 16/10; VEP pagado por Mercado Pago el 20/10" },
  "2": { capital: 178882.84, interes: 37409.67, fecha: "2026-11-17", pagado: 216490.78, diario: 54, nota: "pagado el 17/11 por Santander (vencía el 16/11): 198,27 de resarcitorios" }, "3": { capital: 183802.12, interes: 32490.39 }, "4": { capital: 188856.67, interes: 27435.84 },
  "5": { capital: 194050.23, interes: 22242.28 }, "6": { capital: 199386.61, interes: 16905.90 }, "7": { capital: 204869.74, interes: 11422.77 },
  "8": { capital: 210503.66, interes: 5788.85 },
};
async function iva_plan_cuota(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const n = String(body.cuota || ""); const c = PLAN_CUOTAS[n];
  if (!c || !c.fecha || !c.pagado || !c.diario) return { ok: false, error: "cuota sin pago cargado en la tabla" };
  const ref = `PLAN-IVA-W633513-C${n.padStart(2, "0")}`;
  const ya = await ex("account.move", "search_read", [[["ref", "=", ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name"] }) as Rec[];
  if (ya.length) return { ok: true, ya_existia: ya };
  const cuota = r2(c.capital + c.interes), resarc = r2(c.pagado - cuota);
  if (resarc < 0) return { ok: false, error: "lo pagado es menor que la cuota" };
  const j = (await ex("account.journal", "read", [[c.diario], ["default_account_id"]]) as Rec[])[0];
  const acc = await ex("account.account", "search_read", [[["code", "in", ["2.1.3.03.050", "5.5.1.01.040"]], ["company_ids", "in", [C]]]], { fields: ["id", "code"] }) as Rec[];
  const id: Rec = {}; for (const a of acc) id[a.code as string] = a.id;
  if (dry) return { ok: true, dry_run: true, ref, fecha: c.fecha, capital: c.capital, interes_financiacion: c.interes, interes_resarcitorio: resarc, total: c.pagado, desde: j.default_account_id };
  const g = `Plan IVA W633513 · cuota ${n}/8`;
  const L = (cta: unknown, name: string, debit: number, credit: number) => [0, 0, { account_id: cta, name, debit, credit, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }];
  const lineas: unknown[] = [L(id["2.1.3.03.050"], `${g} · capital`, c.capital, 0), L(id["5.5.1.01.040"], `${g} · interés de financiación (2,75% mensual)`, c.interes, 0)];
  if (resarc > 0) lineas.push(L(id["5.5.1.01.040"], `${g} · intereses resarcitorios (pago fuera de término)`, resarc, 0));
  lineas.push(L(m2o(j.default_account_id), g, 0, c.pagado));
  const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: c.diario, date: c.fecha, ref, company_id: C, line_ids: lineas }]) as number;
  await ex("account.move", "action_post", [[mid]]);
  return { ok: true, asiento: (await ex("account.move", "read", [[mid], ["name", "date", "state", "amount_total"]]) as Rec[])[0], capital: c.capital, interes_financiacion: c.interes, interes_resarcitorio: resarc };
}

// Lote "aut_plan" (21-oct-2026): plan Mis Facilidades W820473 (RG 5875, consolidado 20/10/2026) de Autónomos
// 12/2024–04/2025: capital 669.437,95 + resarcitorios 106.850,76 = 776.288,71. Pago a cuenta 50.000 (20/10, Mercado
// Pago) y 18 cuotas de 51.697,68 (16/11/2026 → 16/04/2028, débito Santander), interés financiero 2,75% mensual.
//  · paso "consolidar": sale de 2.1.3.05.010 Autónomos a pagar y entra a 2.1.3.05.030 Plan Autónomos W820473 a pagar.
//  · paso "anticipo": el pago a cuenta contra el plan.
// Lote "aut_plan_cuota": cada cuota (capital contra el plan; interés financiero y resarcitorio de 2º vto a intereses).
const PLAN_AUT = { ref: "PLAN-AUT-W820473", fecha: "2026-10-20", total: 776288.71, anticipo: { fecha: "2026-10-20", importe: 50000, diario: 42 } };
const PLAN_AUT_CUOTAS: Record<string, { capital: number; interes: number; fecha?: string; pagado?: number; diario?: number }> = {
  "1": { capital: 31724.74, interes: 19972.94, fecha: "2026-11-16", pagado: 51697.68, diario: 54 }, "2": { capital: 32597.17, interes: 19100.51 }, "3": { capital: 33493.59, interes: 18204.09 },
  "4": { capital: 34414.67, interes: 17283.01 }, "5": { capital: 35361.07, interes: 16336.61 }, "6": { capital: 36333.50, interes: 15364.18 },
  "7": { capital: 37332.67, interes: 14365.01 }, "8": { capital: 38359.32, interes: 13338.36 }, "9": { capital: 39414.20, interes: 12283.48 },
  "10": { capital: 40498.09, interes: 11199.59 }, "11": { capital: 41611.79, interes: 10085.89 }, "12": { capital: 42756.11, interes: 8941.57 },
  "13": { capital: 43931.91, interes: 7765.77 }, "14": { capital: 45140.03, interes: 6557.65 }, "15": { capital: 46381.38, interes: 5316.30 },
  "16": { capital: 47656.87, interes: 4040.81 }, "17": { capital: 48967.44, interes: 2730.24 }, "18": { capital: 50314.16, interes: 1383.52 },
};
async function aut_plan(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const log: Rec[] = [];
  const capCuotas = r2(Object.values(PLAN_AUT_CUOTAS).reduce((a, c) => a + c.capital, 0));
  if (r2(capCuotas + PLAN_AUT.anticipo.importe) !== PLAN_AUT.total) return { ok: false, error: `el cronograma no cierra: cuotas ${capCuotas} + anticipo ≠ ${PLAN_AUT.total}` };
  let [cta] = await ex("account.account", "search_read", [[["code", "=", "2.1.3.05.030"], ["company_ids", "in", [C]]]], { fields: ["id"] }) as Rec[];
  if (!cta) { log.push({ crear_cuenta: "2.1.3.05.030 Plan Autónomos W820473 a pagar" }); if (!dry) { const id = await ex("account.account", "create", [{ code: "2.1.3.05.030", name: "Plan Autónomos W820473 a pagar", account_type: "liability_current", reconcile: false, company_ids: [[6, 0, [C]]] }]) as number; cta = { id }; } }
  const acc = await ex("account.account", "search_read", [[["code", "=", "2.1.3.05.010"], ["company_ids", "in", [C]]]], { fields: ["id"] }) as Rec[];
  const L = (a: unknown, n: string, d: number, h: number) => [0, 0, { account_id: a, name: n, debit: d, credit: h, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }];
  const asientos = [
    { ref: PLAN_AUT.ref, fecha: PLAN_AUT.fecha, diario: null as number | null, lineas: () => [
      L(acc[0].id, "Autónomos 12/2024–04/2025 que entran al plan W820473 (capital 669.437,95 + resarcitorios 106.850,76)", PLAN_AUT.total, 0),
      L(cta?.id, "Plan Mis Facilidades W820473 (RG 5875) consolidado 20/10/2026", 0, PLAN_AUT.total)] },
    { ref: PLAN_AUT.ref + "-ANTICIPO", fecha: PLAN_AUT.anticipo.fecha, diario: PLAN_AUT.anticipo.diario, lineas: (caja: unknown) => [
      L(cta?.id, "Plan W820473 · pago a cuenta", PLAN_AUT.anticipo.importe, 0),
      L(caja, "Plan W820473 · pago a cuenta", 0, PLAN_AUT.anticipo.importe)] },
  ];
  for (const a of asientos) {
    const ya = await ex("account.move", "search_read", [[["ref", "=", a.ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name"] }) as Rec[];
    if (ya.length) { log.push({ ya_existia: a.ref, asiento: ya[0].name }); continue; }
    if (dry) { log.push({ asiento: a.ref, fecha: a.fecha }); continue; }
    let journal: number; let caja: unknown = null;
    if (a.diario) { journal = a.diario; caja = m2o(((await ex("account.journal", "read", [[a.diario], ["default_account_id"]]) as Rec[])[0]).default_account_id); }
    else journal = ((await ex("account.journal", "search_read", [[["company_id", "=", C], ["type", "=", "general"], ["code", "in", ["MISC", "VARIO", "Vario"]]]], { fields: ["id"] }) as Rec[])[0]).id as number;
    const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: journal, date: a.fecha, ref: a.ref, company_id: C, line_ids: a.lineas(caja) }]) as number;
    await ex("account.move", "action_post", [[mid]]);
    log.push({ asiento: a.ref, ...(await ex("account.move", "read", [[mid], ["name", "date", "state"]]) as Rec[])[0] });
  }
  return { ok: true, dry_run: dry, cuotas_capital: capCuotas, log };
}
// Lote "aut_plan_w830182" (22-oct-2026): plan Mis Facilidades W830182 (RG 5321, consolidado 22/10/2026) con TODO el
// resto de autónomos: 12/2023–11/2024 y 05/2025–09/2026 (29 períodos x 156.541,75 = 4.539.710,75 + resarcitorios
// 624.701,74 = 5.164.412,49). Sin pago a cuenta; 20 cuotas de 339.155,91 (16/11/2026 → 16/06/2028, 2º vto el 26 con
// 3.108,93 de resarcitorio), débito Santander, 2,75% mensual (interés total 1.618.705,71). Monotributo NO entró.
// Consolidación: sale TODO el saldo de 2.1.3.05.010 (era la estimación con la CCMA del 14/10) y la diferencia contra lo
// que consolidó ARCA va a intereses fiscales (resarcitorios hasta el 22/10 y actualización del valor del aporte).
const PLAN_AUT2 = { ref: "PLAN-AUT-W830182", fecha: "2026-10-22", total: 5164412.49, cuenta: "2.1.3.05.040", nombre: "Plan Autónomos W830182 a pagar" };
const PLAN_AUT2_CUOTAS: Record<string, { capital: number; interes: number; fecha?: string; pagado?: number; diario?: number }> = Object.fromEntries(
  [[197134.57, 142021.34], [202555.77, 136600.14], [208126.05, 131029.86], [213849.52, 125306.39], [219730.38, 119425.53], [225772.96, 113382.95],
   [231981.72, 107174.19], [238361.22, 100794.69], [244916.15, 94239.76], [251651.35, 87504.56], [258571.76, 80584.15], [265682.48, 73473.43],
   [272988.75, 66167.16], [280495.94, 58659.97], [288209.58, 50946.33], [296135.34, 43020.57], [304279.06, 34876.85], [312646.74, 26509.17],
   [321244.52, 17911.39], [330078.63, 9077.28]].map(([capital, interes], k) => [String(k + 1), { capital, interes }]));
// Pagos: cuota 1 rehabilitada (el débito del 16/11 y el del 26/11 rebotaron) → VEP 1717876020 pagado por Mercado Pago el 09/12, op. 193102815473
Object.assign(PLAN_AUT2_CUOTAS["1"], { fecha: "2026-12-09", pagado: 346306.45, diario: 42 });
async function aut_plan_w830182(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run;
  const cap = r2(Object.values(PLAN_AUT2_CUOTAS).reduce((a, c) => a + c.capital, 0));
  if (cap !== PLAN_AUT2.total || Object.values(PLAN_AUT2_CUOTAS).some(c => r2(c.capital + c.interes) !== 339155.91)) return { ok: false, error: "el cronograma no cierra", cap };
  const ya = await ex("account.move", "search_read", [[["ref", "=", PLAN_AUT2.ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name"] }) as Rec[];
  if (ya.length) return { ok: true, ya_existia: ya };
  const acc = await ex("account.account", "search_read", [[["code", "in", ["2.1.3.05.010", "5.5.1.01.040", PLAN_AUT2.cuenta]], ["company_ids", "in", [C]]]], { fields: ["id", "code"] }) as Rec[];
  const id: Rec = {}; for (const a of acc) id[a.code as string] = a.id;
  const g = await agrupar(ex, "account.move.line", [["account_id", "=", id["2.1.3.05.010"]], ["parent_state", "=", "posted"]], ["balance:sum"], []) as Rec[];
  const saldo = r2(-((g[0]?.balance as number) || 0)), dif = r2(PLAN_AUT2.total - saldo);
  if (saldo <= 0 || Math.abs(dif) > 150000) return { ok: false, error: "el saldo de Autónomos a pagar no es el esperado", saldo, dif };
  if (dry) return { ok: true, dry_run: true, saldo_autonomos: saldo, intereses_actualizacion: dif, plan: PLAN_AUT2.total, crea_cuenta: !id[PLAN_AUT2.cuenta] };
  if (!id[PLAN_AUT2.cuenta]) id[PLAN_AUT2.cuenta] = await ex("account.account", "create", [{ code: PLAN_AUT2.cuenta, name: PLAN_AUT2.nombre, account_type: "liability_current", reconcile: false, company_ids: [[6, 0, [C]]] }]);
  const L = (a: unknown, n: string, d: number, h: number) => [0, 0, { account_id: a, name: n, debit: d, credit: h, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }];
  const lineas = [L(id["2.1.3.05.010"], "Autónomos 12/2023–11/2024 y 05/2025–09/2026 que entran al plan W830182", saldo, 0)];
  if (dif > 0) lineas.push(L(id["5.5.1.01.040"], "Plan W830182 · resarcitorios al 22/10/2026 y actualización del aporte (consolidado ARCA − estimado)", dif, 0));
  if (dif < 0) lineas.push(L(id["5.5.1.01.040"], "Plan W830182 · diferencia a favor entre lo estimado y lo consolidado por ARCA", 0, -dif));
  lineas.push(L(id[PLAN_AUT2.cuenta], "Plan Mis Facilidades W830182 (RG 5321) consolidado 22/10/2026 · 20 cuotas de $339.155,91", 0, PLAN_AUT2.total));
  const diario = await ex("account.journal", "search_read", [[["company_id", "=", C], ["type", "=", "general"], ["code", "in", ["MISC", "VARIO", "Vario"]]]], { fields: ["id"] }) as Rec[];
  const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: diario[0].id, date: PLAN_AUT2.fecha, ref: PLAN_AUT2.ref, company_id: C, line_ids: lineas }]) as number;
  await ex("account.move", "action_post", [[mid]]);
  return { ok: true, asiento: (await ex("account.move", "read", [[mid], ["name", "date", "state", "amount_total"]]) as Rec[])[0], saldo_autonomos: saldo, intereses_actualizacion: dif };
}
async function aut_plan_cuota(body: Rec): Promise<Rec> {
  const w83 = body.plan === "W830182";
  const P = w83 ? { ref: PLAN_AUT2.ref, cuenta: PLAN_AUT2.cuenta, nro: "W830182", n: 20 } : { ref: PLAN_AUT.ref, cuenta: "2.1.3.05.030", nro: "W820473", n: 18 };
  const dry = !!body.dry_run; const n = String(body.cuota || ""); const c = (w83 ? PLAN_AUT2_CUOTAS : PLAN_AUT_CUOTAS)[n];
  if (!c || !c.fecha || !c.pagado || !c.diario) return { ok: false, error: "cuota sin pago cargado en la tabla" };
  const ref = `${P.ref}-C${n.padStart(2, "0")}`;
  const ya = await ex("account.move", "search_read", [[["ref", "=", ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name"] }) as Rec[];
  if (ya.length) return { ok: true, ya_existia: ya };
  const resarc = r2(c.pagado - c.capital - c.interes); if (resarc < 0) return { ok: false, error: "lo pagado es menor que la cuota" };
  const j = (await ex("account.journal", "read", [[c.diario], ["default_account_id"]]) as Rec[])[0];
  const acc = await ex("account.account", "search_read", [[["code", "in", [P.cuenta, "5.5.1.01.040"]], ["company_ids", "in", [C]]]], { fields: ["id", "code"] }) as Rec[];
  const id: Rec = {}; for (const a of acc) id[a.code as string] = a.id;
  if (dry) return { ok: true, dry_run: true, ref, capital: c.capital, interes: c.interes, resarcitorio: resarc, total: c.pagado };
  const g = `Plan ${P.nro} · cuota ${n}/${P.n}`;
  const L = (a: unknown, nm: string, d: number, h: number) => [0, 0, { account_id: a, name: nm, debit: d, credit: h, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }];
  const lineas = [L(id[P.cuenta], `${g} · capital`, c.capital, 0), L(id["5.5.1.01.040"], `${g} · interés financiero (2,75%)`, c.interes, 0)];
  if (resarc > 0) lineas.push(L(id["5.5.1.01.040"], `${g} · interés resarcitorio (2º vencimiento)`, resarc, 0));
  lineas.push(L(m2o(j.default_account_id), g, 0, c.pagado));
  const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: c.diario, date: c.fecha, ref, company_id: C, line_ids: lineas }]) as number;
  await ex("account.move", "action_post", [[mid]]);
  return { ok: true, asiento: (await ex("account.move", "read", [[mid], ["name", "date", "state", "amount_total"]]) as Rec[])[0] };
}

// Lote "iva_plan": consolidación del plan Mis Facilidades W633513 (09/09/2026): IVA de abril, mayo y junio
// (saldo a pagar de las F.2051) + intereses resarcitorios = 1.534.447,10 pasan a "Plan IVA a pagar".
// Las 8 cuotas de $216.292,51 (16/10/2026 → 16/05/2027, débito Santander) se registran al pagarse,
// separando capital e interés de financiación.
const PLAN_IVA = { ref: "PLAN-IVA-W633513", fecha: "2026-09-09", meses: ["IVA-2026-04", "IVA-2026-05", "IVA-2026-06"], capital: 1507786.83, intereses: 26660.27, total: 1534447.10 };
async function iva_plan(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run;
  const ya = await ex("account.move", "search_read", [[["ref", "=", PLAN_IVA.ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name"] }) as Rec[];
  if (ya.length) return { ok: true, ya_existia: ya };
  const liq = await ex("account.move.line", "search_read", [[["move_id.ref", "in", PLAN_IVA.meses], ["account_id.code", "=", "2.1.3.03.020"], ["parent_state", "=", "posted"]]], { fields: ["id", "credit", "reconciled", "move_id"] }) as Rec[];
  const suma = r2(liq.reduce((a, l) => a + (l.credit as number), 0));
  if (liq.length !== 3 || suma !== PLAN_IVA.capital || liq.some(l => l.reconciled)) return { ok: false, error: "las liquidaciones de abr/may/jun no están como se esperaba", suma, liq };
  if (r2(PLAN_IVA.capital + PLAN_IVA.intereses) !== PLAN_IVA.total) return { ok: false, error: "el plan no cierra" };
  const acc = await ex("account.account", "search_read", [[["code", "in", ["2.1.3.03.020", "5.5.1.01.040", "2.1.3.03.050"]], ["company_ids", "in", [C]]]], { fields: ["id", "code"] }) as Rec[];
  const id = Object.fromEntries(acc.map(a => [a.code, a.id]));
  if (dry) return { ok: true, dry_run: true, ...PLAN_IVA };
  const diario = await ex("account.journal", "search_read", [[["company_id", "=", C], ["type", "=", "general"], ["code", "in", ["MISC", "VARIO", "Vario"]]]], { fields: ["id"] }) as Rec[];
  const g = "Plan de facilidades ARCA W633513 — IVA abr/may/jun 2026";
  const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: diario[0].id, date: PLAN_IVA.fecha, ref: PLAN_IVA.ref, company_id: C, line_ids: [
    [0, 0, { account_id: id["2.1.3.03.020"], name: g + " · IVA saldo a pagar que entra al plan", debit: PLAN_IVA.capital, credit: 0, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }],
    [0, 0, { account_id: id["5.5.1.01.040"], name: g + " · intereses resarcitorios (abril 11.117,33 + mayo 15.542,94)", debit: PLAN_IVA.intereses, credit: 0, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }],
    [0, 0, { account_id: id["2.1.3.03.050"], name: g + " · deuda consolidada (8 cuotas de $216.292,51 desde el 16/10/2026)", debit: 0, credit: PLAN_IVA.total, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }],
  ] }]) as number;
  await ex("account.move", "action_post", [[mid]]);
  const lp = await ex("account.move.line", "search_read", [[["move_id", "=", mid], ["account_id", "=", id["2.1.3.03.020"]]]], { fields: ["id"] }) as Rec[];
  await ex("account.move.line", "reconcile", [[lp[0].id, ...liq.map(l => l.id)]]);
  const fin = await ex("account.move.line", "read", [liq.map(l => l.id), ["reconciled", "amount_residual"]]) as Rec[];
  return { ok: fin.every(f => f.reconciled), asiento: (await ex("account.move", "read", [[mid], ["name", "date", "state"]]) as Rec[])[0], liquidaciones: fin };
}

// Lote "aportes_titular" (14-oct-2026): deuda de Autónomos y Monotributo del titular según la CCMA de ARCA
// (calculada al 14/10/2026: total deudor 6.790.761,48 = capital 5.704.930,71 + accesorios 1.085.830,77).
// VELAZQUEZ factura desde el 10/03/2026 (FA-B 00004-00000001):
//  · todo lo anterior a marzo 2026 (Monotributo completo y Autónomos 08/2023–02/2026, etapa RST Cosmetics) va
//    contra Ajuste de resultados de ejercicios anteriores, con fecha 28/02/2026;
//  · Autónomos mar–sep 2026 = gasto del mes (153.985,59 c/u, obligación de la CCMA), y los intereses de esos
//    meses al 14/10 a Intereses fiscales. Octubre (156.541,75, vence 05/11) se registra al cerrar el mes.
const CTAS_APORTES = [
  { code: "2.1.3.05.010", name: "Autónomos a pagar (aportes del titular)", account_type: "liability_payable", reconcile: true },
  { code: "2.1.3.05.020", name: "Monotributo a pagar (régimen anterior)", account_type: "liability_payable", reconcile: true },
  { code: "5.3.1.01.150", name: "Aportes previsionales del titular (autónomos)", account_type: "expense", reconcile: false },
];
const AUT_MES = 153985.59;
const APORTES: { ref: string; fecha: string; lineas: { code: string; debe: number; haber: number; nombre: string }[] }[] = [
  { ref: "APORTES-TITULAR-PREVIOS", fecha: "2026-02-28", lineas: [
    { code: "3.3.1.01.030", debe: 5683509.12, haber: 0, nombre: "Deuda de Autónomos y Monotributo anterior a VELAZQUEZ (CCMA al 14/10/2026)" },
    { code: "2.1.3.05.010", debe: 0, haber: 4734639.52, nombre: "Autónomos 08/2023–02/2026 (capital 4.020.712,29 + intereses 713.927,23)" },
    { code: "2.1.3.05.020", debe: 0, haber: 948869.60, nombre: "Monotributo 07/2021–02/2026, régimen anterior (capital 606.319,29 + intereses 342.550,31)" },
  ] },
  ...["03", "04", "05", "06", "07", "08", "09"].map(m => ({ ref: `AUTONOMOS-2026-${m}`, fecha: `2026-${m}-${m === "04" || m === "06" || m === "09" ? "30" : "31"}`, lineas: [
    { code: "5.3.1.01.150", debe: AUT_MES, haber: 0, nombre: `Aporte de autónomos del titular ${m}/2026` },
    { code: "2.1.3.05.010", debe: 0, haber: AUT_MES, nombre: `Aporte de autónomos ${m}/2026 (vence el 5 del mes siguiente)` },
  ] })),
  { ref: "AUTONOMOS-INTERESES-2026-10-14", fecha: "2026-10-14", lineas: [
    { code: "5.5.1.01.040", debe: 29353.23, haber: 0, nombre: "Intereses resarcitorios de autónomos mar–sep 2026, calculados por ARCA al 14/10/2026" },
    { code: "2.1.3.05.010", debe: 0, haber: 29353.23, nombre: "Intereses resarcitorios de autónomos mar–sep 2026 al 14/10/2026" },
  ] },
];
async function aportes_titular(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const log: Rec[] = [];
  for (const a of CTAS_APORTES) {
    const ya = await ex("account.account", "search_read", [[["code", "=", a.code], ["company_ids", "in", [C]]]], { fields: ["id"] }) as Rec[];
    if (!ya.length) { log.push({ crear_cuenta: a.code }); if (!dry) await ex("account.account", "create", [{ ...a, company_ids: [[6, 0, [C]]] }]); }
  }
  for (const e of APORTES) {
    const d = r2(e.lineas.reduce((x, l) => x + l.debe, 0)), h = r2(e.lineas.reduce((x, l) => x + l.haber, 0));
    if (d !== h) return { ok: false, error: "no balancea " + e.ref };
    const ya = await ex("account.move", "search_read", [[["ref", "=", e.ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name"] }) as Rec[];
    if (ya.length) { log.push({ ya_existia: e.ref }); continue; }
    if (dry) { log.push({ asiento: e.ref, fecha: e.fecha, importe: d }); continue; }
    const accs = await ex("account.account", "search_read", [[["code", "in", e.lineas.map(l => l.code)], ["company_ids", "in", [C]]]], { fields: ["id", "code"] }) as Rec[];
    const id = Object.fromEntries(accs.map(x => [x.code, x.id]));
    const diario = await ex("account.journal", "search_read", [[["company_id", "=", C], ["type", "=", "general"], ["code", "in", ["MISC", "VARIO", "Vario"]]]], { fields: ["id"] }) as Rec[];
    const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: diario[0].id, date: e.fecha, ref: e.ref, company_id: C,
      line_ids: e.lineas.map(l => [0, 0, { account_id: id[l.code], name: l.nombre, debit: l.debe, credit: l.haber, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }]) }]) as number;
    await ex("account.move", "action_post", [[mid]]);
    log.push({ asiento: e.ref, ...(await ex("account.move", "read", [[mid], ["name", "date", "state"]]) as Rec[])[0] });
  }
  return { ok: true, dry_run: dry, log };
}

// Lote "pago_fecha" (6-nov-2026): corrige la fecha de pagos de proveedor ya conciliados, a la fecha real de la
// transferencia (desvincula, pasa a borrador, cambia fecha y memo, publica y vuelve a vincular con las mismas facturas).
const PAGOS_FECHA: Record<string, { fecha: string; memo: string }> = {
  "PBNK2/2026/00877": { fecha: "2026-06-19", memo: "FA-C 00002-00000034 · alquiler depto · transf. MP a Lisandro Redondo del 19/06" },
  "PBNK2/2026/00876": { fecha: "2026-06-29", memo: "FA-C 00002-00000035 · alquiler depto · transf. MP a Lisandro Redondo del 29/06" },
  "PBNK2/2026/00878": { fecha: "2026-07-10", memo: "FA-C 00002-00000042 · alquiler depto · transf. MP a Lisandro Redondo del 10/07" },
};
async function pago_fecha(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const out: Rec[] = [];
  for (const [nombre, n] of Object.entries(PAGOS_FECHA)) {
    const p = (await ex("account.payment", "search_read", [[["name", "=", nombre], ["company_id", "=", C]]], { fields: ["id", "date", "amount", "state", "move_id"] }) as Rec[])[0];
    if (!p) { out.push({ pago: nombre, error: "no existe" }); continue; }
    if (p.date === n.fecha) { out.push({ pago: nombre, ya_estaba: n.fecha }); continue; }
    const lp = (await ex("account.move.line", "search_read", [[["move_id", "=", m2o(p.move_id)], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id", "matched_credit_ids"] }) as Rec[])[0];
    const parc = (lp.matched_credit_ids as number[]).length ? await ex("account.partial.reconcile", "read", [lp.matched_credit_ids, ["credit_move_id"]]) as Rec[] : [];
    const contra = parc.map(x => m2o(x.credit_move_id) as number);
    const fila: Rec = { pago: nombre, importe: p.amount, de: p.date, a: n.fecha, vinculado_con: contra.length };
    if (dry) { out.push(fila); continue; }
    if (contra.length) await ex("account.move.line", "remove_move_reconcile", [[lp.id]]);
    await ex("account.payment", "action_draft", [[p.id]]);
    await ex("account.payment", "write", [[p.id], { date: n.fecha, memo: n.memo }]);
    await ex("account.payment", "action_post", [[p.id]]);
    const nl = (await ex("account.move.line", "search_read", [[["payment_id", "=", p.id], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id"] }) as Rec[])[0];
    if (contra.length) await ex("account.move.line", "reconcile", [[nl.id, ...contra]]);
    const f = (await ex("account.payment", "read", [[p.id], ["date", "state", "is_reconciled"]]) as Rec[])[0];
    out.push({ ...fila, estado: f.state, fecha: f.date, conciliado: f.is_reconciled });
  }
  return { ok: true, dry_run: dry, pagos: out };
}

// Lote "nc_orden" (6-nov-2026): ordena notas de crédito de proveedores SIN tocar importes ni IVA de lo presentado
// hasta septiembre. Pasos (body.paso): "ml_sep" · "ml_marzo" · "google_cuentas" · "google_2025" · "iva_nc" · "todo".
const lineaPagar = async (moveId: number) => (await ex("account.move.line", "search_read", [[["move_id", "=", moveId], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id", "amount_residual", "reconciled", "matched_debit_ids", "matched_credit_ids", "account_id", "partner_id"] }) as Rec[])[0];
const moveId = async (name: string) => ((await ex("account.move", "search_read", [[["name", "=", name], ["company_id", "=", C]]], { fields: ["id"] }) as Rec[])[0] || {}).id as number;
async function nc_orden(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const paso = String(body.paso || ""); const log: Rec[] = [];
  const todo = paso === "todo";
  // 1) NC-A 00057-00408160 (Doc. Ref 0057A00913274): el pago de esa factura se registró sin descontarla
  if (todo || paso === "ml_sep") {
    const fac = await moveId("FA-A 00057-00913274"), nc = await moveId("NC-A 00057-00408160");
    const pago = (await ex("account.payment", "search_read", [[["name", "=", "PBNK2/2026/01261"]]], { fields: ["id", "amount", "move_id"] }) as Rec[])[0];
    const lnc = await lineaPagar(nc);
    if (lnc.reconciled) log.push({ ml_sep: "ya estaba" });
    else if (dry) log.push({ ml_sep: { pago: pago.amount, nuevo: 2814422.91 } });
    else {
      const lfac = await lineaPagar(fac);
      const parc = await ex("account.partial.reconcile", "read", [lfac.matched_debit_ids, ["debit_move_id"]]) as Rec[];
      const otras = parc.map(p => m2o(p.debit_move_id) as number);
      await ex("account.move.line", "remove_move_reconcile", [[lfac.id]]);
      if (r2(pago.amount as number) !== 2814422.91) {
        await ex("account.payment", "action_draft", [[pago.id]]);
        await ex("account.payment", "write", [[pago.id], { amount: 2814422.91 }]);
        await ex("account.payment", "action_post", [[pago.id]]);
      }
      const lpago = (await ex("account.move.line", "search_read", [[["payment_id", "=", pago.id], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id"] }) as Rec[])[0];
      const ids = [...new Set([lfac.id as number, lpago.id as number, lnc.id as number, ...otras.filter(o => o !== lpago.id)])];
      await ex("account.move.line", "reconcile", [ids]);
      const f = await lineaPagar(fac); log.push({ ml_sep: { factura_saldo: f.amount_residual, pago: 2814422.91 } });
    }
  }
  // 2) las 3 NC de marzo de ML / MELI LOG aplican a facturas de FEBRERO (antes de VELAZQUEZ): se cierran contra ejercicios anteriores
  if (todo || paso === "ml_marzo") {
    const ref = "NC-ML-FEBRERO-PREVIAS";
    const ya = await ex("account.move", "search_read", [[["ref", "=", ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name"] }) as Rec[];
    if (ya.length) log.push({ ml_marzo: "ya existía " + ya[0].name });
    else {
      const ncs = ["NC-A 00058-00285188", "NC-A 00011-02191476", "NC-A 00001-01183975"];
      const ls: Rec[] = []; for (const n of ncs) { const l = await lineaPagar(await moveId(n)); if (!l.reconciled) ls.push({ ...l, nc: n }); }
      const tot = r2(ls.reduce((a, l) => a + (l.amount_residual as number), 0));
      if (dry) log.push({ ml_marzo: { ncs: ls.map(l => ({ nc: l.nc, abierto: l.amount_residual })), total: tot } });
      else if (ls.length) {
        const aj = (await ex("account.account", "search_read", [[["code", "=", "3.3.1.01.030"], ["company_ids", "in", [C]]]], { fields: ["id"] }) as Rec[])[0];
        const L = (a: unknown, p: unknown, nm: string, d: number, h: number) => [0, 0, { account_id: a, partner_id: p || false, name: nm, debit: d, credit: h, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }];
        const lineas = ls.map(l => L(m2o(l.account_id), m2o(l.partner_id), `${l.nc}: bonificación que aplica a una factura de febrero (Doc. Ref anterior a VELAZQUEZ)`, 0, l.amount_residual as number));
        lineas.push(L(aj.id, false, "Bonificaciones de ML/MELI LOG sobre facturas de febrero 2026, previas a VELAZQUEZ", tot, 0));
        const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: 34, date: "2026-03-31", ref, company_id: C, line_ids: lineas }]) as number;
        await ex("account.move", "action_post", [[mid]]);
        for (const l of ls) {
          const nl = (await ex("account.move.line", "search_read", [[["move_id", "=", mid], ["partner_id", "=", m2o(l.partner_id)], ["account_id", "=", m2o(l.account_id)], ["name", "ilike", String(l.nc)]]], { fields: ["id"] }) as Rec[])[0];
          await ex("account.move.line", "reconcile", [[l.id, nl.id]]);
        }
        log.push({ ml_marzo: (await ex("account.move", "read", [[mid], ["name", "amount_total"]]) as Rec[])[0] });
      }
    }
  }
  // 3) dos NC de Google cargadas en "Gastos administrativos varios": pasan a Publicidad (solo la cuenta del neto; IVA igual)
  if (todo || paso === "google_cuentas") {
    const pub = (await ex("account.account", "search_read", [[["code", "=", "5.2.1.01.060"], ["company_ids", "in", [C]]]], { fields: ["id"] }) as Rec[])[0];
    for (const n of ["NC-A 00011-00938029", "NC-A 00011-00952710"]) {
      const id = await moveId(n);
      const bl = await ex("account.move.line", "search_read", [[["move_id", "=", id], ["display_type", "=", "product"], ["account_id.code", "=", "5.3.1.01.990"]]], { fields: ["id", "balance"] }) as Rec[];
      if (!bl.length) { log.push({ [n]: "ya en Publicidad" }); continue; }
      if (dry) { log.push({ [n]: { pasa_a_publicidad: bl.map(b => b.balance) } }); continue; }
      const lp = await lineaPagar(id);
      const parc = (lp.matched_credit_ids as number[]).length ? await ex("account.partial.reconcile", "read", [lp.matched_credit_ids, ["credit_move_id"]]) as Rec[] : [];
      const contra = parc.map(p => m2o(p.credit_move_id) as number);
      try { await ex("account.move.line", "write", [bl.map(b => b.id), { account_id: pub.id }]); log.push({ [n]: "cuenta corregida (directo)" }); }
      catch (_) {
        if (contra.length) await ex("account.move.line", "remove_move_reconcile", [[lp.id]]);
        await ex("account.move", "button_draft", [[id]]);
        await ex("account.move.line", "write", [bl.map(b => b.id), { account_id: pub.id }]);
        await ex("account.move", "action_post", [[id]]);
        if (contra.length) { const nl = await lineaPagar(id); await ex("account.move.line", "reconcile", [[nl.id, ...contra]]); }
        log.push({ [n]: "cuenta corregida (borrador y vuelta a publicar)" });
      }
    }
  }
  // 4) saldo de Google Ads de 2025 (FA 0011-01115583 feb-25 3.721,05 − NC 0011-00807004 14,91 − NC 0011-00816856 79,70)
  if (todo || paso === "google_2025") {
    const ref = "GOOGLE-ADS-2025-PREVIO";
    const ya = await ex("account.move", "search_read", [[["ref", "=", ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name"] }) as Rec[];
    if (ya.length) log.push({ google_2025: "ya existía " + ya[0].name });
    else if (dry) log.push({ google_2025: 3626.44 });
    else {
      const aj = (await ex("account.account", "search_read", [[["code", "=", "3.3.1.01.030"], ["company_ids", "in", [C]]]], { fields: ["id"] }) as Rec[])[0];
      const g = "Google Ads (Rosaint Ads): saldo 2025 impago, anterior a VELAZQUEZ — FA-A 0011-01115583 (28/02/2025) $3.721,05 − NC-A 0011-00807004 $14,91 − NC-A 0011-00816856 $79,70";
      const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: 34, date: "2026-02-28", ref, company_id: C, line_ids: [
        [0, 0, { account_id: aj.id, name: g, debit: 3626.44, credit: 0, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }],
        [0, 0, { account_id: 703, partner_id: 2268, name: g, debit: 0, credit: 3626.44, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }]] }]) as number;
      await ex("account.move", "action_post", [[mid]]);
      log.push({ google_2025: (await ex("account.move", "read", [[mid], ["name", "date"]]) as Rec[])[0] });
    }
  }
  // 5) IVA de las NC de compra: el impuesto 188 (IVA 21% – Compras) mandaba el IVA de las NC a "IVA débito fiscal".
  //    Se corrige la configuración (hacia adelante) y solo las NC de OCTUBRE en adelante (no presentadas).
  if (todo || paso === "iva_nc") {
    const cred = (await ex("account.account", "search_read", [[["code", "=", "1.1.4.04.010"], ["company_ids", "in", [C]]]], { fields: ["id"] }) as Rec[])[0];
    const rep = (await ex("account.tax.repartition.line", "read", [[762], ["account_id", "document_type", "repartition_type"]]) as Rec[])[0];
    if (rep.document_type !== "refund" || rep.repartition_type !== "tax") return { ok: false, error: "la línea 762 no es la esperada", rep };
    if (m2o(rep.account_id) !== cred.id) { if (!dry) await ex("account.tax.repartition.line", "write", [[762], { account_id: cred.id }]); log.push({ config: "NC de compra → IVA crédito fiscal" }); }
    const tl = await ex("account.move.line", "search_read", [[["company_id", "=", C], ["parent_state", "=", "posted"], ["move_id.move_type", "=", "in_refund"], ["account_id.code", "=", "2.1.3.03.010"], ["date", ">=", "2026-10-01"]]], { fields: ["id", "move_id", "balance"] }) as Rec[];
    for (const t of tl) {
      const id = m2o(t.move_id) as number;
      if (dry) { log.push({ nc_octubre: (t.move_id as unknown[])[1], iva: t.balance }); continue; }
      const lp = await lineaPagar(id);
      const parc = [...(lp.matched_credit_ids as number[]).length ? await ex("account.partial.reconcile", "read", [lp.matched_credit_ids, ["credit_move_id"]]) as Rec[] : []];
      const contra = parc.map(p => m2o(p.credit_move_id) as number);
      try { await ex("account.move.line", "write", [[t.id], { account_id: cred.id }]); }
      catch (_) {
        if (contra.length) await ex("account.move.line", "remove_move_reconcile", [[lp.id]]);
        await ex("account.move", "button_draft", [[id]]);
        await ex("account.move.line", "write", [[t.id], { account_id: cred.id }]);
        await ex("account.move", "action_post", [[id]]);
        if (contra.length) { const nl = await lineaPagar(id); await ex("account.move.line", "reconcile", [[nl.id, ...contra]]); }
      }
      const f = await lineaPagar(id); log.push({ nc_octubre: (t.move_id as unknown[])[1], iva_a_credito: t.balance, saldo_nc: f.amount_residual });
    }
  }
  return { ok: true, dry_run: dry, log };
}

// Lote "alquiler_mes" (6-nov-2026): las facturas de alquiler sin comprobante (CSC) del mes, cargadas en borrador antes
// de pagarse, se validan con vencimiento el día 10 (Odoo les pone la fecha de carga si no tienen condición de pago).
const ALQ_MES: Record<string, { refs: string[]; vence: string }> = {
  "2026-11": { refs: ["Alquiler depto Mendoza 2776 - Noviembre 2026", "Alquiler galpón Gutenberg 1733 - Noviembre 2026"], vence: "2026-11-10" },
};
async function alquiler_mes(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const a = ALQ_MES[String(body.mes || "")];
  if (!a) return { ok: false, error: "mes fuera de la tabla ALQ_MES" };
  const ms = await ex("account.move", "search_read", [[["ref", "in", a.refs], ["company_id", "=", C], ["move_type", "=", "in_invoice"], ["state", "!=", "cancel"]]], { fields: ["id", "name", "ref", "state", "invoice_date_due", "amount_total", "journal_id"] }) as Rec[];
  const out: Rec[] = [];
  for (const m of ms) {
    if (m2o(m.journal_id) !== 56) { out.push({ ref: m.ref, error: "no es del diario Compras sin comprobante" }); continue; }
    if (dry) { out.push({ ref: m.ref, estado: m.state, vence: m.invoice_date_due, a: a.vence, importe: m.amount_total }); continue; }
    if (m.state === "draft") { await ex("account.move", "write", [[m.id], { invoice_date_due: a.vence }]); await ex("account.move", "action_post", [[m.id]]); }
    out.push((await ex("account.move", "read", [[m.id], ["name", "ref", "state", "invoice_date_due", "amount_total"]]) as Rec[])[0]);
  }
  return { ok: true, dry_run: dry, facturas: out };
}

// Lote "lisandro_cierre" (6-nov-2026): Diego pide que los $20.000 de diferencia "no existan" y que el alquiler dé 0,
// sin cargar ningún gasto aparte. Se anula la factura de comida CSC/2026/09/0003 (cargada por error) y el descuento
// de la parrilla (Pagos internos, no es plata real) queda en $30.000, que es lo que cierra la cuenta con los pagos reales.
async function lisandro_cierre(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const log: Rec[] = [];
  const com = (await ex("account.move", "search_read", [[["name", "=", "CSC/2026/09/0003"], ["partner_id", "=", 4260], ["company_id", "=", C]]], { fields: ["id", "state", "amount_total", "amount_residual"] }) as Rec[])[0];
  const parr = (await ex("account.payment", "search_read", [[["name", "=", "PINT/2026/00029"], ["partner_id", "=", 4260]]], { fields: ["id", "amount", "state", "move_id"] }) as Rec[])[0];
  if (!parr) return { ok: false, error: "no encuentro el descuento de la parrilla" };
  if (dry) return { ok: true, dry_run: true, anular: com ? { id: com.id, estado: com.state, importe: com.amount_total } : "no está", parrilla: { de: parr.amount, a: 30000 } };
  if (com && com.state !== "cancel") {
    if (r2(com.amount_residual as number) !== r2(com.amount_total as number)) return { ok: false, error: "la factura de comida tiene algo vinculado: revisar" };
    if (com.state === "posted") await ex("account.move", "button_draft", [[com.id]]);
    await ex("account.move", "button_cancel", [[com.id]]); log.push({ anulada: "CSC/2026/09/0003" });
  }
  if (body.modo === "pago105") {
    // a pedido de Diego: el pago MP del 22/09 se registra por $105.000 (en MP fueron $125.000) y la parrilla queda en $50.000
    const p = (await ex("account.payment", "search_read", [[["name", "=", "PBNK2/2026/01756"], ["partner_id", "=", 4260]]], { fields: ["id", "amount", "move_id"] }) as Rec[])[0];
    const sep = (await ex("account.move", "search_read", [[["name", "=", "CSC/2026/09/0002"], ["partner_id", "=", 4260]]], { fields: ["id"] }) as Rec[])[0];
    const lPay = async (pid: number) => (await ex("account.move.line", "search_read", [[["payment_id", "=", pid], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id"] }) as Rec[])[0];
    const lSep = (await ex("account.move.line", "search_read", [[["move_id", "=", sep.id], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id"] }) as Rec[])[0];
    await ex("account.move.line", "remove_move_reconcile", [[lSep.id]]);
    if (r2(p.amount as number) !== 105000) {
      await ex("account.payment", "action_draft", [[p.id]]);
      await ex("account.payment", "write", [[p.id], { amount: 105000 }]);
      await ex("account.payment", "action_post", [[p.id]]);
    }
    await ex("account.payment", "write", [[parr.id], { memo: "Pago alquiler depto septiembre 2026 - descontado por Lisandro (no salió de cuentas del negocio)" }]);
    const otros = await ex("account.payment", "search_read", [[["name", "in", ["PBNK2/2026/01755", "PINT/2026/00029"]], ["partner_id", "=", 4260]]], { fields: ["id"] }) as Rec[];
    const ids = [lSep.id, (await lPay(p.id as number)).id]; for (const o of otros) ids.push((await lPay(o.id as number)).id);
    await ex("account.move.line", "reconcile", [ids]); log.push({ pago_22_09: 105000 });
  } else if (r2(parr.amount as number) !== 30000) {
    const lp = (await ex("account.move.line", "search_read", [[["move_id", "=", m2o(parr.move_id)], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id", "matched_credit_ids"] }) as Rec[])[0];
    const parc = (lp.matched_credit_ids as number[]).length ? await ex("account.partial.reconcile", "read", [lp.matched_credit_ids, ["credit_move_id"]]) as Rec[] : [];
    const contra = parc.map(x => m2o(x.credit_move_id) as number);
    if (contra.length) await ex("account.move.line", "remove_move_reconcile", [[lp.id]]);
    await ex("account.payment", "action_draft", [[parr.id]]);
    await ex("account.payment", "write", [[parr.id], { amount: 30000, memo: "Descuento del alquiler de septiembre acordado con Lisandro (parrilla del Día del Amigo), neto según la cuenta de Diego" }]);
    await ex("account.payment", "action_post", [[parr.id]]);
    const nl = (await ex("account.move.line", "search_read", [[["payment_id", "=", parr.id], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id"] }) as Rec[])[0];
    if (contra.length) await ex("account.move.line", "reconcile", [[nl.id, ...contra]]);
    log.push({ parrilla: 30000 });
  }
  const abiertos = await ex("account.move.line", "search_read", [[["partner_id", "=", 4260], ["account_id.code", "=", "2.1.1.01.050"], ["parent_state", "=", "posted"], ["reconciled", "=", false], ["amount_residual", "!=", 0]]], { fields: ["move_id", "amount_residual"] }) as Rec[];
  return { ok: true, log, abiertos };
}

// Lote "conciliar_neto" (6-nov-2026): vincula entre sí TODOS los renglones abiertos de un contacto en una cuenta
// de deuda, solo si netean exactamente 0 (no inventa diferencias). Body: { partner, cuenta: "2.1.1.01.050", dry_run }.
async function conciliar_neto(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const partner = Number(body.partner); const code = String(body.cuenta || "");
  if (!partner || !code) return { ok: false, error: "faltan partner y cuenta" };
  const ls = await ex("account.move.line", "search_read", [[["company_id", "=", C], ["partner_id", "=", partner], ["account_id.code", "=", code], ["parent_state", "=", "posted"], ["reconciled", "=", false], ["amount_residual", "!=", 0]]],
    { fields: ["id", "move_id", "date", "amount_residual"] }) as Rec[];
  const neto = r2(ls.reduce((a, l) => a + (l.amount_residual as number), 0));
  const fila = { renglones: ls.map(l => ({ asiento: Array.isArray(l.move_id) ? (l.move_id as unknown[])[1] : l.move_id, fecha: l.date, abierto: l.amount_residual })), neto };
  if (ls.length < 2 || neto !== 0) return { ok: false, error: "no netea 0: no se vincula", ...fila };
  if (!dry) await ex("account.move.line", "reconcile", [ls.map(l => l.id)]);
  return { ok: true, dry_run: dry, ...fila };
}

// Lote "lisandro_ajuste" (6-nov-2026): con el extracto del Santander, el pago del 10/08 a Lisandro fue de $250.000
// (no $200.000) y cubre entera la FA-C 00002-00000047. Se anula la compensación de $30.000 "a confirmar"
// (PINT/2026/00030), el pago del Santander pasa a $250.000 contra la FA-C 47, y la parrilla del 20/07 ($50.000,
// descontada por Lisandro) se aplica a septiembre; lo que sobre queda como saldo a favor de Diego.
async function lisandro_ajuste(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const log: Rec[] = [];
  const pago = async (n: string) => (await ex("account.payment", "search_read", [[["name", "=", n], ["company_id", "=", C], ["partner_id", "=", 4260]]], { fields: ["id", "amount", "state", "move_id"] }) as Rec[])[0];
  const lineaDeuda = async (moveId: number) => (await ex("account.move.line", "search_read", [[["move_id", "=", moveId], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id", "amount_residual", "reconciled"] }) as Rec[])[0];
  const comp = await pago("PINT/2026/00030"), parr = await pago("PINT/2026/00029"), stder = await pago("PBNK1/2026/00007");
  const fac47 = (await ex("account.move", "search_read", [[["name", "=", "FA-C 00002-00000047"], ["partner_id", "=", 4260]]], { fields: ["id"] }) as Rec[])[0];
  const sep = (await ex("account.move", "search_read", [[["name", "=", "CSC/2026/09/0002"], ["partner_id", "=", 4260]]], { fields: ["id"] }) as Rec[])[0];
  if (!parr || !stder || !fac47 || !sep) return { ok: false, error: "no encuentro los pagos o facturas esperados" };
  if (dry) return { ok: true, dry_run: true, anular: comp ? { id: comp.id, importe: comp.amount, estado: comp.state } : "ya anulado", santander: { importe: stder.amount, nuevo: 250000 }, parrilla: parr.amount };
  // 1) anular la compensación de $30.000
  if (comp && comp.state !== "canceled") {
    const l = await lineaDeuda(m2o(comp.move_id) as number); if (l.reconciled || (l.amount_residual as number) === 0) await ex("account.move.line", "remove_move_reconcile", [[l.id]]);
    await ex("account.payment", "action_draft", [[comp.id]]); await ex("account.payment", "action_cancel", [[comp.id]]);
    log.push({ anulado: "PINT/2026/00030" });
  }
  // 2) desvincular parrilla y Santander de la FA-C 47
  const lp = await lineaDeuda(m2o(parr.move_id) as number), ls = await lineaDeuda(m2o(stder.move_id) as number);
  await ex("account.move.line", "remove_move_reconcile", [[lp.id, ls.id]]);
  // 3) Santander a $250.000 contra la FA-C 47
  if (r2(stder.amount as number) !== 250000) {
    await ex("account.payment", "action_draft", [[stder.id]]);
    await ex("account.payment", "write", [[stder.id], { amount: 250000, memo: "FA-C 00002-00000047 - Santander «pago de honorarios» a Lisandro del 10/08 (según extracto)" }]);
    await ex("account.payment", "action_post", [[stder.id]]);
  }
  const ls2 = (await ex("account.move.line", "search_read", [[["payment_id", "=", stder.id], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id"] }) as Rec[])[0];
  const l47 = await lineaDeuda(fac47.id as number);
  await ex("account.move.line", "reconcile", [[ls2.id, l47.id]]);
  // 4) parrilla contra septiembre
  const lsep = await lineaDeuda(sep.id as number);
  await ex("account.payment", "write", [[parr.id], { memo: "Parte de Lisandro de la parrilla del Día del Amigo (20/07), pagada por Diego y descontada del alquiler" }]);
  await ex("account.move.line", "reconcile", [[lp.id, lsep.id]]);
  const fin = await ex("account.move.line", "read", [[l47.id, lsep.id, lp.id], ["move_id", "amount_residual", "reconciled"]]) as Rec[];
  return { ok: true, log, lineas: fin };
}

// Lote "conciliar_sueldos" (5-nov-2026): vincula cada pago de sueldo/cadetería con el devengamiento del MES que
// dice su referencia ("Pago parcial Daiana Mayo" → "Sueldos Mayo 2026"), persona por persona. Si los pagos del mes
// suman lo devengado, el mes queda conciliado completo; si suman menos (el mes en curso), queda parcial con el saldo
// pendiente en el devengamiento. Nunca vincula pagos que suman MÁS que el mes ni pagos sin mes: los informa.
// Además cierra enteras las cuentas que netean 0 (deuda vieja de cadeterías y Autónomos a pagar que pasó a los planes).
// Se puede correr todos los meses después de cargar los pagos.
const MESES_ES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const mesDe = (t: unknown) => { const s = String(t || "").toLowerCase(); const i = MESES_ES.findIndex(m => s.includes(m)); return i < 0 ? 0 : i + 1; };
async function conciliar_sueldos(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const out: Rec[] = []; const avisos: Rec[] = [];
  const abiertos = async (cta: number) => await ex("account.move.line", "search_read", [[["account_id", "=", cta], ["company_id", "=", C], ["parent_state", "=", "posted"], ["reconciled", "=", false], ["amount_residual", "!=", 0]]],
    { fields: ["id", "partner_id", "ref", "date", "debit", "credit", "amount_residual", "move_id"], order: "date, id" }) as Rec[];
  const nombre = (l: Rec) => Array.isArray(l.partner_id) ? (l.partner_id as unknown[])[1] : "(sin contacto)";
  // 1) por mes: Sueldos a pagar (717) y Cadeterías a pagar (944)
  for (const cta of [717, 944]) {
    const ls = await abiertos(cta); const porP: Record<string, Rec[]> = {};
    for (const l of ls) (porP[String(m2o(l.partner_id) || 0)] ||= []).push(l);
    for (const lp of Object.values(porP)) {
      const devs = lp.filter(l => (l.amount_residual as number) < 0), pagos = lp.filter(l => (l.amount_residual as number) > 0);
      const ultimo = devs.length ? devs[devs.length - 1].id : 0;
      const grupos = new Map<number, Rec[]>();
      for (const p of pagos) {
        const m = mesDe(p.ref); const y = String(p.date).slice(0, 4);
        // el devengamiento del mismo mes, del año del pago o del anterior (diciembre se paga en enero)
        const d = devs.filter(x => mesDe(x.ref) === m && (String(x.date).slice(0, 4) === y || Number(String(x.date).slice(0, 4)) === Number(y) - 1)).pop();
        if (!m || !d) { avisos.push({ cuenta: cta, persona: nombre(p), pago_sin_mes: p.ref, fecha: p.date, importe: p.amount_residual }); continue; }
        (grupos.get(d.id as number) || grupos.set(d.id as number, []).get(d.id as number)!).push(p);
      }
      for (const d of devs) {
        const ps = grupos.get(d.id as number) || []; if (!ps.length) continue;
        const debe = r2(-(d.amount_residual as number)), pagado = r2(ps.reduce((a, p) => a + (p.amount_residual as number), 0));
        const fila: Rec = { cuenta: cta, persona: nombre(d), mes: d.ref, devengado: debe, pagado, pagos: ps.length, queda: r2(debe - pagado) };
        if (pagado > debe) { avisos.push({ ...fila, error: "los pagos del mes suman más que lo devengado: no se vincula" }); continue; }
        if (pagado < debe && d.id !== ultimo) { avisos.push({ ...fila, error: "mes viejo con pagos de menos: no se vincula, revisar" }); continue; }
        if (!dry) await ex("account.move.line", "reconcile", [[d.id, ...ps.map(p => p.id)]]);
        out.push({ ...fila, estado: pagado === debe ? "completo" : "parcial" });
      }
    }
  }
  // 2) cuentas que se cierran enteras (netean 0 por contacto): deuda vieja de cadeterías (945) y Autónomos a pagar (951)
  for (const cta of [945, 951]) {
    const ls = await abiertos(cta); const porP: Record<string, Rec[]> = {};
    for (const l of ls) (porP[String(m2o(l.partner_id) || 0)] ||= []).push(l);
    for (const lp of Object.values(porP)) {
      const neto = r2(lp.reduce((a, l) => a + (l.amount_residual as number), 0));
      const fila: Rec = { cuenta: cta, persona: nombre(lp[0]), renglones: lp.length, neto };
      if (neto !== 0 || lp.length < 2) { avisos.push({ ...fila, error: "no netea 0: no se vincula" }); continue; }
      if (!dry) await ex("account.move.line", "reconcile", [lp.map(l => l.id)]);
      out.push({ ...fila, estado: "completo" });
    }
  }
  return { ok: true, dry_run: dry, vinculados: out, avisos };
}

// Lote "sueldo_ajuste" (5-nov-2026): corrige el importe de una persona dentro del devengamiento mensual de sueldos
// (un solo asiento "Sueldos <Mes> <Año>" con los tres), sin crear otro asiento: pasa a borrador, cambia el renglón
// de gasto y el de Sueldos a pagar de esa persona y vuelve a publicar. Solo si ningún renglón está conciliado.
const SUELDO_AJUSTES: Record<string, { asiento: string; partner: number; de: number; a: number; detalle: string }> = {
  "daiana_2026_10": { asiento: "Vario/2026/10/0010", partner: 2277, de: 570000, a: 646000, detalle: "Sueldos Octubre 2026 · 95 h × $6.800 (aumento desde octubre)" },
};
async function sueldo_ajuste(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const a = SUELDO_AJUSTES[String(body.nombre || "")];
  if (!a) return { ok: false, error: "ajuste fuera de la tabla SUELDO_AJUSTES" };
  const mv = await ex("account.move", "search_read", [[["name", "=", a.asiento], ["company_id", "=", C]]], { fields: ["id", "state", "ref"] }) as Rec[];
  if (mv.length !== 1) return { ok: false, error: "no encuentro el asiento" };
  const ls = await ex("account.move.line", "search_read", [[["move_id", "=", mv[0].id], ["partner_id", "=", a.partner]]], { fields: ["id", "account_id", "debit", "credit", "reconciled"] }) as Rec[];
  const gasto = ls.find(l => (l.debit as number) > 0), pasivo = ls.find(l => (l.credit as number) > 0 && m2o(l.account_id) === 717);
  if (ls.length !== 2 || !gasto || !pasivo) return { ok: false, error: "los renglones de la persona no están como se esperaba", ls };
  if (r2(gasto.debit as number) === a.a && r2(pasivo.credit as number) === a.a) return { ok: true, ya_estaba: true };
  if (r2(gasto.debit as number) !== a.de || r2(pasivo.credit as number) !== a.de) return { ok: false, error: "el importe actual no es el esperado", ls };
  if (ls.some(l => l.reconciled)) return { ok: false, error: "hay renglones conciliados" };
  if (dry) return { ok: true, dry_run: true, asiento: a.asiento, de: a.de, a: a.a, diferencia: r2(a.a - a.de) };
  if (mv[0].state === "posted") await ex("account.move", "button_draft", [[mv[0].id]]);
  await ex("account.move", "write", [[mv[0].id], { line_ids: [[1, gasto.id, { debit: a.a, name: a.detalle }], [1, pasivo.id, { credit: a.a, name: a.detalle }]] }]);
  await ex("account.move", "action_post", [[mv[0].id]]);
  const fin = await ex("account.move", "read", [[mv[0].id], ["name", "state", "amount_total"]]) as Rec[];
  const nl = await ex("account.move.line", "read", [[gasto.id, pasivo.id], ["debit", "credit", "name"]]) as Rec[];
  return { ok: fin[0].state === "posted", asiento: fin[0], renglones: nl };
}

// Lote "aut_mes" (5-nov-2026): aporte mensual de autónomos del titular que va POR FUERA de los planes
// (de octubre 2026 en adelante, vence el día 5 del mes siguiente). Por cada mes: devengamiento al último día
// del mes (Debe 5.3.1.01.150 / Haber 2.1.3.05.010) y, si ya se pagó, el pago desde el diario indicado
// (Debe 2.1.3.05.010 / Haber cuenta del diario), conciliados entre sí. Sumar cada mes nuevo a la tabla.
const AUT_MESES: Record<string, { importe: number; devengo: string; pago?: { fecha: string; diario: number; importe: number; detalle: string } }> = {
  "2026-10": { importe: 156541.75, devengo: "2026-10-31", pago: { fecha: "2026-11-05", diario: 42, importe: 156541.75, detalle: "Mercado Pago op. 186951616991" } },
  "2026-11": { importe: 159563, devengo: "2026-11-30", pago: { fecha: "2026-12-09", diario: 42, importe: 159563, detalle: "VEP 1717894052, Mercado Pago op. 193105395441" } },
};
async function aut_mes(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const mes = String(body.mes || ""); const a = AUT_MESES[mes];
  if (!a) return { ok: false, error: "mes fuera de la tabla AUT_MESES" };
  const [y, m] = mes.split("-"); const etq = `${m}/${y}`;
  const acc = await ex("account.account", "search_read", [[["code", "in", ["5.3.1.01.150", "2.1.3.05.010"]], ["company_ids", "in", [C]]]], { fields: ["id", "code"] }) as Rec[];
  const id: Rec = {}; for (const x of acc) id[x.code as string] = x.id;
  if (!id["5.3.1.01.150"] || !id["2.1.3.05.010"]) return { ok: false, error: "faltan cuentas de aportes" };
  const L = (ac: unknown, nm: string, d: number, h: number) => [0, 0, { account_id: ac, name: nm, debit: d, credit: h, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }];
  const log: Rec[] = []; const lineas: number[] = [];
  const ref1 = `AUTONOMOS-${mes}`;
  let ya = await ex("account.move", "search_read", [[["ref", "=", ref1], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["id", "name"] }) as Rec[];
  if (ya.length) log.push({ ya_existia: ya[0].name });
  else if (dry) log.push({ devengo: ref1, fecha: a.devengo, importe: a.importe });
  else {
    const diario = await ex("account.journal", "search_read", [[["company_id", "=", C], ["type", "=", "general"], ["code", "in", ["MISC", "VARIO", "Vario"]]]], { fields: ["id"] }) as Rec[];
    const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: diario[0].id, date: a.devengo, ref: ref1, company_id: C, line_ids: [
      L(id["5.3.1.01.150"], `Aporte de autónomos del titular ${etq}`, a.importe, 0),
      L(id["2.1.3.05.010"], `Aporte de autónomos ${etq} (vence el 5 del mes siguiente)`, 0, a.importe)] }]) as number;
    await ex("account.move", "action_post", [[mid]]);
    ya = await ex("account.move", "read", [[mid], ["id", "name", "date", "state"]]) as Rec[]; log.push({ devengo: ya[0] });
  }
  if (ya.length) lineas.push(...(await ex("account.move.line", "search_read", [[["move_id", "=", ya[0].id], ["account_id", "=", id["2.1.3.05.010"]]]], { fields: ["id"] }) as Rec[]).map(l => l.id as number));
  if (a.pago) {
    if (r2(a.pago.importe) !== r2(a.importe)) return { ok: false, error: "el pago no coincide con el aporte (sumar intereses a mano)" };
    const ref2 = `${ref1}-PAGO`;
    let yp = await ex("account.move", "search_read", [[["ref", "=", ref2], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["id", "name"] }) as Rec[];
    if (yp.length) log.push({ ya_existia: yp[0].name });
    else if (dry) log.push({ pago: ref2, fecha: a.pago.fecha, diario: a.pago.diario, importe: a.pago.importe });
    else {
      const j = (await ex("account.journal", "read", [[a.pago.diario], ["default_account_id"]]) as Rec[])[0];
      const g = `Pago VEP autónomos ${mes} · ${a.pago.detalle}`;
      const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: a.pago.diario, date: a.pago.fecha, ref: ref2, company_id: C, line_ids: [
        L(id["2.1.3.05.010"], g, a.pago.importe, 0), L(m2o(j.default_account_id), g, 0, a.pago.importe)] }]) as number;
      await ex("account.move", "action_post", [[mid]]);
      yp = await ex("account.move", "read", [[mid], ["id", "name", "date", "state"]]) as Rec[]; log.push({ pago: yp[0] });
    }
    if (yp.length) lineas.push(...(await ex("account.move.line", "search_read", [[["move_id", "=", yp[0].id], ["account_id", "=", id["2.1.3.05.010"]]]], { fields: ["id"] }) as Rec[]).map(l => l.id as number));
  }
  if (!dry && lineas.length === 2) {
    const st = await ex("account.move.line", "read", [lineas, ["reconciled"]]) as Rec[];
    if (!st.every(s => s.reconciled)) await ex("account.move.line", "reconcile", [lineas]);
    log.push({ conciliado: (await ex("account.move.line", "read", [lineas, ["reconciled"]]) as Rec[]).every(s => s.reconciled) });
  }
  return { ok: true, dry_run: dry, mes, log };
}

async function compras_b(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const b = COMPRAS_B[String(body.nombre || "")];
  if (!b) return { ok: false, error: "par fuera de la tabla" };
  const pr = await ex("res.partner", "search_read", [[["vat", "in", [b.partner_vat, b.partner_vat.replace(/\D/g, "")]]]], { fields: ["id", "name"] }) as Rec[];
  if (pr.length !== 1) return { ok: false, error: "no encuentro el proveedor (cargá primero la factura A)" };
  const partner = pr[0].id as number;
  const prod = await ex("product.product", "search_read", [[["default_code", "=", b.producto]]], { fields: ["id"] }) as Rec[];
  for (const n of [b.fa.numero, b.nc.numero]) {
    const dup = await ex("account.move", "search_read", [[["partner_id", "=", partner], ["name", "ilike", n], ["move_type", "in", ["in_invoice", "in_refund"]], ["state", "!=", "cancel"]]], { fields: ["name"] }) as Rec[];
    if (dup.length) return { ok: false, error: "ya está cargado", dup };
  }
  if (dry) return { ok: true, dry_run: true, proveedor: pr[0].name, b };
  const crear = async (tipo: "in_invoice" | "in_refund", doc: number, d: { numero: string; fecha: string; total: number }, revierte?: number) => {
    const vals: Rec = { move_type: tipo, partner_id: partner, journal_id: 33, l10n_latam_document_type_id: doc, l10n_latam_document_number: d.numero,
      invoice_date: d.fecha, date: d.fecha, company_id: C, invoice_line_ids: [[0, 0, { product_id: prod[0].id, quantity: 1, price_unit: d.total, tax_ids: [[6, 0, [178]]] }]] };
    if (revierte) vals.reversed_entry_id = revierte;
    const id = await ex("account.move", "create", [vals]) as number;
    const m = (await ex("account.move", "read", [[id], ["amount_total", "amount_tax"]]) as Rec[])[0];
    if (m.amount_total !== d.total || m.amount_tax !== 0) throw new Error(`${d.numero}: total ${m.amount_total} / impuestos ${m.amount_tax}; quedó en BORRADOR`);
    await ex("account.move", "action_post", [[id]]);
    return id;
  };
  const fa = await crear("in_invoice", 6, b.fa);
  const nc = await crear("in_refund", 8, b.nc, fa);
  const term = await ex("account.move.line", "search_read", [[["move_id", "in", [fa, nc]], ["display_type", "=", "payment_term"]]], { fields: ["id"] }) as Rec[];
  await ex("account.move.line", "reconcile", [term.map(t => t.id)]);
  const fin = await ex("account.move", "read", [[fa, nc], ["name", "state", "amount_total", "amount_residual", "payment_state"]]) as Rec[];
  return { ok: true, comprobantes: fin };
}

// Lote "honorarios" (5-nov-2026): facturas de honorarios de profesionales EXTERNOS (estudio contable, legales) y sus pagos.
// Orden armado con Diego:
//   · Cuenta 5.3.1.01.160 "Honorarios profesionales externos" (Gastos Administrativos). Es la ex 5.4.1.01.110
//     "Honorarios profesionales" (id 937), que estaba mal ubicada dentro de Impuestos / Tasas municipales y sin uso:
//     se recodifica y renombra (no hay asientos que mover). La 5.3.1.01.110 "Honorarios Administración" queda para
//     el personal que cobra por honorarios (Lucía), y la 5.1.2.01.110 para producción (Daiana).
//   · Concepto [GA18] "Honorarios estudio contable": servicio, solo compra, categoría GASTOS OPERATIVOS / Administración,
//     IVA 21% compras por defecto (si el estudio factura A); en factura C el renglón va con IVA No Aplica (178).
//   · La factura se carga como las demás FA-C: diario 33, tipo (11) FACTURAS C. Pagos por Mercado Pago (diario 42,
//     método 22 "Manual"), memo = nombre de la factura. Idempotente: no duplica la factura ni un pago ya registrado
//     (mismo proveedor + fecha + importe).
const CTA_HON_EXT = { id: 937, code: "5.3.1.01.160", name: "Honorarios profesionales externos" };
const PROD_HON = { code: "GA18", name: "Honorarios estudio contable" };
type Honorario = { partner: number; resp_afip: number; numero: string; fecha: string; vto: string; total: number; detalle: string;
  pagos: { fecha: string; importe: number; diario: number; metodo: number }[] };
const HONORARIOS: Record<string, Honorario> = {
  // Luciano Ruani (CUIT 20-24586409-5, partner 1929), contador hasta sep-2026. FA-C 00003-00000181 del 20/10/2026,
  // vto 22/10, CAE 86439006986559: "Honorarios profesionales enero 2026 a agosto 2026" = $700.000 (la deuda de octubre).
  // En la factura figura como IVA Sujeto Exento (4); en Odoo estaba como Monotributo (6).
  // Pago 05/11/2026 $300.000 por Mercado Pago (usuario MP 86429074). Quedan $400.000.
  "ruani_181": { partner: 1929, resp_afip: 4, numero: "00003-00000181", fecha: "2026-10-20", vto: "2026-10-22", total: 700000,
    detalle: "Honorarios profesionales enero a agosto 2026",
    // 19/11/2026 $100.000 por MP (operación 189396592781, usuario 86429074). Quedan $300.000.
    pagos: [{ fecha: "2026-11-05", importe: 300000, diario: 42, metodo: 22 }, { fecha: "2026-11-19", importe: 100000, diario: 42, metodo: 22 }] },
};
async function honorarios_ordenar(dry: boolean): Promise<Rec> {
  const acc = (await ex("account.account", "read", [[CTA_HON_EXT.id], ["code", "name"]]) as Rec[])[0];
  const usos = await ex("account.move.line", "search_count", [[["account_id", "=", CTA_HON_EXT.id]]]) as number;
  const prod = await ex("product.product", "search_read", [[["default_code", "=", PROD_HON.code]]], { fields: ["id", "name"], context: { active_test: false } }) as Rec[];
  const plan = { cuenta: { antes: acc, despues: CTA_HON_EXT, usos }, producto: prod.length ? prod[0] : "crear " + PROD_HON.code };
  if (dry) return plan;
  if (acc.code !== CTA_HON_EXT.code || acc.name !== CTA_HON_EXT.name) {
    if (acc.code !== "5.4.1.01.110" && acc.code !== CTA_HON_EXT.code) throw new Error("la cuenta 937 no es la esperada: " + acc.code);
    await ex("account.account", "write", [[CTA_HON_EXT.id], { code: CTA_HON_EXT.code, name: CTA_HON_EXT.name }]);
  }
  if (!prod.length) {
    await ex("product.product", "create", [{ name: PROD_HON.name, default_code: PROD_HON.code, type: "service", purchase_ok: true, sale_ok: false,
      categ_id: 3, purchase_method: "purchase", property_account_expense_id: CTA_HON_EXT.id, supplier_taxes_id: [[6, 0, [TAX_IVA]]], taxes_id: [[6, 0, []]] }]);
  }
  return plan;
}
async function honorarios(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const f = HONORARIOS[String(body.nombre || "")];
  if (!f) return { ok: false, error: "comprobante fuera de la tabla" };
  const orden = await honorarios_ordenar(dry);
  const prod = await ex("product.product", "search_read", [[["default_code", "=", PROD_HON.code]]], { fields: ["id"] }) as Rec[];
  const acc = CTA_HON_EXT.id;
  const p = (await ex("res.partner", "read", [[f.partner], ["name", "l10n_ar_afip_responsibility_type_id"]]) as Rec[])[0];
  if (!dry && m2o(p.l10n_ar_afip_responsibility_type_id) !== f.resp_afip) await ex("res.partner", "write", [[f.partner], { l10n_ar_afip_responsibility_type_id: f.resp_afip }]);
  const nombreFc = "FA-C " + f.numero;
  let mv = await ex("account.move", "search_read", [[["partner_id", "=", f.partner], ["name", "=", nombreFc], ["move_type", "=", "in_invoice"], ["state", "!=", "cancel"]]], { fields: ["id", "name", "state", "amount_total", "amount_residual"] }) as Rec[];
  const pagosYa = await ex("account.payment", "search_read", [[["partner_id", "=", f.partner], ["payment_type", "=", "outbound"], ["state", "!=", "canceled"]]], { fields: ["name", "date", "amount", "memo"] }) as Rec[];
  const faltan = f.pagos.filter(p => !pagosYa.some(y => y.date === p.fecha && r2(y.amount as number) === p.importe));
  if (dry) return { ok: true, dry_run: true, orden, proveedor: p, factura_ya: mv, pagos_ya: pagosYa, pagos_a_cargar: faltan };
  if (prod.length !== 1) return { ok: false, error: "no encuentro el producto " + PROD_HON.code };
  if (!mv.length) {
    const id = await ex("account.move", "create", [{ move_type: "in_invoice", partner_id: f.partner, journal_id: 33, l10n_latam_document_type_id: 11,
      l10n_latam_document_number: f.numero, invoice_date: f.fecha, date: f.fecha, invoice_date_due: f.vto, company_id: C,
      invoice_line_ids: [[0, 0, { product_id: prod[0].id, name: "[" + PROD_HON.code + "] " + f.detalle, account_id: acc, quantity: 1, price_unit: f.total, tax_ids: [[6, 0, [178]]] }]] }]) as number;
    const chk = (await ex("account.move", "read", [[id], ["amount_total", "amount_tax", "currency_id"]]) as Rec[])[0];
    const lin = await ex("account.move.line", "search_read", [[["move_id", "=", id], ["display_type", "=", "product"]]], { fields: ["account_id"] }) as Rec[];
    if (r2(chk.amount_total as number) !== f.total || r2(chk.amount_tax as number) !== 0 || m2o(chk.currency_id) !== 18 || lin.some(l => m2o(l.account_id) !== acc)) return { ok: false, error: "no cerró exacto; quedó en BORRADOR", id, chk, lin };
    await ex("account.move", "action_post", [[id]]);
    mv = await ex("account.move", "read", [[id], ["id", "name", "state", "amount_total", "amount_residual"]]) as Rec[];
  }
  const fid = mv[0].id as number;
  if (mv[0].name !== nombreFc) return { ok: false, error: "el nombre de la factura no es el esperado", mv };
  const ctx = { active_model: "account.move", active_ids: [fid] };
  for (const p of faltan) {
    const wid = await ex("account.payment.register", "create", [{ journal_id: p.diario, payment_method_line_id: p.metodo, payment_date: p.fecha, amount: p.importe,
      payment_difference_handling: "open", communication: nombreFc }], { context: ctx }) as number;
    await ex("account.payment.register", "action_create_payments", [[wid]], { context: ctx });
  }
  const fin = (await ex("account.move", "read", [[fid], ["name", "state", "invoice_date", "amount_total", "amount_residual", "payment_state"]]) as Rec[])[0];
  return { ok: fin.state === "posted" && r2(fin.amount_residual as number) === r2(f.total - f.pagos.reduce((a, p) => a + p.importe, 0)), comprobante: fin, pagos_cargados: faltan.length };
}

// Lote "honorarios_previos" (5-nov-2026): deuda VIEJA con el estudio contable que se pagó desde Mercado Pago sin factura
// a VELAZQUEZ (honorarios atrasados, mucho de RST). Mismo criterio que Autónomos/Monotributo anteriores (APORTES-TITULAR-PREVIOS):
//   · Asiento al 28/02/2026 (antes de que VELAZQUEZ se lleve en Odoo): Debe 3.3.1.01.030 Ajuste de resultados de ejercicios
//     anteriores / Haber 2.1.1.01.010 Proveedores con el partner del estudio. No es gasto de 2026: el gasto 2026 es la factura C.
//   · Cada transferencia = pago a proveedor por Mercado Pago (diario 42, método 22 "Manual"), como los demás, conciliado
//     contra esa deuda. Así la cuenta corriente del estudio muestra todo: deuda vieja + factura, pagos, y saldo.
// Idempotente: el asiento por ref, los pagos por proveedor + fecha + importe.
const HON_PREVIOS: Record<string, { partner: number; ref: string; fecha: string; glosa: string; pagos: [string, number][] }> = {
  // Luciano Ruani: transferencias al usuario MP 86429074 entre marzo y septiembre 2026 (API de Mercado Pago, verificadas 5/11).
  "ruani": { partner: 1929, ref: "HONORARIOS-RUANI-PREVIOS", fecha: "2026-02-28",
    glosa: "Honorarios estudio contable Ruani anteriores, sin factura a VELAZQUEZ (incluye deuda de RST)",
    pagos: [["2026-03-16", 160000], ["2026-03-25", 50000], ["2026-04-15", 110000], ["2026-05-19", 160000], ["2026-07-14", 220000], ["2026-08-31", 110000], ["2026-09-23", 360000]] },
};
async function honorarios_previos(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const d = HON_PREVIOS[String(body.nombre || "")];
  if (!d) return { ok: false, error: "fuera de la tabla" };
  const total = r2(d.pagos.reduce((a, p) => a + p[1], 0));
  const CTA_PROV = 703, CTA_AJ = await cuenta("3.3.1.01.030");
  if (!CTA_AJ) return { ok: false, error: "no encuentro 3.3.1.01.030" };
  let deuda = await ex("account.move", "search_read", [[["ref", "=", d.ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["id", "name", "state"] }) as Rec[];
  const pagosYa = await ex("account.payment", "search_read", [[["partner_id", "=", d.partner], ["payment_type", "=", "outbound"], ["state", "!=", "canceled"]]], { fields: ["id", "date", "amount", "memo"] }) as Rec[];
  const faltan = d.pagos.filter(([f, i]) => !pagosYa.some(y => y.date === f && r2(y.amount as number) === i));
  if (dry) return { ok: true, dry_run: true, total, asiento_ya: deuda, pagos_ya: pagosYa, pagos_a_cargar: faltan };
  if (!deuda.length) {
    const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: 34, date: d.fecha, ref: d.ref, company_id: C, line_ids: [
      [0, 0, { account_id: CTA_AJ, name: d.glosa, debit: total, credit: 0, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }],
      [0, 0, { account_id: CTA_PROV, partner_id: d.partner, name: d.glosa, debit: 0, credit: total, tax_ids: [[6, 0, []]], tax_tag_ids: [[6, 0, []]] }],
    ] }]) as number;
    await ex("account.move", "action_post", [[mid]]);
    deuda = await ex("account.move", "read", [[mid], ["id", "name", "state"]]) as Rec[];
  }
  const lDeuda = await ex("account.move.line", "search_read", [[["move_id", "=", deuda[0].id], ["account_id", "=", CTA_PROV]]], { fields: ["id", "reconciled"] }) as Rec[];
  const nuevos: Rec[] = [];
  for (const [f, i] of faltan) {
    const pid = await ex("account.payment", "create", [{ payment_type: "outbound", partner_type: "supplier", partner_id: d.partner, amount: i, date: f,
      journal_id: 42, payment_method_line_id: 22, memo: "Honorarios anteriores (" + deuda[0].name + ")" }]) as number;
    await ex("account.payment", "action_post", [[pid]]);
    nuevos.push((await ex("account.payment", "read", [[pid], ["name", "date", "amount", "state", "move_id"]]) as Rec[])[0]);
  }
  // conciliar todos los pagos sin factura del estudio contra la deuda vieja
  const pagosTodos = await ex("account.payment", "search_read", [[["partner_id", "=", d.partner], ["payment_type", "=", "outbound"], ["state", "!=", "canceled"], ["memo", "ilike", "Honorarios anteriores"]]], { fields: ["move_id"] }) as Rec[];
  const lPagos = await ex("account.move.line", "search_read", [[["move_id", "in", pagosTodos.map(p => m2o(p.move_id))], ["account_id", "=", CTA_PROV], ["reconciled", "=", false]]], { fields: ["id"] }) as Rec[];
  if (!lDeuda[0].reconciled && lPagos.length) await ex("account.move.line", "reconcile", [[lDeuda[0].id, ...lPagos.map(l => l.id)]]);
  const fin = (await ex("account.move.line", "read", [[lDeuda[0].id], ["reconciled", "amount_residual"]]) as Rec[])[0];
  return { ok: !!fin.reconciled, asiento: deuda[0], pagos_nuevos: nuevos, deuda_vieja: fin };
}

// Lote "retiros_titular" (19-nov-2026): CUENTA PARTICULAR DEL TITULAR. Gastos personales de Diego pagados con plata del
// negocio (alquiler y expensas del depto Mendoza 2776, alquiler y expensas de la cochera de Mendoza 2774, y lo personal que
// aparezca). No son gastos del negocio: son RETIROS del titular y van al patrimonio neto (grupo 3.4), así no tocan el
// resultado ni ningún impuesto. Se siguen cargando como compra sin comprobante (diario CSC) a nombre de quien cobra, para
// tener la cuenta corriente y los vencimientos; solo cambia la cuenta del renglón.
// El alquiler del depto que estaba en 5.9.1.01.020 «Alquileres varios» se pasa con UN asiento de reclasificación con fecha
// de hoy (no se toca ningún comprobante ni período ya cargado; pedido de Diego: «que no toque lo contable presentado»).
const RETIROS_CTAS = [
  { code: "3.4.1.01.010", name: "Retiros del titular - Alquiler depto" },
  { code: "3.4.1.01.020", name: "Retiros del titular - Expensas depto" },
  { code: "3.4.1.01.030", name: "Retiros del titular - Alquiler cochera" },
  { code: "3.4.1.01.040", name: "Retiros del titular - Expensas cochera" },
  { code: "3.4.1.01.050", name: "Retiros del titular - Servicios depto" },   // luz, agua y gas del depto (19-nov-2026)
  { code: "3.4.1.01.090", name: "Retiros del titular - Otros gastos personales" },
];
const RETIROS_RECLASIF = { ref: "RETIROS-RECLASIF-ALQ-DEPTO", fecha: "2026-11-19", partner: 4260, de: "5.9.1.01.020", a: "3.4.1.01.010" };
async function retiros_titular(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const log: Rec[] = [];
  // grupo 3.4 (para que el balance las muestre juntas). La 19 eliminó los grupos de cuentas:
  // ahora el balance las agrupa por el código, así que no hay nada que crear.
  const g = await serieOdoo() < 19
    ? await ex("account.group", "search_read", [[["code_prefix_start", "=", "3.4"], ["company_id", "=", C]]], { fields: ["id", "name"] }) as Rec[]
    : [{ id: 0, name: "la 19 agrupa por código, sin grupos de cuentas" }] as Rec[];
  if (!g.length) { log.push({ crear_grupo: "3.4 Cuenta particular del titular" }); if (!dry) await ex("account.group", "create", [{ name: "Cuenta particular del titular", code_prefix_start: "3.4", code_prefix_end: "3.4", company_id: C }]); }
  for (const a of RETIROS_CTAS) {
    const ya = await ex("account.account", "search_read", [[["code", "=", a.code], ["company_ids", "in", [C]]]], { fields: ["id", "name"] }) as Rec[];
    if (ya.length) { log.push({ cuenta_existente: a.code }); continue; }
    log.push({ crear_cuenta: a.code, nombre: a.name, tipo: "equity" });
    if (!dry) await ex("account.account", "create", [{ code: a.code, name: a.name, account_type: "equity", reconcile: false, company_ids: [[6, 0, [C]]] }]);
  }
  // reclasificación del alquiler del depto: el saldo de 5.9.1.01.020 de Lisandro, al día de hoy
  const r = RETIROS_RECLASIF;
  const ya = await ex("account.move", "search_read", [[["ref", "=", r.ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name", "state", "amount_total"] }) as Rec[];
  if (ya.length) { log.push({ reclasificacion_ya_existe: ya[0] }); return { ok: true, dry_run: dry, log }; }
  const de = await cuenta(r.de);
  const ls = await ex("account.move.line", "search_read", [[["account_id", "=", de], ["parent_state", "=", "posted"], ["company_id", "=", C], ["date", "<=", r.fecha]]], { fields: ["balance", "partner_id"] }) as Rec[];
  const otros = ls.filter(l => m2o(l.partner_id) !== r.partner);
  if (otros.length) return { ok: false, error: "en " + r.de + " hay movimientos de otros contactos: revisar antes", otros };
  const saldo = r2(ls.reduce((s, l) => s + (l.balance as number), 0));
  log.push({ reclasificar: r.ref, fecha: r.fecha, de: r.de, a: r.a, importe: saldo, renglones_origen: ls.length });
  if (dry || saldo === 0) return { ok: true, dry_run: dry, log };
  const a = await cuenta(r.a); if (!a) return { ok: false, error: "no encuentro " + r.a };
  const diario = await ex("account.journal", "search_read", [[["company_id", "=", C], ["type", "=", "general"], ["code", "in", ["MISC", "VARIO", "Vario"]]]], { fields: ["id"] }) as Rec[];
  const glosa = "Alquiler depto Mendoza 2776 (Lisandro Redondo) mar–nov 2026: es gasto personal del titular, pasa a Retiros";
  const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: diario[0].id, date: r.fecha, ref: r.ref, company_id: C,
    line_ids: [[0, 0, { account_id: a, partner_id: r.partner, name: glosa, debit: saldo, credit: 0 }], [0, 0, { account_id: de, partner_id: r.partner, name: glosa, debit: 0, credit: saldo }]] }]) as number;
  await ex("account.move", "action_post", [[mid]]);
  log.push({ asiento: (await ex("account.move", "read", [[mid], ["name", "date", "state", "amount_total"]]) as Rec[])[0] });
  return { ok: true, dry_run: dry, log };
}

// Lote "gastos_ajenos" (15-dic-2026): cargos que vienen facturados a nombre de Rosaint pero que no son gasto del
// negocio ni los paga el negocio (pedido de Diego: «algo general, que no se tome como gasto de Rosaint»; sin nombrar a nadie).
// NO se toca la factura (ni su IVA ni sus percepciones, que ya están en el libro presentado): un asiento aparte pasa el
// neto del renglón de la factura a 3.4.1.01.100 (patrimonio, fuera del resultado). Idempotente por ref.
const GASTOS_AJENOS: Record<string, { fecha: string; move: number; de: string; glosa: string }> = {
  "RECLASIF-INT-MC-2026-11": { fecha: "2026-11-29", move: 49249, de: "5.5.1.01.010", glosa: "Intereses Mercado Crédito · crédito 16/11/2026 · no es gasto del negocio" },
};
async function gastos_ajenos(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const log: Rec[] = [];
  const CTA = { code: "3.4.1.01.100", name: "Cuenta particular - Gastos ajenos al negocio" };
  let a = await cuenta(CTA.code);
  if (!a) { log.push({ crear_cuenta: CTA.code, nombre: CTA.name, tipo: "equity" });
    if (!dry) a = await ex("account.account", "create", [{ code: CTA.code, name: CTA.name, account_type: "equity", reconcile: false, company_ids: [[6, 0, [C]]] }]) as number; }
  const diario = await ex("account.journal", "search_read", [[["company_id", "=", C], ["type", "=", "general"], ["code", "in", ["MISC", "VARIO", "Vario"]]]], { fields: ["id"] }) as Rec[];
  for (const [ref, r] of Object.entries(GASTOS_AJENOS)) {
    const ya = await ex("account.move", "search_read", [[["ref", "=", ref], ["company_id", "=", C], ["state", "!=", "cancel"]]], { fields: ["name", "state", "amount_total"] }) as Rec[];
    if (ya.length) { log.push({ ref, ya_existe: ya[0] }); continue; }
    const m = (await ex("account.move", "read", [[r.move], ["name", "state", "company_id", "partner_id"]]) as Rec[])[0];
    if (!m || m.state !== "posted" || m2o(m.company_id) !== C) { log.push({ ref, error: "la factura no está publicada o no es de la empresa" }); continue; }
    const de = await cuenta(r.de);
    const ls = await ex("account.move.line", "search_read", [[["move_id", "=", r.move], ["account_id", "=", de], ["display_type", "=", "product"]]], { fields: ["balance"] }) as Rec[];
    const imp = r2(ls.reduce((x, l) => x + (l.balance as number), 0));
    if (!(imp > 0)) { log.push({ ref, error: "la factura no tiene renglón en " + r.de }); continue; }
    const fila: Rec = { ref, factura: m.name, fecha: r.fecha, de: r.de, a: CTA.code, importe: imp };
    if (dry) { log.push(fila); continue; }
    const p = m2o(m.partner_id);
    const mid = await ex("account.move", "create", [{ move_type: "entry", journal_id: diario[0].id, date: r.fecha, ref, company_id: C,
      line_ids: [[0, 0, { account_id: a, partner_id: p, name: r.glosa, debit: imp, credit: 0 }], [0, 0, { account_id: de, partner_id: p, name: r.glosa, debit: 0, credit: imp }]] }]) as number;
    await ex("account.move", "action_post", [[mid]]);
    fila.asiento = (await ex("account.move", "read", [[mid], ["name", "date", "state", "amount_total"]]) as Rec[])[0];
    log.push(fila);
  }
  return { ok: true, dry_run: dry, log };
}

// Lote "personales_gpt" (4-dic-2026): separa lo PERSONAL del titular en Odoo, sin tocar montos, fechas, cuentas ni pagos.
// Pedido de Diego: «lo del negocio no lleva distinción (Odoo es para eso), lo personal sí», textos cortos «qué es · período».
//   · Diario de compras «Gastos personales» (GPT), sin documentos AFIP (fuera del libro IVA).
//   · Etiqueta de contacto «Personal» en los contactos 100% personales.
//   · Cada compra sin comprobante personal (CSC) pasa al diario GPT: se desvincula el pago, borrador, diario nuevo
//     (name '/' → número GPT nuevo), texto nuevo en referencia y renglón, se valida y se vuelve a vincular con LAS MISMAS
//     líneas de pago. Verifica que el saldo pendiente quede igual que antes; si no, frena.
//   · Las FA-C de Lisandro (facturas reales con CAE) se quedan en su diario: solo cambia la referencia.
const GPT = { code: "GPT", name: "Gastos personales" };
const ETIQ_PERSONAL = "Particular";   // OJO: «Personal» ya existe y es la de los EMPLEADOS (Daiana, Lucía, Sebastián)
const PARTNERS_PERSONALES = [4260, 4804, 4805, 4806];   // Lisandro Redondo, Héctor Daniele, Ricardo Buono, Litoral Gas
const A_GPT: Record<string, string> = {
  "CSC/2026/03/0002": "Alquiler depto · mar–may 2026", "CSC/2026/05/0002": "Alquiler depto · antes de jun 2026",
  "CSC/2026/08/0002": "Alquiler depto · ago 2026 (resto)", "CSC/2026/09/0002": "Alquiler depto · sep 2026",
  "CSC/2026/10/0003": "Alquiler depto · oct 2026", "CSC/2026/11/0002": "Alquiler depto · nov 2026",
  "CSC/2026/04/0005": "Alquiler cochera · abr 2026", "CSC/2026/05/0006": "Alquiler cochera · may 2026",
  "CSC/2026/06/0006": "Alquiler cochera · jun 2026", "CSC/2026/07/0006": "Alquiler cochera · jul 2026",
  "CSC/2026/08/0006": "Alquiler cochera · ago 2026", "CSC/2026/09/0006": "Alquiler cochera · sep 2026",
  "CSC/2026/10/0007": "Alquiler cochera · oct 2026", "CSC/2026/11/0008": "Alquiler cochera · nov 2026",
  "CSC/2026/06/0007": "Expensas depto · may 2026", "CSC/2026/11/0009": "Expensas depto · sep–oct 2026",
  "CSC/2026/06/0008": "Expensas cochera · may 2026", "CSC/2026/07/0007": "Expensas cochera · jun 2026",
  "CSC/2026/10/0008": "Expensas cochera · sep 2026", "CSC/2026/11/0010": "Expensas cochera · oct 2026",
  "CSC/2026/04/0006": "Gas depto · abr 2026", "CSC/2026/04/0007": "Gas depto · regularización ATC-596509 (abr)",
  "CSC/2026/05/0007": "Gas depto · may 2026", "CSC/2026/06/0009": "Gas depto · regularización ATC-596509 (jun)",
  "CSC/2026/06/0010": "Gas depto · jun 2026", "CSC/2026/07/0008": "Gas depto · regularización ATC-596509 (jul)",
  "CSC/2026/07/0009": "Gas depto · jul 2026", "CSC/2026/09/0007": "Gas depto · ago–sep 2026",
  "CSC/2026/10/0009": "Gas depto · oct 2026", "CSC/2026/11/0011": "Gas depto · nov 2026",
  "CSC/2026/04/0008": "Agua depto · deuda anterior (abr)", "CSC/2026/05/0008": "Agua depto · bim. 03/2026",
  "CSC/2026/05/0009": "Agua depto · deuda anterior (may)", "CSC/2026/09/0008": "Agua depto · bim. 05/2026",
  "CSC/2026/04/0009": "Luz depto · bim. 02/2026",
};
const REF_FAC: Record<string, string> = {
  "FA-C 00002-00000034": "Alquiler depto · jun 2026", "FA-C 00002-00000035": "Alquiler depto · jun 2026",
  "FA-C 00002-00000042": "Alquiler depto · jul 2026", "FA-C 00002-00000047": "Alquiler depto · ago 2026",
};
async function personales_gpt(body: Rec): Promise<Rec> {
  if (body.fix_fecha) {   // repone la fecha contable de una compra ya pasada a GPT (desvincula, borrador, fecha, valida, revincula)
    const { name, fecha } = body.fix_fecha as Rec;
    const m = (await ex("account.move", "search_read", [[["name", "=", name], ["company_id", "=", C]]], { fields: ["id", "date", "amount_residual"] }) as Rec[])[0];
    const lp = (await ex("account.move.line", "search_read", [[["move_id", "=", m.id], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id", "matched_debit_ids"] }) as Rec[])[0];
    const parc = (lp.matched_debit_ids as number[]).length ? await ex("account.partial.reconcile", "read", [lp.matched_debit_ids, ["debit_move_id"]]) as Rec[] : [];
    const contra = [...new Set(parc.map(p => m2o(p.debit_move_id) as number))];
    if (contra.length) await ex("account.move.line", "remove_move_reconcile", [[lp.id]]);
    await ex("account.move", "button_draft", [[m.id]]); await ex("account.move", "write", [[m.id], { date: fecha }]); await ex("account.move", "action_post", [[m.id]]);
    const lp2 = (await ex("account.move.line", "search_read", [[["move_id", "=", m.id], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id"] }) as Rec[])[0];
    if (contra.length) await ex("account.move.line", "reconcile", [[lp2.id, ...contra]]);
    return { ok: true, fix: (await ex("account.move", "read", [[m.id], ["name", "date", "amount_residual", "state"]]) as Rec[])[0], antes: m.date };
  }
  const dry = !!body.dry_run; const solo = body.solo ? [String(body.solo)] : null; const log: Rec[] = [];
  // diario
  let dj = await ex("account.journal", "search_read", [[["company_id", "=", C], ["code", "=", GPT.code]]], { fields: ["id", "name"] }) as Rec[];
  if (!dj.length) { log.push({ crear_diario: GPT }); if (!dry) { const cta = await cuenta("3.4.1.01.090");
    const id = await ex("account.journal", "create", [{ name: GPT.name, code: GPT.code, type: "purchase", company_id: C, l10n_latam_use_documents: false, default_account_id: cta }]) as number; dj = [{ id }]; } }
  const J = dj.length ? dj[0].id as number : 0;
  // etiqueta
  let et = await ex("res.partner.category", "search_read", [[["name", "=", ETIQ_PERSONAL]]], { fields: ["id"] }) as Rec[];
  if (!et.length) { log.push({ crear_etiqueta: ETIQ_PERSONAL }); if (!dry) et = [{ id: await ex("res.partner.category", "create", [{ name: ETIQ_PERSONAL }]) }]; }
  if (!dry && et.length) await ex("res.partner", "write", [PARTNERS_PERSONALES, { category_id: [[4, et[0].id]] }]);
  if (!dry) { const vieja = await ex("res.partner.category", "search_read", [[["name", "=", "Personal"]]], { fields: ["id"] }) as Rec[]; if (vieja.length) await ex("res.partner", "write", [PARTNERS_PERSONALES, { category_id: [[3, vieja[0].id]] }]); }   // saca la etiqueta de empleados puesta por error el 4/12
  log.push({ etiqueta_en: PARTNERS_PERSONALES });
  // FA-C: solo referencia
  if (!solo) for (const [n, ref] of Object.entries(REF_FAC)) {
    const m = (await ex("account.move", "search_read", [[["name", "=", n], ["partner_id", "=", 4260], ["company_id", "=", C]]], { fields: ["id", "ref"] }) as Rec[])[0];
    if (!m) { log.push({ fac: n, error: "no existe" }); continue; }
    if (m.ref !== ref && !dry) await ex("account.move", "write", [[m.id], { ref }]);
    log.push({ fac: n, ref });
  }
  // compras sin comprobante → GPT
  const nombres = solo || Object.keys(A_GPT);
  for (const n of nombres) {
    const txt = A_GPT[n]; if (!txt) { log.push({ mov: n, error: "fuera de la tabla" }); continue; }
    const m = (await ex("account.move", "search_read", [[["name", "=", n], ["company_id", "=", C], ["move_type", "=", "in_invoice"]]], { fields: ["id", "state", "journal_id", "amount_total", "amount_residual", "ref", "date", "partner_id"] }) as Rec[])[0];
    if (!m) { log.push({ mov: n, error: "no existe (¿ya pasó a GPT?)" }); continue; }
    if (m2o(m.journal_id) !== 56) { log.push({ mov: n, error: "no está en CSC" }); continue; }
    const lp = (await ex("account.move.line", "search_read", [[["move_id", "=", m.id], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id", "matched_debit_ids", "account_id"] }) as Rec[]);
    if (lp.length !== 1) { log.push({ mov: n, error: "renglones de deuda: " + lp.length }); continue; }
    const parc = (lp[0].matched_debit_ids as number[]).length ? await ex("account.partial.reconcile", "read", [lp[0].matched_debit_ids, ["debit_move_id", "amount"]]) as Rec[] : [];
    const contra = [...new Set(parc.map(p => m2o(p.debit_move_id) as number))];
    const fila: Rec = { mov: n, texto: txt, total: m.amount_total, saldo_antes: m.amount_residual, pagos_vinculados: contra.length };
    if (dry) { log.push(fila); continue; }
    if (contra.length) await ex("account.move.line", "remove_move_reconcile", [[lp[0].id]]);
    await ex("account.move", "button_draft", [[m.id]]);
    const prods = await ex("account.move.line", "search_read", [[["move_id", "=", m.id], ["display_type", "=", "product"]]], { fields: ["id"] }) as Rec[];
    await ex("account.move", "write", [[m.id], { name: "/", journal_id: J, ref: txt, line_ids: prods.map(p => [1, p.id, { name: txt }]) }]);
    await ex("account.move", "write", [[m.id], { date: m.date }]);   // al cambiar de diario Odoo recalcula la fecha contable (la pasaba a fin de mes): se repone la original
    await ex("account.move", "action_post", [[m.id]]);
    const lp2 = (await ex("account.move.line", "search_read", [[["move_id", "=", m.id], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id"] }) as Rec[])[0];
    if (contra.length) await ex("account.move.line", "reconcile", [[lp2.id, ...contra]]);
    const fin = (await ex("account.move", "read", [[m.id], ["name", "journal_id", "amount_total", "amount_residual", "state", "date"]]) as Rec[])[0];
    Object.assign(fila, { nuevo: fin.name, saldo_despues: fin.amount_residual, ok: r2(fin.amount_residual as number) === r2(m.amount_residual as number) && r2(fin.amount_total as number) === r2(m.amount_total as number) && fin.state === "posted" && fin.date === m.date, fecha: fin.date });
    // memo de los pagos vinculados
    const pays = contra.length ? await ex("account.move.line", "read", [contra, ["payment_id"]]) as Rec[] : [];
    if (m2o(m.partner_id) !== 4260) for (const p of pays) if (m2o(p.payment_id)) {   // los pagos de Lisandro ya tienen notas propias
 try { await ex("account.payment", "write", [[m2o(p.payment_id)], { memo: txt }]); } catch (_) { fila.memo_pago = "no se pudo"; } }
    log.push(fila);
    if (!fila.ok) return { ok: false, error: "el saldo no quedó igual: se frena", log };
  }
  return { ok: true, dry_run: dry, log };
}

// Lote "retiro_generico" (9-dic-2026): pasa compras ya cargadas en «Gastos personales» a «Otros gastos personales»
// con un texto genérico (Diego: lo de terceros no tiene que figurar con nombre en Rosaint). Desvincula, borrador,
// cuenta + texto, valida y revincula LOS MISMOS pagos; repone la fecha y frena si cambia saldo o fecha.
const GENERICO: Record<number, string> = {
  48972: "Otros gastos personales · may 2026", 48973: "Otros gastos personales · jun 2026", 48974: "Otros gastos personales · jul 2026",
  48975: "Otros gastos personales · jul 2026", 48976: "Otros gastos personales · ago 2026", 48977: "Otros gastos personales · oct 2026",
  48978: "Otros gastos personales · nov 2026",
};
async function retiro_generico(body: Rec): Promise<Rec> {
  if (body.etiquetas_pagos) {   // texto de los renglones de los pagos = memo del pago (sin datos de terceros)
    const pays = await ex("account.payment", "search_read", [[["partner_id", "=", 1091], ["company_id", "=", C]]], { fields: ["id", "memo", "move_id"] }) as Rec[];
    const out: Rec[] = [];
    for (const p of pays) { const ls = await ex("account.move.line", "search_read", [[["move_id", "=", m2o(p.move_id)]]], { fields: ["id", "name"] }) as Rec[];
      const malos = ls.filter(l => /Emi/.test(String(l.name || ""))); if (!malos.length) continue;
      try { await ex("account.move.line", "write", [malos.map(l => l.id), { name: "Pago " + p.memo }]); out.push({ pago: p.id, ok: true }); }
      catch (e) { const mv = m2o(p.move_id) as number; await ex("account.move", "button_draft", [[mv]]); await ex("account.move", "write", [[mv], { line_ids: malos.map(l => [1, l.id, { name: "Pago " + p.memo }]) }]); await ex("account.move", "action_post", [[mv]]); out.push({ pago: p.id, via: "borrador" }); } }
    return { ok: true, out };
  }
  const dry = !!body.dry_run; const log: Rec[] = []; const cta = await cuenta("3.4.1.01.090"); if (!cta) return { ok: false, error: "falta 3.4.1.01.090" };
  for (const [sid, txt] of Object.entries(GENERICO)) {
    const id = Number(sid);
    const m = (await ex("account.move", "read", [[id], ["name", "date", "amount_total", "amount_residual", "state", "ref"]]) as Rec[])[0];
    const lp = (await ex("account.move.line", "search_read", [[["move_id", "=", id], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id", "matched_debit_ids"] }) as Rec[])[0];
    const parc = (lp.matched_debit_ids as number[]).length ? await ex("account.partial.reconcile", "read", [lp.matched_debit_ids, ["debit_move_id"]]) as Rec[] : [];
    const contra = [...new Set(parc.map(p => m2o(p.debit_move_id) as number))];
    const fila: Rec = { mov: m.name, de: m.ref, a: txt };
    if (dry) { log.push(fila); continue; }
    if (contra.length) await ex("account.move.line", "remove_move_reconcile", [[lp.id]]);
    await ex("account.move", "button_draft", [[id]]);
    const prods = await ex("account.move.line", "search_read", [[["move_id", "=", id], ["display_type", "=", "product"]]], { fields: ["id"] }) as Rec[];
    await ex("account.move", "write", [[id], { ref: txt, line_ids: prods.map(p => [1, p.id, { name: txt, account_id: cta }]) }]);
    await ex("account.move", "write", [[id], { date: m.date }]);
    await ex("account.move", "action_post", [[id]]);
    const lp2 = (await ex("account.move.line", "search_read", [[["move_id", "=", id], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id"] }) as Rec[])[0];
    if (contra.length) await ex("account.move.line", "reconcile", [[lp2.id, ...contra]]);
    const pays = contra.length ? await ex("account.move.line", "read", [contra, ["payment_id"]]) as Rec[] : [];
    for (const p of pays) if (m2o(p.payment_id)) { try { await ex("account.payment", "write", [[m2o(p.payment_id)], { memo: txt }]); } catch (_) { /* sin memo */ } }
    const fin = (await ex("account.move", "read", [[id], ["name", "date", "amount_total", "amount_residual", "state"]]) as Rec[])[0];
    Object.assign(fila, { fecha: fin.date, ok: fin.date === m.date && r2(fin.amount_residual as number) === r2(m.amount_residual as number) && r2(fin.amount_total as number) === r2(m.amount_total as number) && fin.state === "posted" });
    log.push(fila); if (!fila.ok) return { ok: false, error: "no quedó igual: se frena", log };
  }
  // la subcuenta específica queda vacía: se borra
  const sub = await cuenta("3.4.1.01.060");
  if (sub && !dry) { const n = await ex("account.move.line", "search_count", [[["account_id", "=", sub]]]) as number; if (n === 0) { await ex("account.account", "unlink", [[sub]]); log.push({ borrada: "3.4.1.01.060" }); } else log.push({ no_se_borra: "3.4.1.01.060", renglones: n }); }
  return { ok: true, dry_run: dry, log };
}

// Lote "quitar_ajenos" (9-dic-2026): Diego: «no cargues nada que no tenga que ver con Rosaint; esos pagos los dejamos
// aparte como muchos otros personales». Anula (no borra) las 7 compras de VEP de otra CUIT cargadas el 9/12 en
// «Gastos personales» y sus pagos: desvincula, pago a borrador y anulado, compra a borrador y anulada.
const AJENOS = [48972, 48973, 48974, 48975, 48976, 48977, 48978];
async function quitar_ajenos(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const log: Rec[] = [];
  for (const id of AJENOS) {
    const m = (await ex("account.move", "read", [[id], ["name", "ref", "state", "amount_total", "partner_id", "journal_id"]]) as Rec[])[0];
    if (!m || m.state === "cancel") { log.push({ id, ya: m?.state }); continue; }
    if (m2o(m.partner_id) !== 1091 || !/^Otros gastos personales/.test(String(m.ref || ""))) { log.push({ id, error: "no es el esperado", m }); continue; }
    const lp = (await ex("account.move.line", "search_read", [[["move_id", "=", id], ["account_id.account_type", "=", "liability_payable"]]], { fields: ["id", "matched_debit_ids"] }) as Rec[])[0];
    const parc = (lp.matched_debit_ids as number[]).length ? await ex("account.partial.reconcile", "read", [lp.matched_debit_ids, ["debit_move_id"]]) as Rec[] : [];
    const lpag = parc.length ? await ex("account.move.line", "read", [parc.map(p => m2o(p.debit_move_id)), ["payment_id"]]) as Rec[] : [];
    const pays = [...new Set(lpag.map(l => m2o(l.payment_id)).filter(Boolean))] as number[];
    const fila: Rec = { compra: m.name, importe: m.amount_total, pagos: pays };
    if (dry) { log.push(fila); continue; }
    if (parc.length) await ex("account.move.line", "remove_move_reconcile", [[lp.id]]);
    for (const p of pays) { await ex("account.payment", "action_draft", [[p]]); await ex("account.payment", "action_cancel", [[p]]); }
    await ex("account.move", "button_draft", [[id]]); await ex("account.move", "button_cancel", [[id]]);
    const fin = (await ex("account.move", "read", [[id], ["state"]]) as Rec[])[0];
    const fp = pays.length ? await ex("account.payment", "read", [pays, ["state"]]) as Rec[] : [];
    Object.assign(fila, { compra_estado: fin.state, pagos_estado: fp.map(x => x.state) }); log.push(fila);
  }
  return { ok: true, dry_run: dry, log };
}

// Lote "agenda_sync" (9-dic-2026): mantiene la agenda del Core (public.vencimientos) al día con Odoo, sola.
// Pedido de Diego: «que se vaya actualizando y que salga cuando registremos los pagos».
//   1) Marca pagado todo vencimiento cuya clave (ref del asiento) ya está registrada en Odoo: pagos de IVA, IIBB,
//      autónomos y cuotas de planes (IVA-AAAA-MM-PAGO, IIBB-CM-AAAA-MM-PAGO, AUTONOMOS-AAAA-MM-PAGO, PLAN-…-Cnn);
//      la presentación de IVA (clave IVA-AAAA-MM) cuando la liquidación está cargada; facturas (FAC:<ref>) cuando
//      la factura está pagada. Pone cómo, fecha y asiento; si lo pagado difiere de lo agendado lo anota.
//   2) Completa el importe del pago de IVA / IIBB con el saldo de la liquidación del mes, apenas se carga.
//   3) Crea los vencimientos de los próximos meses que falten: autónomos (día 5), IIBB CM (día 15), IVA presentación
//      (día 18) y pago (día 18, dos meses después, plazo PyME). Las cuotas de los planes ya están cargadas hasta 2028.
// Corre todos los días por cron (cron.job «agenda-sync») y se puede llamar a mano: { lote: "agenda_sync", dry_run? }.
const SB_URL = Deno.env.get("SUPABASE_URL") || ""; const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const sbH = { apikey: SB_KEY, Authorization: "Bearer " + SB_KEY, "Content-Type": "application/json" };
const m2oN = (v: unknown) => Array.isArray(v) ? String((v as unknown[])[1]) : "";
const MES_NOM = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const fmtP = (n: number) => "$" + n.toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ddmm = (f: string) => f.slice(8, 10) + "/" + f.slice(5, 7);
const masMes = (ym: string, k: number) => { const [y, m] = ym.split("-").map(Number); const d = new Date(Date.UTC(y, m - 1 + k, 1)); return d.toISOString().slice(0, 7); };
async function agenda_sync(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const log: Rec[] = [];
  if (!SB_URL || !SB_KEY) return { ok: false, error: "faltan SUPABASE_URL / SERVICE_ROLE en la función" };
  const get = async (q: string) => { const r = await fetch(`${SB_URL}/rest/v1/vencimientos?${q}`, { headers: sbH }); if (!r.ok) throw new Error("agenda: " + await r.text()); return await r.json() as Rec[]; };
  const patch = async (id: number, v: Rec) => { if (dry) return; const r = await fetch(`${SB_URL}/rest/v1/vencimientos?id=eq.${id}`, { method: "PATCH", headers: sbH, body: JSON.stringify({ ...v, actualizado: new Date().toISOString() }) }); if (!r.ok) throw new Error("agenda patch: " + await r.text()); };
  const saldoLiq = async (ref: string, code: string) => {
    const ls = await ex("account.move.line", "search_read", [[["move_id.ref", "=", ref], ["account_id.code", "=", code], ["parent_state", "=", "posted"], ["company_id", "=", C]]], { fields: ["credit", "debit"] }) as Rec[];
    return ls.length ? r2(ls.reduce((s, l) => s + (l.credit as number) - (l.debit as number), 0)) : null;
  };
  const pend = await get("select=id,fecha,concepto,importe,estimado,estado,nota,clave&clave=not.is.null&estado=neq.pagado&order=fecha");
  for (const v of pend) {
    const clave = String(v.clave);
    if (clave.startsWith("FAC:")) {
      const f = (await ex("account.move", "search_read", [[["ref", "=", clave.slice(4)], ["company_id", "=", C], ["move_type", "=", "in_invoice"], ["state", "=", "posted"]]], { fields: ["name", "payment_state", "amount_total"] }) as Rec[])[0];
      if (f && ["paid", "in_payment"].includes(String(f.payment_state))) {
        const cambio = { estado: "pagado", como: "Registrado en Odoo", nota: [v.nota, `Odoo ${f.name} pagada · ${fmtP(f.amount_total as number)}`].filter(Boolean).join(" · ") };
        await patch(v.id as number, cambio); log.push({ id: v.id, clave, pagado: f.name });
      }
      continue;
    }
    const m = (await ex("account.move", "search_read", [[["ref", "=", clave], ["company_id", "=", C], ["state", "=", "posted"]]], { fields: ["name", "date", "amount_total", "journal_id"] }) as Rec[])[0];
    if (/^IVA-\d{4}-\d{2}$/.test(clave)) {   // presentación de IVA: hecha cuando la liquidación está en Odoo
      if (m) { await patch(v.id as number, { estado: "pagado", como: "DDJJ registrada en Odoo", nota: [v.nota, `Odoo ${m.name}`].filter(Boolean).join(" · ") }); log.push({ id: v.id, clave, hecho: m.name }); }
      continue;
    }
    if (m) {
      const pagado = r2(m.amount_total as number), agendado = v.importe == null ? null : r2(Number(v.importe));
      const dif = agendado !== null && Math.abs(pagado - agendado) >= 0.01 ? ` (agendado ${fmtP(agendado)}, diferencia ${fmtP(r2(pagado - agendado))})` : "";
      const cambio = { estado: "pagado", importe: pagado, estimado: false, como: `${m2oN(m.journal_id)} ${ddmm(String(m.date))}`, nota: [v.nota, `Odoo ${m.name} · pagado ${fmtP(pagado)}${dif}`].filter(Boolean).join(" · ") };
      await patch(v.id as number, cambio); log.push({ id: v.id, clave, pagado: m.name, importe: pagado, dif: dif || undefined });
      continue;
    }
    // sin pago todavía: si es IVA o IIBB y la liquidación del mes ya está, completar el importe
    const mi = clave.match(/^(IVA|IIBB-CM)-(\d{4}-\d{2})-PAGO$/);
    if (mi && (v.importe == null || v.estimado)) {
      const s = await saldoLiq(`${mi[1]}-${mi[2]}`, mi[1] === "IVA" ? "2.1.3.03.020" : "2.1.3.02.010");
      if (s !== null && s > 0) { await patch(v.id as number, { importe: s, estimado: false }); log.push({ id: v.id, clave, importe_de_la_ddjj: s }); }
    }
  }
  // próximos meses que falten
  const hoy = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10); const mesHoy = hoy.slice(0, 7);
  const ultAut = (await get("select=importe&impuesto=eq.Autónomos&clave=like.AUTONOMOS-*&importe=not.is.null&order=fecha.desc&limit=1"))[0];
  const nuevos: Rec[] = [];
  for (let k = 0; k <= 2; k++) {
    const venceMes = masMes(mesHoy, k), per = masMes(venceMes, -1); const [py, pm] = per.split("-").map(Number); const nom = `${MES_NOM[pm - 1]} ${py}`;
    nuevos.push({ fecha: `${venceMes}-05`, impuesto: "Autónomos", concepto: `Autónomos ${nom}`, importe: ultAut ? Number(ultAut.importe) : null, estimado: true, estado: "pendiente", clave: `AUTONOMOS-${per}-PAGO` });
    nuevos.push({ fecha: `${venceMes}-15`, impuesto: "IIBB", concepto: `IIBB CM ${nom} (presentar y pagar)`, importe: null, estimado: true, estado: "pendiente", clave: `IIBB-CM-${per}-PAGO` });
    const pagoIva = masMes(venceMes, 2);
    nuevos.push({ fecha: `${venceMes}-18`, impuesto: "IVA", concepto: `IVA ${nom}: presentar DDJJ + Libro de IVA Digital (se paga el 18/${pagoIva.slice(5)}/${pagoIva.slice(0, 4)})`, importe: null, estimado: false, estado: "pendiente", clave: `IVA-${per}` });
    nuevos.push({ fecha: `${pagoIva}-18`, impuesto: "IVA", concepto: `IVA ${nom} (pagar)`, importe: null, estimado: true, estado: "pendiente", clave: `IVA-${per}-PAGO` });
  }
  const existen = new Set((await get(`select=clave&clave=in.(${nuevos.map(n => `"${n.clave}"`).join(",")})`)).map(r => r.clave));
  const faltan = nuevos.filter(n => !existen.has(n.clave) && String(n.fecha) >= hoy);
  if (faltan.length && !dry) { const r = await fetch(`${SB_URL}/rest/v1/vencimientos?on_conflict=clave`, { method: "POST", headers: { ...sbH, Prefer: "resolution=ignore-duplicates" }, body: JSON.stringify(faltan) }); if (!r.ok) throw new Error("agenda insert: " + await r.text()); }
  if (faltan.length) log.push({ creados: faltan.map(n => `${n.fecha} ${n.concepto}`) });
  return { ok: true, dry_run: dry, revisados: pend.length, log };
}

// Lote "textos" (10-dic-2026): Diego pide referencias cortas y formales, sin «galpón» y con «Personal ·» en lo personal.
// SOLO cambia textos: ref del asiento, etiqueta de renglones y memo de pagos (más el ref y las etiquetas de su asiento).
// Antes y después compara estado, total, saldo y conciliación: si algo cambia, frena y lo informa.
async function textos(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const log: Rec[] = [];
  for (const m of (body.moves || []) as Rec[]) {
    const id = Number(m.id);
    const a = (await ex("account.move", "read", [[id], ["name", "ref", "state", "amount_total", "amount_residual", "company_id"]]) as Rec[])[0];
    if (!a || m2o(a.company_id) !== C) { log.push({ id, error: "no es de la empresa" }); continue; }
    const lineas = (m.lineas || []) as Rec[];
    const ls = lineas.length ? await ex("account.move.line", "read", [lineas.map(l => Number(l.id)), ["move_id", "reconciled"]]) as Rec[] : [];
    if (ls.some(l => m2o(l.move_id) !== id)) { log.push({ id, error: "renglón de otro asiento" }); continue; }
    if (!dry) {
      if (m.ref !== undefined && m.ref !== a.ref) await ex("account.move", "write", [[id], { ref: String(m.ref) }]);
      for (const l of lineas) await ex("account.move.line", "write", [[Number(l.id)], { name: String(l.name) }]);
    }
    const d = (await ex("account.move", "read", [[id], ["ref", "state", "amount_total", "amount_residual"]]) as Rec[])[0];
    const ok = d.state === a.state && r2(d.amount_total as number) === r2(a.amount_total as number) && r2(d.amount_residual as number) === r2(a.amount_residual as number);
    log.push({ id, name: a.name, antes: a.ref, ref: dry ? m.ref : d.ref, renglones: lineas.length, ok });
    if (!ok) return { ok: false, error: "cambió un importe o estado en " + a.name, log };
  }
  for (const p of (body.pagos || []) as Rec[]) {
    const id = Number(p.id); const nuevo = String(p.memo);
    const a = (await ex("account.payment", "read", [[id], ["name", "memo", "state", "amount", "is_reconciled", "company_id", "move_id"]]) as Rec[])[0];
    if (!a || m2o(a.company_id) !== C) { log.push({ id, error: "no es de la empresa" }); continue; }
    const viejo = String(a.memo || ""); const mv = m2o(a.move_id) as number;
    const ls = await ex("account.move.line", "search_read", [[["move_id", "=", mv]]], { fields: ["id", "name", "reconciled", "debit", "credit"] }) as Rec[];
    if (!dry && viejo !== nuevo) {
      await ex("account.payment", "write", [[id], { memo: nuevo }]);
      const mr = (await ex("account.move", "read", [[mv], ["ref"]]) as Rec[])[0];
      if (mr.ref !== nuevo) await ex("account.move", "write", [[mv], { ref: nuevo }]);
      for (const l of ls) { const n = String(l.name || ""); if (viejo && n.includes(viejo)) await ex("account.move.line", "write", [[l.id], { name: n.replace(viejo, nuevo) }]); }
    }
    const d = (await ex("account.payment", "read", [[id], ["memo", "state", "amount", "is_reconciled"]]) as Rec[])[0];
    const ls2 = await ex("account.move.line", "search_read", [[["move_id", "=", mv]]], { fields: ["id", "reconciled", "debit", "credit"] }) as Rec[];
    const igual = ls.every(l => { const x = ls2.find(y => y.id === l.id); return x && x.reconciled === l.reconciled && x.debit === l.debit && x.credit === l.credit; }) && ls2.length === ls.length;
    const ok = d.state === a.state && r2(d.amount as number) === r2(a.amount as number) && d.is_reconciled === a.is_reconciled && igual;
    log.push({ id, name: a.name, antes: viejo, memo: dry ? nuevo : d.memo, ok });
    if (!ok) return { ok: false, error: "cambió un importe o conciliación en " + a.name, log };
  }
  return { ok: true, dry_run: dry, log };
}

// Lote "lote_fechas" (11-dic-2026): lotes recibidos el 3/12 con caducidad corregida a +1 año pero con fecha de retiro,
// uso y alerta en el día del ingreso: Odoo los da por retirados y los muestra NO DISPONIBLES (colorante azul, Flocare ET 76).
// Iguala uso/retiro/alerta a la caducidad (la convención de los demás lotes: removal/use/alert_time = 0). Solo lotes de la
// empresa con caducidad futura.
async function lote_fechas(body: Rec): Promise<Rec> {
  const dry = !!body.dry_run; const log: Rec[] = [];
  const ls = await ex("stock.lot", "read", [((body.lotes || []) as number[]).map(Number), ["name", "company_id", "expiration_date", "use_date", "removal_date", "alert_date"]]) as Rec[];
  const hoy = new Date().toISOString().slice(0, 19).replace("T", " ");
  for (const l of ls) {
    if ((l.company_id && m2o(l.company_id) !== C) || !l.expiration_date || String(l.expiration_date) <= hoy) { log.push({ lote: l.name, error: "no corresponde" }); continue; }
    const v = { use_date: l.expiration_date, removal_date: l.expiration_date, alert_date: l.expiration_date };
    if (!dry) await ex("stock.lot", "write", [[l.id], v]);
    log.push({ lote: l.name, antes: { uso: l.use_date, retiro: l.removal_date, alerta: l.alert_date }, ahora: l.expiration_date });
  }
  return { ok: true, dry_run: dry, log };
}

Deno.serve(async (req: Request) => {
  const h = { "Content-Type": "application/json" };
  const clave = Deno.env.get("CONTROL_CRON_KEY") || "";
  if (!clave || req.headers.get("x-cron-key") !== clave) return new Response(JSON.stringify({ ok: false, error: "No autorizado" }), { status: 401, headers: h });
  try {
    const body = await req.json() as Rec;
    if (body.lote === "iva_combustible") return new Response(JSON.stringify(await iva_combustible(body)), { headers: h });
    if (body.lote === "aportes_titular") return new Response(JSON.stringify(await aportes_titular(body)), { headers: h });
    if (body.lote === "iva_plan") return new Response(JSON.stringify(await iva_plan(body)), { headers: h });
    if (body.lote === "iva_liquidacion") return new Response(JSON.stringify(await iva_liquidacion(body)), { headers: h });
    if (body.lote === "reclasif_mo") return new Response(JSON.stringify(await reclasif_mo(body)), { headers: h });
    if (body.lote === "iibb_pago") return new Response(JSON.stringify(await iibb_pago(body)), { headers: h });
    if (body.lote === "ret_sircar") return new Response(JSON.stringify(await ret_sircar(body)), { headers: h });
    if (body.lote === "iva_pago") return new Response(JSON.stringify(await iva_pago(body)), { headers: h });
    if (body.lote === "iva_plan_cuota") return new Response(JSON.stringify(await iva_plan_cuota(body)), { headers: h });
    if (body.lote === "aut_plan") return new Response(JSON.stringify(await aut_plan(body)), { headers: h });
    if (body.lote === "aut_plan_w830182") return new Response(JSON.stringify(await aut_plan_w830182(body)), { headers: h });
    if (body.lote === "aut_plan_cuota") return new Response(JSON.stringify(await aut_plan_cuota(body)), { headers: h });
    if (body.lote === "iibb_saf_inicial") return new Response(JSON.stringify(await iibb_saf_inicial(body)), { headers: h });
    if (body.lote === "iibb_liquidacion") return new Response(JSON.stringify(await iibb_liquidacion(body)), { headers: h });
    if (body.lote === "personal_a_nueva") return new Response(JSON.stringify(await personal_a_nueva(body)), { headers: h });
    if (body.lote === "personal_a") return new Response(JSON.stringify(await personal_a(body)), { headers: h });
    if (body.lote === "first_label_anulada") return new Response(JSON.stringify(await first_label_anulada(body)), { headers: h });
    if (body.lote === "tipo_cambio") return new Response(JSON.stringify(await tipo_cambio(body)), { headers: h });
    if (body.lote === "personales") return new Response(JSON.stringify(await personales(body)), { headers: h });
    if (body.lote === "compras_b") return new Response(JSON.stringify(await compras_b(body)), { headers: h });
    if (body.lote === "compras") return new Response(JSON.stringify(await compras(body)), { headers: h });
    if (body.lote === "honorarios_previos") return new Response(JSON.stringify(await honorarios_previos(body)), { headers: h });
    if (body.lote === "nc_orden") return new Response(JSON.stringify(await nc_orden(body)), { headers: h });
    if (body.lote === "alquiler_mes") return new Response(JSON.stringify(await alquiler_mes(body)), { headers: h });
    if (body.lote === "lisandro_cierre") return new Response(JSON.stringify(await lisandro_cierre(body)), { headers: h });
    if (body.lote === "conciliar_neto") return new Response(JSON.stringify(await conciliar_neto(body)), { headers: h });
    if (body.lote === "lisandro_ajuste") return new Response(JSON.stringify(await lisandro_ajuste(body)), { headers: h });
    if (body.lote === "personales_gpt") return new Response(JSON.stringify(await personales_gpt(body)), { headers: h });
    if (body.lote === "retiro_generico") return new Response(JSON.stringify(await retiro_generico(body)), { headers: h });
    if (body.lote === "quitar_ajenos") return new Response(JSON.stringify(await quitar_ajenos(body)), { headers: h });
    if (body.lote === "lote_fechas") return new Response(JSON.stringify(await lote_fechas(body)), { headers: h });
    if (body.lote === "textos") return new Response(JSON.stringify(await textos(body)), { headers: h });
    if (body.lote === "agenda_sync") return new Response(JSON.stringify(await agenda_sync(body)), { headers: h });
    if (body.lote === "gastos_ajenos") return new Response(JSON.stringify(await gastos_ajenos(body)), { headers: h });
    if (body.lote === "retiros_titular") return new Response(JSON.stringify(await retiros_titular(body)), { headers: h });
    if (body.lote === "pago_fecha") return new Response(JSON.stringify(await pago_fecha(body)), { headers: h });
    if (body.lote === "conciliar_sueldos") return new Response(JSON.stringify(await conciliar_sueldos(body)), { headers: h });
    if (body.lote === "sueldo_ajuste") return new Response(JSON.stringify(await sueldo_ajuste(body)), { headers: h });
    if (body.lote === "aut_mes") return new Response(JSON.stringify(await aut_mes(body)), { headers: h });
    if (body.lote === "honorarios") return new Response(JSON.stringify(await honorarios(body)), { headers: h });
    if (body.lote === "combustible_internos") return new Response(JSON.stringify(await combustible_internos(body)), { headers: h });
    return new Response(JSON.stringify({ ok: false, error: "lote desconocido" }), { headers: h });
  } catch (e) { return new Response(JSON.stringify({ ok: false, error: String((e as Error).message || e) }), { headers: h }); }
});
