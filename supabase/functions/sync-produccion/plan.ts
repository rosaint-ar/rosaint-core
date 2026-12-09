// ====== Programador de producción (modos "plan" y "etiquetar") ======
// "plan": SOLO LECTURA de Odoo (salvo crear la etiqueta 🔄 Entrega parcial si falta).
//   Guarda la foto completa en prod_plan_snapshot y devuelve solo un resumen
//   (los datos de clientes no viajan sin login: la página los lee de la tabla).
// "etiquetar": cambia la etiqueta de prioridad de UN pedido. Exige usuario logueado.
// JSON-RPC (no el parser XML de index.ts: es O(n²) y revienta con respuestas grandes).
import { createClient } from "jsr:@supabase/supabase-js@2";

const ODOO_URL = Deno.env.get("ODOO_URL")!;
const ODOO_DB = Deno.env.get("ODOO_DB")!;
const ODOO_LOGIN = Deno.env.get("ODOO_LOGIN")!;
const ODOO_KEY = Deno.env.get("ODOO_KEY")!;
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const PUB = "sb_publishable_I2b_s6jYVI1Cas3vGHLvbQ_OWXkU0vB";
const CTX = { allowed_company_ids: [2], lang: "es_ES" };

export const TAG_PARCIAL = "🔄 Entrega parcial";
const ML_SOURCE = 15;      // utm.source "🟡 Mercado Libre"
const TN_SOURCE = 16;      // utm.source Tienda Nube

type Row = Record<string, any>;

async function jsonrpc(service: string, method: string, args: unknown[]): Promise<any> {
  const r = await fetch(`${ODOO_URL}/jsonrpc`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: { service, method, args }, id: Date.now() }),
  });
  const j = await r.json();
  if (j.error) throw new Error("Odoo: " + JSON.stringify(j.error?.data?.message || j.error?.message || j.error));
  return j.result;
}
let _uid = 0;
async function uid(): Promise<number> {
  if (_uid) return _uid;
  const u = await jsonrpc("common", "authenticate", [ODOO_DB, ODOO_LOGIN, ODOO_KEY, {}]);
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

// ── Odoo 19 renombró campos: puente transparente ────────────────────────────────────
// Acá van SOLO renombres puros (mismo tipo y mismo significado). Al llamar traduce el
// nombre viejo al nuevo, y en la respuesta vuelve a poner el viejo, así ninguna otra
// línea del archivo cambia. Lo que no es un renombre puro (stock.valuation.layer,
// account.account.deprecated, lot_producing_id, company_type…) se corrige a mano.
// En Odoo 18 no hace absolutamente nada. Ver odoo-19-renombres-api.
const ALIAS19: Record<string, Record<string, string>> = {
  "mrp.bom": { product_uom_id: "uom_id" },
  "mrp.bom.line": { product_uom_id: "uom_id" },
  "mrp.production": { product_uom_id: "uom_id" },
  "mrp.unbuild": { product_uom_id: "uom_id" },
  "stock.move": { product_uom: "uom_id" },
  "stock.move.line": { product_uom_id: "uom_id" },
  "stock.quant": { product_uom_id: "uom_id" },
  "stock.lot": { product_uom_id: "uom_id" },
  "sale.order.line": { product_uom: "product_uom_id", tax_id: "tax_ids" },
  "purchase.order.line": { product_uom: "uom_id", taxes_id: "tax_ids" },
  "ir.attachment": { datas: "raw" },
  "res.users": { groups_id: "group_ids" },
};
// deno-lint-ignore no-explicit-any
async function exec19(crudo: ExecOdoo, model: string, method: string, args: unknown[], kw: Record<string, unknown> = {}): Promise<any> {
  const al = (await serieOdoo()) >= 19 ? ALIAS19[model] : undefined;
  if (!al) return await crudo(model, method, args, kw);
  const nuevo = (f: string) => al[f] ?? f;
  const viejoDe: Record<string, string> = {};
  for (const [v, n] of Object.entries(al)) viejoDe[n] = v;
  // deno-lint-ignore no-explicit-any
  const trDom = (d: any) => Array.isArray(d)
    ? d.map((x) => (Array.isArray(x) && typeof x[0] === "string") ? [nuevo(x[0]), x[1], x[2]] : x) : d;
  // deno-lint-ignore no-explicit-any
  const trVals = (o: any): any => {
    if (Array.isArray(o)) return o.map(trVals);
    if (!o || typeof o !== "object") return o;
    // deno-lint-ignore no-explicit-any
    const r: Record<string, any> = {};
    for (const k of Object.keys(o)) r[nuevo(k)] = o[k];
    return r;
  };
  let a = args;
  if (method === "search_read" || method === "search" || method === "search_count") {
    a = [trDom(args[0]), ...args.slice(1)];
    if (Array.isArray(a[1])) a[1] = (a[1] as string[]).map(nuevo);
  } else if (method === "read") {
    a = Array.isArray(args[1]) ? [args[0], (args[1] as string[]).map(nuevo), ...args.slice(2)] : args;
  } else if (method === "create") {
    a = [trVals(args[0]), ...args.slice(1)];
  } else if (method === "write") {
    a = [args[0], trVals(args[1]), ...args.slice(2)];
  }
  const k = { ...kw };
  if (Array.isArray(k.fields)) k.fields = (k.fields as string[]).map(nuevo);
  if (typeof k.order === "string") k.order = (k.order as string).split(",").map((p) => {
    const t = p.trim().split(/\s+/); return [nuevo(t[0]), ...t.slice(1)].join(" ");
  }).join(", ");
  const res = await crudo(model, method, a, k);
  // deno-lint-ignore no-explicit-any
  const volver = (r: any) => {
    if (!r || typeof r !== "object" || Array.isArray(r)) return r;
    const o = { ...r };
    for (const n of Object.keys(viejoDe)) if (n in o) o[viejoDe[n]] = o[n];
    return o;
  };
  return Array.isArray(res) ? res.map(volver) : volver(res);
}

async function exRaw(model: string, method: string, args: unknown[], kw: Row = {}): Promise<any> {
  return jsonrpc("object", "execute_kw", [ODOO_DB, await uid(), ODOO_KEY, model, method, args, { ...kw, context: CTX }]);
}
// Todo pasa por el puente de nombres de Odoo 19 (en la 18 no hace nada)
const ex: ExecOdoo = (model, method, args, kw = {}) => exec19(exRaw, model, method, args, kw);
const m2o = (v: any) => (Array.isArray(v) ? v[0] : null);
const m2oName = (v: any) => (Array.isArray(v) ? String(v[1] ?? "") : "");
const dia = (s: any) => (s ? String(s).slice(0, 10) : null);
// Dia ARGENTINO (UTC-3, sin horario de verano) de un datetime de Odoo, que viene en UTC.
// Para la fecha de despacho: una fecha cargada a las 22 h de Argentina ya es "manana" en UTC.
const diaAR = (s: any) => {
  if (!s) return null;
  const t = Date.parse(String(s).replace(" ", "T") + (String(s).length > 10 ? "Z" : "T12:00:00Z"));
  return isNaN(t) ? dia(s) : new Date(t - 3 * 3600 * 1000).toISOString().slice(0, 10);
};

// Devuelve el usuario logueado (o null). Valida el token contra Supabase Auth.
export async function usuarioValido(req: Request): Promise<Row | null> {
  const a = req.headers.get("Authorization") || "";
  if (!a.startsWith("Bearer ")) return null;
  const apikey = req.headers.get("apikey") || PUB;
  try { const r = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey, Authorization: a } }); return r.ok ? await r.json() : null; } catch { return null; }
}

// Lleva una cantidad a su unidad base según la unidad con que se cargó: kg (peso), L (volumen), u (unidades).
// Nunca se adivina por el número: 500 g son 0,5 kg; "0,6 g" son 0,0006 kg (y si Odoo dice 0,6 kg, es una inconsistencia).
export function aBase(q: number, unidad: string): { q: number; u: string } {
  const n = String(unidad || "").toLowerCase().trim();
  if (["g", "gr", "gramo", "gramos"].includes(n)) return { q: q / 1000, u: "kg" };
  if (["kg", "kgs", "kilo", "kilos", "kilogramo", "kilogramos"].includes(n)) return { q, u: "kg" };
  if (["cc", "ml", "mililitro", "mililitros"].includes(n)) return { q: q / 1000, u: "L" };
  if (["l", "lt", "lts", "litro", "litros"].includes(n)) return { q, u: "L" };
  if (n === "un" || n === "u" || n.startsWith("unidad")) return { q, u: "u" };
  return { q, u: n || "?" };
}
const fechaAR = (utc: any) => utc ? new Date(new Date(String(utc).replace(" ", "T") + "Z").getTime() - 3 * 3600e3).toISOString().slice(0, 10) : null;

// ====== Control Hoja de Producción (Core) ↔ Fabricación (Odoo) ======
// La planta carga en la hoja y después pasa eso a Odoo a mano (asignando lotes de MP).
// Tienen que coincidir siempre, día por día y producto por producto. Deja los hallazgos en
// control_alertas (Inicio los muestra). Corre por cron cada 15 min y desde "Programar el día".
export async function modoControl() {
  const t0 = Date.now();
  const sb = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const hoyAR = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  // Ventana normal: 21 días. Pero un aviso abierto más viejo se sigue revisando (hasta 60 días) para
  // cerrarlo solo cuando de verdad se corrigió, no porque salió de la ventana.
  const desde21 = new Date(Date.now() - 21 * 864e5 - 3 * 3600e3).toISOString().slice(0, 10);
  const tope60 = new Date(Date.now() - 60 * 864e5 - 3 * 3600e3).toISOString().slice(0, 10);
  const { data: abiertasAntes, error: ea } = await sb.from("control_alertas").select("clave,fecha_ref").eq("area", "produccion").eq("estado", "abierta");
  if (ea) throw new Error("alertas abiertas: " + ea.message);
  const masVieja = (abiertasAntes || []).map((a) => String(a.fecha_ref || "")).filter((f) => f >= tope60).sort()[0];
  const desde = masVieja && masVieja < desde21 ? masVieja : desde21;
  // Se leen 7 días más ANTES de la ventana solo para emparejar: si lo de la Hoja de un día está en Odoo
  // con fecha del día anterior y ese día quedó afuera, sin este margen se avisaba "pendiente de cargar"
  // (caso Reductora 6 kg: Hoja 23/09, Odoo WH/MO/02023 22/09). Los días del margen no generan avisos propios.
  const desdeDatos = new Date(new Date(desde + "T12:00:00Z").getTime() - 7 * 864e5).toISOString().slice(0, 10);

  // por páginas: la API devuelve como mucho 1.000 filas por consulta
  const hoja: Row[] = [];
  for (let de = 0; ; de += 1000) {
    const { data, error: eh } = await sb.from("prod_hoja_diaria").select("id,fecha,hora,producto_sku,producto_nombre,cantidad,unidad,tipo,iniciales").gte("fecha", desdeDatos).order("id").range(de, de + 999);
    if (eh) throw new Error("hoja: " + eh.message);
    hoja.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  const mos = await ex("mrp.production", "search_read", [[["company_id", "=", 2], ["state", "!=", "cancel"], ["date_start", ">=", desdeDatos + " 00:00:00"]]],
    { fields: ["name", "product_id", "product_qty", "product_uom_id", "state", "date_start"] }) as Row[];
  const prodM = await productos([...new Set(mos.map((m) => m2o(m.product_id)).filter(Boolean))] as number[]);
  // desmontajes terminados (mrp.unbuild): deshacen total o parcialmente una orden → se restan de esa orden
  const unb = mos.length ? await ex("mrp.unbuild", "search_read", [[["mo_id", "in", mos.map((m) => m.id)], ["state", "=", "done"]]], { fields: ["name", "mo_id", "product_qty", "product_uom_id"] }) as Row[] : [];
  const desmontadoDe = new Map<number, { q: number; refs: string[] }>();
  for (const u of unb) { const k = m2o(u.mo_id); const d = desmontadoDe.get(k) || { q: 0, refs: [] }; d.q += aBase(Number(u.product_qty) || 0, m2oName(u.product_uom_id)).q; d.refs.push(u.name); desmontadoDe.set(k, d); }

  type Lado = { fecha: string; c: string; nombre: string; q: number; u: string; det: Row[] };
  const H: Record<string, Lado> = {}, OD: Record<string, Lado & { abiertas: Row[] }> = {};
  for (const h of hoja || []) {
    const c = String(h.producto_sku || "").trim(); if (!c) continue;
    const b = aBase(Number(h.cantidad) || 0, h.unidad);
    const k = h.fecha + "|" + c;
    const x = (H[k] = H[k] || { fecha: h.fecha, c, nombre: h.producto_nombre || c, q: 0, u: b.u, det: [] });
    x.q += b.q; x.det.push({ hora: String(h.hora || "").slice(0, 5), cantidad: Number(h.cantidad), unidad: h.unidad, quien: h.iniciales || "" });
  }
  for (const m of mos) {
    const c = String(prodM.get(m2o(m.product_id))?.default_code || "").trim(); if (!c) continue;
    const fecha = fechaAR(m.date_start)!; if (fecha < desdeDatos) continue;
    const b = aBase(Number(m.product_qty) || 0, m2oName(m.product_uom_id));
    const k = fecha + "|" + c;
    const x = (OD[k] = OD[k] || { fecha, c, nombre: prodM.get(m2o(m.product_id))?.name || c, q: 0, u: b.u, det: [], abiertas: [] });
    const desm = desmontadoDe.get(m.id);
    if (m.state === "done") {
      const neto = Math.max(0, b.q - (desm?.q || 0));
      x.q += neto;
      if (neto > 1e-9) x.det.push({ mo: m.name + (desm ? ` (desmontada en parte: ${desm.refs.join(", ")})` : ""), cantidad: neto, unidad: b.u });
    }
    else x.abiertas.push({ mo: m.name, estado: m.state, cantidad: Number(m.product_qty), unidad: m2oName(m.product_uom_id), base: b.q });
  }

  const habiles = (a: string, b: string) => { let n = 0; const d = new Date(a + "T12:00:00"); const f = new Date(b + "T12:00:00"); while (d < f) { d.setDate(d.getDate() + 1); if (d.getDay() % 6 !== 0) n++; } return n; };
  const fc = (f: string) => f.split("-").reverse().slice(0, 2).join("/");
  const n2 = (x: number) => Math.round(x * 1000) / 1000;
  const alertas: Row[] = [];
  const pendHoy: Row[] = [];
  // 1) Hoy: solo se informa lo que falta pasar (lo van pasando durante el día)
  const pasados: string[] = [];
  // Odoo de HOY que sobra respecto de la Hoja de hoy: puede ser lo de un día anterior cargado hoy
  // (caso Descontracturante AR: Hoja 27/11, WH/MO/02798 30/11). Solo sirve para emparejar, no genera aviso.
  const odooHoy: { k: string; fecha: string; c: string; nombre: string; dq: number; o: Lado & { abiertas: Row[] }; hoy: true }[] = [];
  for (const k of new Set([...Object.keys(H), ...Object.keys(OD)])) {
    const h = H[k], o = OD[k];
    const fecha = (h || o).fecha;
    if (fecha >= hoyAR) {
      if (o && o.q > 0 && (!h || h.u === o.u)) { const sobra = o.q - (h ? h.q : 0); if (sobra > Math.max(0.005, 0.01 * o.q)) odooHoy.push({ k, fecha, c: o.c, nombre: o.nombre, dq: -sobra, o, hoy: true }); }
      // lo de hoy que falta pasar, también si se pasó solo una parte (hoja 100 kg, Odoo 1 kg → faltan 99)
      if (h) {
        const enOdoo = o && o.u === h.u ? o.q + o.abiertas.reduce((a, x) => a + Number(x.base || 0), 0) : 0;
        const falta = h.q - enOdoo;
        if (falta > Math.max(0.005, 0.01 * h.q)) pendHoy.push({ c: h.c, nombre: h.nombre, q: n2(falta), u: h.u, parcial: enOdoo > 0 });
      }
      continue;
    }
    pasados.push(k);
    if (fecha < desde) continue;                                         // margen: solo para emparejar
    if (o && o.abiertas.length) {
      const atraso = habiles(fecha, hoyAR);
      alertas.push({ fecha_ref: fecha, codigo: o.c, datos: { hoja: h || null, odoo: o }, clave: `sin_validar|${fecha}|${o.c}`, tipo: "sin_validar", severidad: atraso >= 2 ? "critico" : "warn",
        titulo: `Orden de fabricación sin validar: ${o.nombre} (${fc(fecha)})`, detalle: o.abiertas.map((a) => `${a.mo} · ${a.cantidad} ${a.unidad} · ${a.estado}`).join(" · ") });
    }
  }
  // 2) Días anteriores: diferencia hoja − Odoo por producto y día
  type Dif = { k: string; fecha: string; c: string; nombre: string; dq: number; h?: Lado; o?: Lado & { abiertas: Row[] }; usado?: boolean; hoy?: boolean };
  const difs: Dif[] = [...odooHoy];
  for (const k of pasados) {
    const h = H[k], o = OD[k];
    if (o && o.abiertas.length && !(o.q > 0) && !h) continue;          // solo orden abierta: ya avisado
    const hq = h ? h.q : 0, oq = o ? o.q : 0;
    const tol = Math.max(0.005, 0.01 * Math.max(hq, oq));
    if (h && o && h.u !== o.u && oq > 0) { difs.push({ k, fecha: (h || o).fecha, c: (h || o).c, nombre: (h || o).nombre, dq: hq - oq, h, o }); continue; }
    if (Math.abs(hq - oq) <= tol) continue;
    if (h && !(oq > 0) && o && o.abiertas.length) continue;              // está, pero sin validar: ya avisado
    difs.push({ k, fecha: (h || o).fecha, c: (h || o).c, nombre: (h || o).nombre, dq: hq - oq, h, o });
  }
  // 3) Misma cantidad anotada en días distintos (±3 días hábiles) → un solo aviso "fecha distinta"
  for (const a of difs) {
    if (a.usado || a.dq <= 0) continue;
    const b = difs.find((x) => !x.usado && x !== a && x.c === a.c && x.dq < 0 && Math.abs(a.dq + x.dq) <= Math.max(0.005, 0.01 * a.dq)
      && Math.abs(habiles(a.fecha < x.fecha ? a.fecha : x.fecha, a.fecha < x.fecha ? x.fecha : a.fecha)) <= 3);
    if (!b) continue;
    a.usado = b.usado = true;
    // cargado en Odoo DESPUÉS del día de la Hoja (Lu carga en diferido): es lo normal, no se avisa
    if (b.fecha > a.fecha) continue;
    alertas.push({ fecha_ref: a.fecha, codigo: a.c, datos: { hoja: a.h || null, odoo: b.o || null }, clave: `fecha_distinta|${a.fecha}|${b.fecha}|${a.c}`, tipo: "fecha_distinta", severidad: "info",
      titulo: `Fecha distinta: ${a.nombre} ${n2(a.dq)} ${a.h?.u || ""} — en la Hoja el ${fc(a.fecha)}, en Odoo el ${fc(b.fecha)}`,
      detalle: `Es la misma cantidad cargada en días distintos. Conviene corregir la fecha de la orden en Odoo (${(b.o?.det || []).map((d) => d.mo).join(", ")}) para que el día coincida con lo que se hizo.` });
  }
  // 4) Lo que queda: pendiente de cargar / solo en Odoo / cantidad distinta
  for (const d of difs) {
    if (d.usado || d.hoy || d.fecha < desde) continue;                  // margen / Odoo de hoy: solo para emparejar
    const h = d.h, o = d.o, fecha = d.fecha, c = d.c, nombre = d.nombre;
    const base = { fecha_ref: fecha, codigo: c, datos: { hoja: h || null, odoo: o || null } };
    const atraso = habiles(fecha, hoyAR);
    // cargado tarde pero todavía ABIERTO (p. ej. Carbomer esperando glicerina): orden de los días siguientes
    // con la misma cantidad → no es "pendiente de cargar" (si queda abierta, la avisa "sin validar")
    if (h && !(o && o.q > 0) && Object.values(OD).some((x) => x.c === c && x.fecha > fecha && habiles(fecha, x.fecha) <= 3
      && Math.abs(x.abiertas.reduce((s, a) => s + Number(a.base || 0), 0) - h.q) <= Math.max(0.005, 0.01 * h.q))) continue;
    if (h && !(o && o.q > 0)) alertas.push({ ...base, clave: `pendiente_odoo|${fecha}|${c}`, tipo: "pendiente_odoo", severidad: atraso >= 2 ? "critico" : "warn",
      titulo: `Pendiente de cargar en Odoo: ${nombre} ${n2(h.q)} ${h.u} (${fc(fecha)})`, detalle: `Está en la Hoja de Producción y no hay orden de fabricación en Odoo. Cargado: ${h.det.map((x) => `${x.hora} ${x.cantidad} ${x.unidad} ${x.quien}`).join(" · ")}` });
    else if (!h && o) alertas.push({ ...base, clave: `solo_odoo|${fecha}|${c}`, tipo: "solo_odoo", severidad: "warn",
      titulo: `En Odoo pero no en la Hoja: ${nombre} ${n2(o.q)} ${o.u} (${fc(fecha)})`, detalle: `Orden(es) ${o.det.map((x) => `${x.mo} ${x.cantidad} ${x.unidad}`).join(" · ")}. No hay nada cargado en la Hoja de Producción ese día.` });
    else if (h && o) {
      const factor = Math.max(h.q, o.q) / Math.max(1e-9, Math.min(h.q, o.q));
      alertas.push({ ...base, clave: `distinto|${fecha}|${c}`, tipo: "distinto", severidad: factor >= 10 ? "critico" : "warn",
        titulo: `Cantidad distinta: ${nombre} (${fc(fecha)}) — Hoja ${n2(h.q)} ${h.u} · Odoo ${n2(o.q)} ${o.u}`,
        detalle: `Hoja: ${h.det.map((x) => `${x.hora} ${x.cantidad} ${x.unidad} ${x.quien}`).join(" · ")}. Odoo: ${o.det.map((x) => `${x.mo} ${x.cantidad} ${x.unidad}`).join(" · ")}.${factor >= 10 ? " La diferencia es de 10 veces o más: probablemente una unidad mal cargada (g / kg)." : ""}${h.u !== o.u ? " Las unidades no coinciden." : ""}` });
    }
  }
  if (pendHoy.length) alertas.push({ clave: `pendiente_hoy|${hoyAR}`, tipo: "pendiente_hoy", severidad: "info", fecha_ref: hoyAR, codigo: null,
    titulo: `Hoy: ${pendHoy.length} producto${pendHoy.length === 1 ? "" : "s"} de la Hoja todavía sin pasar a Odoo`, detalle: pendHoy.map((p) => `${p.nombre} ${p.parcial ? "faltan " : ""}${p.q} ${p.u}`).join(" · "), datos: { items: pendHoy } });

  const ahora = new Date().toISOString();
  // lo que el usuario ya revisó y descartó no se vuelve a abrir
  const { data: desc, error: ed } = await sb.from("control_alertas").select("clave").eq("area", "produccion").eq("estado", "descartada");
  if (ed) throw new Error("descartadas: " + ed.message); // sin esta lista se reabrirían avisos ya revisados
  const descartadas = new Set((desc || []).map((d) => d.clave));
  // de los días fuera de la ventana normal solo se mantienen los avisos que ya estaban abiertos
  const yaAbiertas = new Set((abiertasAntes || []).map((a) => a.clave));
  const filas = alertas.filter((a) => !descartadas.has(a.clave) && (String(a.fecha_ref) >= desde21 || yaAbiertas.has(a.clave))).map((a) => ({ ...a, area: "produccion", estado: "abierta", ultima_vez: ahora, resuelta_en: null, href: "produccion/control.html" }));
  if (filas.length) { const { error } = await sb.from("control_alertas").upsert(filas, { onConflict: "clave" }); if (error) throw new Error("alertas: " + error.message); }
  // lo que estaba abierto y ya no aparece, se da por resuelto
  // (solo los que se volvieron a revisar: uno más viejo que la ventana revisada queda como estaba)
  const vivas = new Set(filas.map((f) => f.clave));
  const resueltas = (abiertasAntes || []).filter((a) => String(a.fecha_ref || "") >= desde && !vivas.has(a.clave)).map((a) => a.clave);
  if (resueltas.length) await sb.from("control_alertas").update({ estado: "resuelta", resuelta_en: ahora }).in("clave", resueltas);
  // "Faltan materiales para el plan de hoy" lo escribe "Programar el día" al abrirse: si no se recalculó hoy, es de otro día y se cierra
  await sb.from("control_alertas").update({ estado: "resuelta", resuelta_en: ahora }).eq("tipo", "falta_mp").eq("estado", "abierta").lt("fecha_ref", hoyAR);
  const cuenta: Record<string, number> = {}; for (const a of alertas) cuenta[a.tipo] = (cuenta[a.tipo] || 0) + 1;
  return { ok: true, duracion_ms: Date.now() - t0, desde, hoja: (hoja || []).length, ordenes: mos.length, alertas: cuenta, resueltas: resueltas.length, unidades_odoo: [...new Set(mos.map((m) => m2oName(m.product_uom_id)))] };
}

// ====== Conteo de inventario: sincronizar con Odoo ======
// Para cada producto del conteo trae los movimientos hechos en Odoo DESDE la foto (entregas, fabricaciones,
// consumos, recepciones) y calcula lo ESPERADO al momento en que se contó:
//   esperado = stock de la foto + movimientos anteriores a `contado_en`
// Así una entrega hecha antes de contar no aparece como faltante, y una hecha después no se descuenta
// (cuando se contó, la mercadería todavía estaba). Solo lee Odoo; escribe en Core.
export async function modoConteoSync(body: Row) {
  const id = Number(body.conteo_id);
  if (!id) throw new Error("Falta conteo_id");
  const sb = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const { data: c, error: ec } = await sb.from("inv_conteos").select("*").eq("id", id).single();
  if (ec || !c) throw new Error("Conteo no encontrado");
  if (c.estado !== "abierto") throw new Error("El conteo ya está cerrado");
  const { data: lineas, error: el } = await sb.from("inv_conteo_lineas").select("codigo,odoo_qty,contado,contado_en,mov_override").eq("conteo_id", id).range(0, 4999);
  if (el) throw new Error(el.message);
  const foto = new Date(c.foto_odoo).getTime();
  const codigos = lineas!.map((l) => l.codigo);
  const prods = await ex("product.product", "search_read", [[["default_code", "in", codigos], ["active", "in", [true, false]]]], { fields: ["id", "default_code", "qty_available"] }) as Row[];
  const porId = new Map(prods.map((p) => [p.id, p]));
  const desde = new Date(foto - 60e3).toISOString().replace("T", " ").slice(0, 19);
  const movs = prods.length ? await ex("stock.move", "search_read", [[["product_id", "in", prods.map((p) => p.id)], ["state", "=", "done"], ["date", ">=", desde]]],
    { fields: ["product_id", "product_qty", "date", "location_id", "location_dest_id", "reference", "origin"] }) as Row[] : [];
  const locIds = [...new Set(movs.flatMap((m) => [m2o(m.location_id), m2o(m.location_dest_id)]).filter(Boolean))] as number[];
  const locs = locIds.length ? await ex("stock.location", "read", [locIds], { fields: ["id", "usage"] }) as Row[] : [];
  const interna = new Map(locs.map((l) => [l.id, l.usage === "internal"]));
  const porCod: Record<string, Row[]> = {};
  for (const m of movs) {
    const t = new Date(String(m.date).replace(" ", "T") + "Z").getTime();
    if (t <= foto) continue;                                     // ya estaba en la foto
    const entra = interna.get(m2o(m.location_dest_id)), sale = interna.get(m2o(m.location_id));
    if (entra === sale) continue;                                // movimiento interno: no cambia el total
    const cod = String(porId.get(m2o(m.product_id))?.default_code || "").trim();
    (porCod[cod] = porCod[cod] || []).push({ ref: m.reference || m.origin || "", q: (entra ? 1 : -1) * Number(m.product_qty), t, fecha: new Date(t).toISOString() });
  }
  const ahora = new Date().toISOString();
  const filas = lineas!.map((l) => {
    const ms = (porCod[l.codigo] || []).sort((a, b) => a.t - b.t);
    const corte = l.contado != null && l.contado_en ? new Date(l.contado_en).getTime() : Infinity;
    const ov = (l.mov_override || {}) as Record<string, boolean>;   // corrección a mano: "ya había salido/entrado cuando contaron"
    // Por defecto TODO movimiento ya validado cuenta como ocurrido: la mercadería sale (o entra) primero y se valida
    // en Odoo después. Se destilda a mano solo si de verdad pasó después de contar.
    const incluye = (m: Row) => (m.ref in ov ? !!ov[m.ref] : true);
    const antes = ms.filter(incluye).reduce((a, m) => a + m.q, 0);
    const p = prods.find((x) => String(x.default_code).trim() === l.codigo);
    return { conteo_id: id, codigo: l.codigo, esperado: Math.round((Number(l.odoo_qty || 0) + antes) * 10000) / 10000,
      odoo_actual: p ? Number(p.qty_available) : null,
      movimientos: ms.map((m) => ({ ref: m.ref, q: Math.round(m.q * 10000) / 10000, fecha: m.fecha, antes_de_contar: m.t <= corte })) };
  });
  for (let i = 0; i < filas.length; i += 200) {
    const { error } = await sb.from("inv_conteo_lineas").upsert(filas.slice(i, i + 200), { onConflict: "conteo_id,codigo" });
    if (error) throw new Error("guardar: " + error.message);
  }
  await sb.from("inv_conteos").update({ ultima_sync: ahora }).eq("id", id);
  return { ok: true, sincronizado: ahora, productos_con_movimientos: Object.keys(porCod).length, movimientos: movs.length };
}

// "Entrega de hoy": lo que un cliente retira/recibe un día puntual (ej. José pasa al mediodía).
// En Odoo marca sus entregas pendientes con la estrella (Urgente) y la fecha programada a esa hora;
// en Core guarda qué se lleva, y el programador lo pone como Hoy. quitar:true lo deshace.
export async function modoEntregaHoy(body: Row, usuario: Row) {
  const soId = Number(body.so_id);
  if (!soId) throw new Error("Falta so_id");
  const hoyAR = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  const fecha = String(body.fecha || hoyAR).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) throw new Error("Fecha inválida");
  const hora = String(body.hora || "12:00").slice(0, 5);
  if (!/^\d{2}:\d{2}$/.test(hora)) throw new Error("Hora inválida");
  const sb = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  const [so] = await ex("sale.order", "read", [[soId]], { fields: ["name", "company_id", "state", "partner_id"] }) as Row[];
  if (!so) throw new Error("Pedido no encontrado");
  if (m2o(so.company_id) !== 2) throw new Error("El pedido no es de VELAZQUEZ");
  const picks = await ex("stock.picking", "search_read", [[["sale_id", "=", soId], ["picking_type_code", "=", "outgoing"], ["state", "not in", ["done", "cancel"]]]], { fields: ["id", "name"] }) as Row[];

  if (body.quitar) {
    if (picks.length) await ex("stock.picking", "write", [picks.map((p) => p.id), { priority: "0" }]);
    const { error } = await sb.from("prod_plan_entregas").delete().eq("so_id", soId).eq("fecha", fecha);
    if (error) throw new Error("borrar: " + error.message);
    return { ok: true, numero: so.name, quitada: true, entregas: picks.map((p) => p.name) };
  }

  const items = ((body.items as Row[]) || []).map((i) => ({ c: String(i.c), n: String(i.n || ""), q: Number(i.q) })).filter((i) => i.c && i.q > 0);
  if (!items.length) throw new Error("No hay nada para entregar");
  if (picks.length) {
    // hora Argentina (UTC-3) → UTC, que es como guarda Odoo
    const utc = new Date(`${fecha}T${hora}:00-03:00`).toISOString().replace("T", " ").slice(0, 19);
    await ex("stock.picking", "write", [picks.map((p) => p.id), { priority: "1", scheduled_date: utc }]);
  }
  const { error } = await sb.from("prod_plan_entregas").upsert({
    so_id: soId, fecha, numero: so.name, cliente: m2oName(so.partner_id), hora, items, nota: body.nota || null,
    pickings: picks.map((p) => p.name).join(", ") || null, creado: new Date().toISOString(), creado_por: usuario?.email || null,
  }, { onConflict: "so_id,fecha" });
  if (error) throw new Error("guardar: " + error.message);
  return { ok: true, numero: so.name, estado: so.state, entregas: picks.map((p) => p.name), sin_entrega_en_odoo: !picks.length };
}

// Postergar (o volver a programar) un pedido entero, un producto de un pedido, o algo para stock (so_id 0).
// Pedido entero → además mueve la fecha prevista de sus entregas pendientes en Odoo.
export async function modoPostergar(body: Row, usuario: Row) {
  const soId = Number(body.so_id || 0);
  const sku = String(body.sku || "*");
  const hasta = body.hasta ? String(body.hasta).slice(0, 10) : null;   // null = volver a programar
  if (hasta && !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) throw new Error("Fecha inválida");
  const sb = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  let numero: string | null = null;
  const odoo: Row = {};
  if (soId) {
    const [so] = await ex("sale.order", "read", [[soId]], { fields: ["name", "company_id"] }) as Row[];
    if (!so) throw new Error("Pedido no encontrado");
    if (m2o(so.company_id) !== 2) throw new Error("El pedido no es de VELAZQUEZ");
    numero = so.name;
    if (sku === "*") {
      const picks = await ex("stock.picking", "search_read", [[["sale_id", "=", soId], ["picking_type_code", "=", "outgoing"], ["state", "not in", ["done", "cancel"]]]], { fields: ["id", "name", "scheduled_date"] }) as Row[];
      // 12:00 hora Argentina = 15:00 UTC (Odoo guarda en UTC)
      const fecha = (hasta || new Date().toISOString().slice(0, 10)) + " 15:00:00";
      if (picks.length) await ex("stock.picking", "write", [picks.map((p) => p.id), { scheduled_date: fecha }]);
      odoo.entregas = picks.map((p) => ({ nombre: p.name, antes: p.scheduled_date, ahora: fecha }));
    }
  }
  if (hasta) {
    const { error } = await sb.from("prod_plan_postergados").upsert({ so_id: soId, numero, sku, hasta, motivo: body.motivo || null, creado: new Date().toISOString(), creado_por: usuario?.email || null }, { onConflict: "so_id,sku" });
    if (error) throw new Error("guardar: " + error.message);
  } else {
    const { error } = await sb.from("prod_plan_postergados").delete().eq("so_id", soId).eq("sku", sku);
    if (error) throw new Error("borrar: " + error.message);
  }
  return { ok: true, so_id: soId, numero, sku, hasta, odoo };
}

// Clasifica las etiquetas de prioridad por nombre (los ids quedan en la foto).
function clavePrioridad(nombre: string): string | null {
  const n = nombre.toLowerCase();
  if (n.includes("parcial")) return "parcial";
  if (n.includes("hoy")) return "hoy";
  if (n.includes("2-3")) return "23d";
  if (n.includes("1 día") || n.includes("1 dia")) return "1d";
  return null;
}

async function leerTags(): Promise<{ tags: Row[]; prioridad: Record<string, number> }> {
  const tags = await ex("crm.tag", "search_read", [[]], { fields: ["id", "name", "color"] }) as Row[];
  const prioridad: Record<string, number> = {};
  for (const t of tags) { const k = clavePrioridad(String(t.name)); if (k && !prioridad[k]) prioridad[k] = t.id; }
  return { tags, prioridad };
}

// default_code + datos de producto para un conjunto de ids
async function productos(ids: number[]): Promise<Map<number, Row>> {
  const out = new Map<number, Row>();
  for (let i = 0; i < ids.length; i += 300) {
    const r = await ex("product.product", "read", [ids.slice(i, i + 300)], { fields: ["id", "default_code", "name", "type", "is_storable", "uom_id"] }) as Row[];
    for (const p of r) out.set(p.id, p);
  }
  return out;
}

export async function modoPlan() {
  const t0 = Date.now();
  const sb = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const { data: cfg } = await sb.from("prod_plan_config").select("*").eq("id", 1).maybeSingle();
  const ventana = Number(cfg?.ventana_dias ?? 120);
  const desde = new Date(Date.now() - ventana * 864e5).toISOString().slice(0, 10);

  // 1) Etiquetas (y crear 🔄 Entrega parcial si no existe — aprobado por el usuario 6-oct-2026)
  let { tags, prioridad } = await leerTags();
  let tagCreado = false;
  if (!prioridad.parcial) {
    await ex("crm.tag", "create", [{ name: TAG_PARCIAL, color: 4 }]);
    tagCreado = true;
    ({ tags, prioridad } = await leerTags());
  }

  // 2) Pedidos abiertos (confirmados + presupuestos) con lo que falta entregar
  const so = await ex("sale.order", "search_read", [[
    ["company_id", "=", 2], ["state", "in", ["draft", "sent", "sale"]], ["delivery_status", "!=", "full"],
  ]], { fields: ["id", "name", "partner_id", "state", "date_order", "commitment_date", "delivery_status", "tag_ids", "amount_total", "source_id", "client_order_ref"] }) as Row[];
  const soIds = so.map((s) => s.id);
  const lin = soIds.length ? await ex("sale.order.line", "search_read", [[["order_id", "in", soIds], ["display_type", "=", false]]],
    { fields: ["order_id", "product_id", "product_uom_qty", "qty_delivered"] }) as Row[] : [];
  const prodL = await productos([...new Set(lin.map((l) => m2o(l.product_id)).filter(Boolean))] as number[]);
  const lineasPorSo = new Map<number, Row[]>();
  for (const l of lin) {
    const p = prodL.get(m2o(l.product_id));
    if (!p || p.type === "service" || !p.default_code) continue;   // envíos, descuentos, retiro
    const pend = Number(l.product_uom_qty) - Number(l.qty_delivered);
    if (pend <= 0) continue;
    const k = m2o(l.order_id);
    if (!lineasPorSo.has(k)) lineasPorSo.set(k, []);
    lineasPorSo.get(k)!.push({ c: String(p.default_code).trim(), n: p.name, pedido: Number(l.product_uom_qty), entregado: Number(l.qty_delivered), pend });
  }
  const pedidos = so.map((s) => ({
    id: s.id, numero: s.name, cliente: m2oName(s.partner_id), partner_id: m2o(s.partner_id),
    estado: s.state, entrega: s.delivery_status || null,
    fecha: dia(s.date_order), compromiso: diaAR(s.commitment_date),   // fecha de despacho (dia AR): manda la prioridad desde el 23/10/2026
    tag_ids: s.tag_ids || [], monto: Number(s.amount_total || 0),
    origen_id: m2o(s.source_id), origen: m2oName(s.source_id),
    ml: m2o(s.source_id) === ML_SOURCE, tn: m2o(s.source_id) === TN_SOURCE,
    ref: s.client_order_ref || null,
    lineas: lineasPorSo.get(s.id) || [],
  })).filter((p) => p.lineas.length);

  // 3) Stock de todo lo inventariable con código (terminado 1/4, granel 9, MP 2, envases 3)
  const stockRaw = await ex("product.product", "search_read", [[["default_code", "!=", false], ["active", "=", true], ["is_storable", "=", true]]],
    { fields: ["default_code", "name", "qty_available", "free_qty", "uom_id"] }) as Row[];
  const stock = stockRaw.map((p) => ({ c: String(p.default_code).trim(), n: p.name, disp: Number(p.qty_available || 0), libre: Number(p.free_qty || 0), uom: m2oName(p.uom_id) }));

  // 4) Ventas confirmadas de la ventana, renglón por renglón (para separar goteo de pedidos grandes)
  const vl = await ex("sale.order.line", "search_read", [[
    ["order_id.company_id", "=", 2], ["order_id.state", "in", ["sale", "done"]], ["order_id.date_order", ">=", desde], ["display_type", "=", false],
  ]], { fields: ["order_id", "product_id", "product_uom_qty"] }) as Row[];
  const vSo = [...new Set(vl.map((l) => m2o(l.order_id)))] as number[];
  const soInfo = new Map<number, Row>();
  for (let i = 0; i < vSo.length; i += 500) {
    const r = await ex("sale.order", "read", [vSo.slice(i, i + 500)], { fields: ["name", "partner_id", "date_order", "source_id", "tag_ids"] }) as Row[];
    for (const o of r) soInfo.set(o.id, o);
  }
  const prodV = await productos([...new Set(vl.map((l) => m2o(l.product_id)).filter(Boolean))] as number[]);
  const ventas: Row[] = [];
  for (const l of vl) {
    const p = prodV.get(m2o(l.product_id)); const o = soInfo.get(m2o(l.order_id));
    if (!p || !o || p.type === "service" || !p.default_code) continue;
    ventas.push({ c: String(p.default_code).trim(), o: o.name, so: o.id, p: m2o(o.partner_id), cli: m2oName(o.partner_id), f: dia(o.date_order), q: Number(l.product_uom_qty), s: m2o(o.source_id), t: o.tag_ids || [] });
  }

  // 5) Producción hecha por día y producto (para calibrar la capacidad real)
  const prodRaw = await agrupar(ex, "mrp.production", [["company_id", "=", 2], ["state", "=", "done"], ["date_start", ">=", desde]], ["product_qty:sum"], ["product_id", "date_start:day"]) as Row[];
  const prodPids = [...new Set(prodRaw.map((r) => m2o(r.product_id)).filter(Boolean))] as number[];
  const prodP = await productos(prodPids);
  const produccion = prodRaw.map((r) => ({ c: String(prodP.get(m2o(r.product_id))?.default_code || "").trim(), d: r["date_start:day"], q: Number(r.product_qty || 0), n: Number(r.__count || 0) })).filter((r) => r.c);

  // 5b) Cada orden de fabricación hecha (para aprender lotes de elaboración y tandas de fraccionado)
  const moHechas = await ex("mrp.production", "search_read", [[["company_id", "=", 2], ["state", "=", "done"], ["date_start", ">=", desde]]],
    { fields: ["product_id", "product_qty", "product_uom_id", "date_start"] }) as Row[];
  const moHP = await productos([...new Set(moHechas.map((m) => m2o(m.product_id)).filter(Boolean))] as number[]);
  const mo = moHechas.map((m) => { const b = aBase(Number(m.product_qty), m2oName(m.product_uom_id)); return { c: String(moHP.get(m2o(m.product_id))?.default_code || "").trim(), q: b.q, u: b.u, f: fechaAR(m.date_start) }; }).filter((m) => m.c);

  // 5c) Historial de entregas (180 días): de a cuánto y cada cuánto se le entrega a cada cliente
  const desdeEnt = new Date(Date.now() - 180 * 864e5).toISOString().slice(0, 10);
  const mv = await ex("stock.move", "search_read", [[["company_id", "=", 2], ["state", "=", "done"], ["location_dest_id.usage", "=", "customer"], ["date", ">=", desdeEnt]]],
    { fields: ["date", "product_id", "quantity", "picking_id", "origin"] }) as Row[];
  const mvP = await productos([...new Set(mv.map((m) => m2o(m.product_id)).filter(Boolean))] as number[]);
  const soNombres = [...new Set(mv.map((m) => m.origin).filter((o) => typeof o === "string" && o.startsWith("S")))] as string[];
  const soPartner = new Map<string, Row>();
  for (let i = 0; i < soNombres.length; i += 300) {
    const r = await ex("sale.order", "search_read", [[["name", "in", soNombres.slice(i, i + 300)]]], { fields: ["id", "name", "partner_id"] }) as Row[];
    for (const o of r) soPartner.set(o.name, o);
  }
  const entregas = mv.map((m) => {
    const o = soPartner.get(m.origin);
    return { c: String(mvP.get(m2o(m.product_id))?.default_code || "").trim(), q: Number(m.quantity), f: dia(m.date), pick: m2o(m.picking_id), so: o?.name || null, so_id: o?.id || null, p: o ? m2o(o.partner_id) : null, cli: o ? m2oName(o.partner_id) : null };
  }).filter((e) => e.c && e.so);

  // 6) Órdenes de fabricación abiertas
  const moAb = await ex("mrp.production", "search_read", [[["company_id", "=", 2], ["state", "in", ["draft", "confirmed", "progress", "to_close"]]]],
    { fields: ["name", "product_id", "product_qty", "state", "date_start", "origin"] }) as Row[];
  const moP = await productos([...new Set(moAb.map((m) => m2o(m.product_id)).filter(Boolean))] as number[]);
  const mo_abiertas = moAb.map((m) => ({ nombre: m.name, c: String(moP.get(m2o(m.product_id))?.default_code || "").trim(), q: Number(m.product_qty), estado: m.state, inicio: dia(m.date_start), origen: m.origin || null }));

  // 7) Kits (combos y packs = mrp.bom tipo phantom): para explotarlos en sus productos reales
  const boms = await ex("mrp.bom", "search_read", [[["type", "=", "phantom"], ["active", "=", true], "|", ["company_id", "=", 2], ["company_id", "=", false]]],
    { fields: ["id", "product_tmpl_id", "product_id", "product_qty", "bom_line_ids"] }) as Row[];
  const bl = boms.length ? await ex("mrp.bom.line", "read", [boms.flatMap((b) => b.bom_line_ids)], { fields: ["bom_id", "product_id", "product_qty"] }) as Row[] : [];
  const tmplIds = [...new Set(boms.filter((b) => !b.product_id).map((b) => m2o(b.product_tmpl_id)))] as number[];
  const variantes = tmplIds.length ? await ex("product.product", "search_read", [[["product_tmpl_id", "in", tmplIds]]], { fields: ["id", "default_code", "product_tmpl_id"] }) as Row[] : [];
  const blP = await productos([...new Set(bl.map((l) => m2o(l.product_id)).filter(Boolean))] as number[]);
  const kitP = await productos([...new Set(boms.map((b) => m2o(b.product_id)).filter(Boolean))] as number[]);
  const kits: Record<string, { c: string; q: number }[]> = {};
  for (const b of boms) {
    const comps = bl.filter((l) => m2o(l.bom_id) === b.id).map((l) => ({ c: String(blP.get(m2o(l.product_id))?.default_code || "").trim(), q: Number(l.product_qty) / Number(b.product_qty || 1) })).filter((x) => x.c);
    if (!comps.length) continue;   // receta vacía (ej. bom 324 duplicada)
    const codigos = b.product_id ? [kitP.get(m2o(b.product_id))?.default_code]
      : variantes.filter((v) => m2o(v.product_tmpl_id) === m2o(b.product_tmpl_id)).map((v) => v.default_code);
    for (const c of codigos) if (c && !kits[String(c).trim()]) kits[String(c).trim()] = comps;
  }

  const datos = {
    generado: new Date().toISOString(), ventana_dias: ventana, desde,
    tags, prioridad, ml_source: ML_SOURCE, tn_source: TN_SOURCE,
    pedidos, stock, ventas, produccion, mo, entregas, mo_abiertas, kits,
  };
  const { error } = await sb.from("prod_plan_snapshot").insert({ datos });
  if (error) throw new Error("guardar foto: " + error.message);
  // dejar solo las últimas 15 fotos
  const { data: viejas } = await sb.from("prod_plan_snapshot").select("id").order("id", { ascending: false }).range(15, 200);
  if (viejas?.length) await sb.from("prod_plan_snapshot").delete().in("id", viejas.map((v) => v.id));

  return {
    ok: true, duracion_ms: Date.now() - t0, tag_parcial_id: prioridad.parcial, tag_creado: tagCreado,
    resumen: { pedidos: pedidos.length, confirmados: pedidos.filter((p) => p.estado === "sale").length, lineas: pedidos.reduce((a, p) => a + p.lineas.length, 0), stock: stock.length, ventas: ventas.length, produccion: produccion.length, mo: mo.length, entregas: entregas.length, mo_abiertas: mo_abiertas.length, kits: Object.keys(kits).length },
  };
}

// Dia habil (lunes a viernes) a "habiles" dias de hoy, en Argentina, como yyyy-mm-dd.
function diaHabilAR(habiles: number): string {
  const d = new Date(Date.now() - 3 * 3600 * 1000);
  d.setUTCHours(12, 0, 0, 0);
  const finde = () => d.getUTCDay() === 0 || d.getUTCDay() === 6;
  while (finde()) d.setUTCDate(d.getUTCDate() + 1);
  for (let n = 0; n < habiles; n++) { d.setUTCDate(d.getUTCDate() + 1); while (finde()) d.setUTCDate(d.getUTCDate() + 1); }
  return d.toISOString().slice(0, 10);
}

// Cambia la prioridad de UN pedido. Desde el 23/10/2026 la prioridad es la FECHA DE DESPACHO
// (commitment_date, la pildora de color del listado de ventas de Odoo); las etiquetas Hoy / 1 dia /
// 2-3 dias se borraron. prioridad: hoy | 1d (proximo dia habil) | 23d (en 2 dias habiles) |
// parcial (etiqueta 🔄 Entrega parcial, sin fecha) | ninguna (sin fecha y sin 🔄). O una fecha
// exacta: fecha = "AAAA-MM-DD". FLEX, Listo y cualquier otra etiqueta quedan como estaban.
export async function modoEtiquetar(body: Row) {
  const soId = Number(body.so_id);
  const clave = String(body.prioridad || "");
  const fechaPedida = body.fecha ? String(body.fecha).slice(0, 10) : "";
  if (!soId) throw new Error("Falta so_id");
  if (fechaPedida && !/^\d{4}-\d{2}-\d{2}$/.test(fechaPedida)) throw new Error("Fecha invalida: " + fechaPedida);
  if (!fechaPedida && !["hoy", "1d", "23d", "parcial", "ninguna"].includes(clave)) throw new Error("Prioridad desconocida: " + clave);
  const { prioridad } = await leerTags();
  const tagParcial = prioridad.parcial;
  const [so] = await ex("sale.order", "read", [[soId]], { fields: ["name", "company_id", "tag_ids", "state", "commitment_date"] }) as Row[];
  if (!so) throw new Error("Pedido no encontrado");
  if (m2o(so.company_id) !== 2) throw new Error("El pedido no es de VELAZQUEZ");
  const vals: Row = {};
  const tiene = (so.tag_ids || []).includes(tagParcial);
  let diaNuevo: string | null = null;
  if (fechaPedida) diaNuevo = fechaPedida;
  else if (clave === "hoy") diaNuevo = diaHabilAR(0);
  else if (clave === "1d") diaNuevo = diaHabilAR(1);
  else if (clave === "23d") diaNuevo = diaHabilAR(2);
  // la fecha va a las 12:00 de Argentina (15:00 UTC, como guarda Odoo)
  vals.commitment_date = diaNuevo ? diaNuevo + " 15:00:00" : false;
  if (tagParcial) {
    if (clave === "parcial" && !tiene) vals.tag_ids = [[4, tagParcial]];
    if (clave !== "parcial" && tiene) vals.tag_ids = [[3, tagParcial]];
  }
  await ex("sale.order", "write", [[soId], vals]);
  const [desp] = await ex("sale.order", "read", [[soId]], { fields: ["tag_ids", "commitment_date"] }) as Row[];
  return { ok: true, numero: so.name, antes: so.tag_ids, despues: desp.tag_ids, tag_ids: desp.tag_ids,
    compromiso_antes: diaAR(so.commitment_date), compromiso: diaAR(desp.commitment_date) };
}

// ====== Recetas de Odoo (solo lectura) ======
// Todas las listas de materiales de VELAZQUEZ con sus componentes, para comparar con las fórmulas
// y presentaciones de Core. No escribe nada.
export async function modoRecetasOdoo() {
  const boms = await ex("mrp.bom", "search_read", [[["company_id", "in", [2, false]], ["active", "=", true]]],
    { fields: ["id", "product_tmpl_id", "product_id", "product_qty", "product_uom_id", "type", "code"] }) as Row[];
  const lineas = boms.length ? await ex("mrp.bom.line", "search_read", [[["bom_id", "in", boms.map((b) => b.id)]]],
    { fields: ["bom_id", "product_id", "product_qty", "product_uom_id"] }) as Row[] : [];
  const tmplIds = [...new Set(boms.map((b) => m2o(b.product_tmpl_id)).filter(Boolean))];
  const tmpl = new Map<number, Row>();
  for (let i = 0; i < tmplIds.length; i += 300) {
    const r = await ex("product.template", "read", [tmplIds.slice(i, i + 300)], { fields: ["id", "default_code", "name"] }) as Row[];
    for (const t of r) tmpl.set(t.id, t);
  }
  const prod = await productos([...new Set([...lineas.map((l) => m2o(l.product_id)), ...boms.map((b) => m2o(b.product_id))].filter(Boolean))] as number[]);
  const porBom = new Map<number, Row[]>();
  for (const l of lineas) {
    const p = prod.get(m2o(l.product_id));
    const k = m2o(l.bom_id); if (!porBom.has(k)) porBom.set(k, []);
    porBom.get(k)!.push({ c: p?.default_code || null, n: p?.name || m2oName(l.product_id), q: Number(l.product_qty), u: m2oName(l.product_uom_id) });
  }
  return { ok: true, recetas: boms.map((b) => {
    const t = tmpl.get(m2o(b.product_tmpl_id)); const v = b.product_id ? prod.get(m2o(b.product_id)) : null;
    return { id: b.id, c: v?.default_code || t?.default_code || null, n: v?.name || t?.name, tipo: b.type, q: Number(b.product_qty), u: m2oName(b.product_uom_id), ref: b.code || null, variante: !!b.product_id, lineas: porBom.get(b.id) || [] };
  }) };
}
