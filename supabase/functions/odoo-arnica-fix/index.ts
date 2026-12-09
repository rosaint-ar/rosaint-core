import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// odoo-arnica-fix (v2, 2-nov-2026) — ajuste puntual de inventario en Odoo, company 2.
// Nació para el árnica (20106); ahora sirve para cualquier código, con control de acceso.
// Acciones:
//   inspect  {codigo}                         → producto + renglones de stock (lotes) en ubicaciones internas
//   ajustar  {codigo, objetivo, esperado}     → deja el stock total en `objetivo`. NO escribe si el stock actual
//            no es `esperado` (± 0,0005): así nunca se pisa algo que cambió desde que se miró.
//            Si baja: descuenta de los lotes más viejos primero; si sube: suma al lote más nuevo.
//            Un renglón negativo se lleva primero a 0.
//   receta     {codigo}                                    → listas de materiales y renglones
//   receta_set {codigo, componente, cantidad, esperado}    → cambia la cantidad de un componente (freno si no es `esperado`)
const ODOO_URL = Deno.env.get("ODOO_URL")!;
const ODOO_DB = Deno.env.get("ODOO_DB")!;
const ODOO_LOGIN = Deno.env.get("ODOO_LOGIN")!;
const ODOO_KEY = Deno.env.get("ODOO_KEY")!;
const COMPANY_ID = 2;
const CTX = { allowed_company_ids: [COMPANY_ID], company_id: COMPANY_ID, lang: "es_ES" };
type Row = Record<string, unknown>;
const m2oName = (v: unknown): string => (Array.isArray(v) ? String(v[1] ?? "") : "");
const r4 = (x: number) => Math.round(x * 10000) / 10000;

async function jsonrpc(service: string, method: string, args: unknown[]): Promise<unknown> {
  const res = await fetch(`${ODOO_URL}/jsonrpc`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: { service, method, args }, id: Math.floor(Math.random() * 1e9) }) });
  const j = await res.json();
  if (j.error) throw new Error("Odoo: " + JSON.stringify(j.error?.data?.message || j.error?.message || j.error));
  return j.result;
}
let _uid: number | null = null;
async function auth(): Promise<number> { if (_uid) return _uid; const uid = await jsonrpc("common", "authenticate", [ODOO_DB, ODOO_LOGIN, ODOO_KEY, {}]); if (!uid) throw new Error("Auth Odoo fallida"); _uid = uid as number; return _uid; }
// ── Detecta en qué versión de Odoo estamos (18 o 19) y lo recuerda. Ver odoo-19-renombres-api.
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

async function callRaw(model: string, method: string, args: unknown[], kwargs: Record<string, unknown> = {}) {
  const uid = await auth(); const ctx = { ...CTX, ...((kwargs.context as Record<string, unknown>) || {}) };
  return await jsonrpc("object", "execute_kw", [ODOO_DB, uid, ODOO_KEY, model, method, args, { ...kwargs, context: ctx }]);
}
// Todo pasa por el puente de nombres de Odoo 19 (en la 18 no hace nada)
const call: ExecOdoo = (model, method, args, kw = {}) => exec19(callRaw, model, method, args, kw);
async function producto(cod: string): Promise<Row> {
  const r = await call("product.product", "search_read", [[["default_code", "=", cod]]], { fields: ["id", "name", "qty_available", "virtual_available", "uom_id"] }) as Row[];
  if (!r.length) throw new Error("No existe " + cod); return r[0];
}
async function renglones(pid: number): Promise<Row[]> {
  return await call("stock.quant", "search_read", [[["product_id", "=", pid], ["location_id.usage", "=", "internal"], ["company_id", "=", COMPANY_ID]]],
    { fields: ["id", "location_id", "lot_id", "quantity", "reserved_quantity", "in_date"], order: "in_date asc, id asc" }) as Row[];
}
const ver = (q: Row[]) => q.map((x) => ({ id: x.id, ubicacion: m2oName(x.location_id), lote: m2oName(x.lot_id) || null, cantidad: x.quantity, reservado: x.reserved_quantity, entrada: x.in_date }));

// ===== Control de acceso: sesión de Core o clave interna (x-cron-key) =====
async function accesoPermitido(req: Request): Promise<string | null> {
  const interna = Deno.env.get("CONTROL_CRON_KEY") || "";
  if (interna && req.headers.get("x-cron-key") === interna) return "proceso interno";
  const a = req.headers.get("Authorization") || "";
  if (!a.startsWith("Bearer ")) return null;
  try {
    const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/user`, { headers: { apikey: req.headers.get("apikey") || "", Authorization: a } });
    if (!r.ok) return null; const u = await r.json(); return u?.email || null;
  } catch { return null; }
}

Deno.serve(async (req: Request) => {
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-key", "Content-Type": "application/json" };
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const quien = await accesoPermitido(req);
  if (!quien) return new Response(JSON.stringify({ ok: false, error: "No autorizado" }), { status: 401, headers: cors });
  try {
    let body: Record<string, unknown> = {}; try { body = await req.json(); } catch { /* */ }
    const accion = String(body.accion || "inspect");
    const cod = String(body.codigo || "").trim();
    if (!cod) throw new Error("Falta codigo");
    const p = await producto(cod); const pid = p.id as number;

    if (accion === "inspect") {
      const q = await renglones(pid);
      return new Response(JSON.stringify({ ok: true, accion, producto: p, suma: r4(q.reduce((a, x) => a + Number(x.quantity || 0), 0)), renglones: ver(q) }), { headers: cors });
    }

    if (accion === "ajustar") {
      const objetivo = Number(body.objetivo), esperado = Number(body.esperado);
      if (!Number.isFinite(objetivo) || objetivo < 0) throw new Error("objetivo inválido");
      if (!Number.isFinite(esperado)) throw new Error("Falta esperado (el stock que se vio antes de ajustar)");
      const q = await renglones(pid);
      const suma = r4(q.reduce((a, x) => a + Number(x.quantity || 0), 0));
      if (Math.abs(suma - esperado) > 0.0005) throw new Error(`El stock cambió: se esperaba ${esperado} y hay ${suma}. No se ajustó nada.`);
      if (!q.length) throw new Error("No hay renglón de stock interno para ajustar");
      const nuevo: Record<number, number> = {}; for (const x of q) nuevo[x.id as number] = Number(x.quantity || 0);
      let delta = r4(objetivo - suma);
      // 1) renglones negativos a 0 (absorben parte de la diferencia)
      for (const x of q) { const v = nuevo[x.id as number]; if (v < 0) { delta = r4(delta + v); nuevo[x.id as number] = 0; } }
      if (delta < 0) {
        // 2) falta: se descuenta de los lotes más viejos primero
        for (const x of q) { if (delta >= 0) break; const id = x.id as number; const saca = Math.min(nuevo[id], -delta); nuevo[id] = r4(nuevo[id] - saca); delta = r4(delta + saca); }
        if (delta < -0.0005) throw new Error("No alcanza el stock para bajar hasta el objetivo");
      } else if (delta > 0) {
        // 3) sobra: se suma al lote más nuevo
        const ult = q[q.length - 1].id as number; nuevo[ult] = r4(nuevo[ult] + delta); delta = 0;
      }
      const cambia = q.filter((x) => Math.abs(nuevo[x.id as number] - Number(x.quantity || 0)) > 1e-6);
      for (const x of cambia) await call("stock.quant", "write", [[x.id], { inventory_quantity: nuevo[x.id as number] }]);
      if (cambia.length) await call("stock.quant", "action_apply_inventory", [cambia.map((x) => x.id)]);
      const despues = await renglones(pid); const p2 = await producto(cod);
      return new Response(JSON.stringify({ ok: true, accion, codigo: cod, por: quien, antes: suma, objetivo, despues: p2.qty_available, virtual_despues: p2.virtual_available,
        cambios: cambia.map((x) => ({ id: x.id, lote: m2oName(x.lot_id) || null, de: x.quantity, a: nuevo[x.id as number] })), renglones: ver(despues) }), { headers: cors });
    }
    if (accion === "pendientes") {
      // movimientos sin terminar del producto (qué tiene apartado / por entrar)
      const mv = await call("stock.move", "search_read", [[["product_id", "=", pid], ["state", "not in", ["done", "cancel", "draft"]], ["company_id", "=", COMPANY_ID]]],
        { fields: ["id", "reference", "origin", "date", "state", "product_uom_qty", "quantity", "raw_material_production_id", "production_id", "location_id", "location_dest_id"] }) as Row[];
      return new Response(JSON.stringify({ ok: true, accion, codigo: cod, movimientos: mv.map((m) => ({ id: m.id, ref: m.reference, origen: m.origin, fecha: m.date, estado: m.state, qty: m.product_uom_qty, hecho: m.quantity,
        consume_mo: m.raw_material_production_id ? m2oName(m.raw_material_production_id) : null, produce_mo: m.production_id ? m2oName(m.production_id) : null, de: m2oName(m.location_id), a: m2oName(m.location_dest_id) })) }), { headers: cors });
    }

    if (accion === "mo_fecha") {
      // mo_fecha {codigo, mo, fecha:"YYYY-MM-DD HH:MM:SS" (UTC)} → cambia la fecha de la orden y de sus movimientos de stock
      const nombre = String(body.mo || "").trim(); const f = String(body.fecha || "").trim();
      if (!nombre || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(f)) throw new Error("Falta mo o fecha (YYYY-MM-DD HH:MM:SS, UTC)");
      const mos = await call("mrp.production", "search_read", [[["name", "=", nombre], ["company_id", "=", COMPANY_ID]]], { fields: ["id", "product_id", "date_start", "date_finished", "move_raw_ids", "move_finished_ids", "state"] }) as Row[];
      if (mos.length !== 1) throw new Error("No encuentro la orden " + nombre);
      const mo = mos[0];
      if (m2oName(mo.product_id).indexOf(`[${cod}]`) < 0) throw new Error(`La orden ${nombre} no es de ${cod}`);
      const movs = [...(mo.move_raw_ids as number[]), ...(mo.move_finished_ids as number[])];
      const lineas = await call("stock.move.line", "search", [[["move_id", "in", movs]]]) as number[];
      await call("mrp.production", "write", [[mo.id], { date_start: f, date_finished: f }]);
      if (movs.length) await call("stock.move", "write", [movs, { date: f }]);
      if (lineas.length) await call("stock.move.line", "write", [lineas, { date: f }]);
      const r = await call("mrp.production", "read", [[mo.id]], { fields: ["date_start", "date_finished"] }) as Row[];
      return new Response(JSON.stringify({ ok: true, accion, mo: nombre, por: quien, antes: { inicio: mo.date_start, fin: mo.date_finished }, ahora: r[0], movimientos: movs.length, lineas: lineas.length }), { headers: cors });
    }

    if (accion === "mo_origen") {
      // mo_origen {codigo, mo, origen} → corrige el texto "Origen" de una orden del producto
      const nombre = String(body.mo || "").trim(); const origen = String(body.origen || "").trim();
      if (!nombre || !origen) throw new Error("Faltan mo u origen");
      const ids = await call("mrp.production", "search", [[["name", "=", nombre], ["company_id", "=", COMPANY_ID], ["product_id", "=", pid]]]) as number[];
      if (ids.length !== 1) throw new Error("No encuentro la orden " + nombre + " de " + cod);
      await call("mrp.production", "write", [ids, { origin: origen }]);
      const r = await call("mrp.production", "read", [ids], { fields: ["name", "origin"] }) as Row[];
      return new Response(JSON.stringify({ ok: true, accion, mo: r[0] }), { headers: cors });
    }

    if (accion === "mo_crear") {
      // mo_crear {codigo, qty, inicio (UTC "YYYY-MM-DD HH:MM:SS"), origen?} → crea y confirma una orden con la receta vigente
      const qty = Number(body.qty); if (!Number.isFinite(qty) || qty <= 0) throw new Error("Falta qty");
      const inicio = String(body.inicio || "").trim(); if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(inicio)) throw new Error("inicio inválido");
      const boms = await call("mrp.bom", "search", [[["product_tmpl_id.product_variant_ids", "in", [pid]], ["company_id", "in", [COMPANY_ID, false]], ["active", "=", true], ["type", "=", "normal"]]]) as number[];
      if (boms.length !== 1) throw new Error(`Se esperaba 1 receta y hay ${boms.length}`);
      const id = await call("mrp.production", "create", [{ product_id: pid, product_qty: qty, product_uom_id: (p.uom_id as unknown[])[0], bom_id: boms[0], company_id: COMPANY_ID, date_start: inicio, origin: String(body.origen || "") || false }]) as number;
      await call("mrp.production", "action_confirm", [[id]]);
      await call("mrp.production", "write", [[id], { date_start: inicio }]);
      const r = await call("mrp.production", "read", [[id]], { fields: ["name", "state", "date_start"] }) as Row[];
      return new Response(JSON.stringify({ ok: true, accion, por: quien, mo: r[0] }), { headers: cors });
    }

    if (accion === "mo_ver" || accion === "mo_confirmar") {
      // mo_ver {codigo, mo} → estado y componentes; mo_confirmar {codigo, mo, consumos:{codigoComp: qty}} → fija consumos y la marca hecha
      const nombre = String(body.mo || "").trim(); if (!nombre) throw new Error("Falta mo");
      const mos = await call("mrp.production", "search_read", [[["name", "=", nombre], ["company_id", "=", COMPANY_ID]]],
        { fields: ["id", "name", "state", "product_id", "product_qty", "qty_producing",
          ...(await serieOdoo() < 19 ? ["lot_producing_id"] : ["lot_producing_ids"]), "move_raw_ids", "move_finished_ids"] }) as Row[];
      if (mos.length !== 1) throw new Error("No encuentro la orden " + nombre);
      const mo = mos[0];
      if (m2oName(mo.product_id).indexOf(`[${cod}]`) < 0) throw new Error(`La orden ${nombre} no es de ${cod}`);
      const leerRaw = async () => await call("stock.move", "read", [mo.move_raw_ids as number[]], { fields: ["id", "product_id", "product_uom_qty", "quantity", "picked", "state"] }) as Row[];
      const raw = await leerRaw();
      const verRaw = (rs: Row[]) => rs.map((m) => ({ id: m.id, componente: m2oName(m.product_id), a_consumir: m.product_uom_qty, consumido: m.quantity, estado: m.state }));
      if (accion === "mo_ver") {
        const ml = await call("stock.move.line", "search_read", [[["move_id", "in", mo.move_raw_ids as number[]]]], { fields: ["product_id", "lot_id", "quantity"] }) as Row[];
        const lotIds = ml.map((l) => Array.isArray(l.lot_id) ? (l.lot_id as unknown[])[0] as number : 0).filter(Boolean);
        const lots = lotIds.length ? await call("stock.lot", "read", [lotIds], { fields: ["id", "name", "expiration_date"] }) as Row[] : [];
        const vto = new Map(lots.map((l) => [l.id, l.expiration_date]));
        const lotes = ml.map((l) => ({ componente: m2oName(l.product_id), lote: m2oName(l.lot_id) || null, cantidad: l.quantity, vence: Array.isArray(l.lot_id) ? vto.get((l.lot_id as unknown[])[0]) || null : null }));
        return new Response(JSON.stringify({ ok: true, accion, mo: { id: mo.id, estado: mo.state, producto: m2oName(mo.product_id), qty: mo.product_qty, producing: mo.qty_producing, lote: await serieOdoo() < 19 ? m2oName(mo.lot_producing_id)
          : (((mo.lot_producing_ids as number[]) || []).length
              ? ((await call("stock.lot", "read", [mo.lot_producing_ids as number[], ["name"]]) as Row[]).map((l) => String(l.name)).join(", "))
              : "") }, componentes: verRaw(raw), lotes }), { headers: cors });
      }
      if (accion === "mo_confirmar" && body.aceptar_vencidos === true && String(mo.state) === "to_close") {
        const res2 = await call("mrp.production", "button_mark_done", [[mo.id]], { context: { skip_expired: true, skip_consumption: true } });
        const fin = await call("mrp.production", "read", [[mo.id]], { fields: ["state"] }) as Row[];
        return new Response(JSON.stringify({ ok: fin[0].state === "done", accion, mo: nombre, estado: fin[0].state, por: quien, vencidos_aceptados: true, wizard: (res2 && typeof res2 === "object") ? (res2 as Row).res_model || res2 : null, componentes: verRaw(await leerRaw()) }), { headers: cors });
      }
      if (["done", "cancel"].includes(String(mo.state))) throw new Error(`La orden ya está ${mo.state}`);
      const consumos = (body.consumos || {}) as Record<string, number>;
      const loteYa = await serieOdoo() < 19 ? mo.lot_producing_id : ((mo.lot_producing_ids as unknown[]) || []).length;
      if (!loteYa && body.lote) {
        const pp = (mo.product_id as unknown[])[0] as number; const ln = String(body.lote);
        const ex = await call("stock.lot", "search", [[["name", "=", ln], ["product_id", "=", pp], ["company_id", "=", COMPANY_ID]]]) as number[];
        const lid = ex.length ? ex[0] : await call("stock.lot", "create", [{ name: ln, product_id: pp, company_id: COMPANY_ID }]) as number;
        await call("mrp.production", "write", [[mo.id], await serieOdoo() < 19
          ? { lot_producing_id: lid } : { lot_producing_ids: [[6, 0, [lid]]] }]);
      }
      if (!Number(mo.qty_producing)) await call("mrp.production", "write", [[mo.id], { qty_producing: mo.product_qty }]);
      await call("mrp.production", "action_assign", [[mo.id]]);  // reserva de lotes antes de fijar cantidades
      for (const m of raw) {
        const comp = m2oName(m.product_id); const k = Object.keys(consumos).find((c) => comp.includes(`[${c}]`));
        const q = k ? Number(consumos[k]) : Number(m.product_uom_qty);
        await call("stock.move", "write", [[m.id], { product_uom_qty: q, quantity: q, picked: true }]);
      }
      const res = await call("mrp.production", "button_mark_done", [[mo.id]]);
      const fin = await call("mrp.production", "read", [[mo.id]], { fields: ["state"] }) as Row[];
      return new Response(JSON.stringify({ ok: fin[0].state === "done", accion, mo: nombre, estado: fin[0].state, por: quien, wizard: (res && typeof res === "object") ? (res as Row).res_model || res : null, componentes: verRaw(await leerRaw()) }), { headers: cors });
    }

    if (accion === "receta" || accion === "receta_set") {
      // receta {codigo} → listas de materiales del producto; receta_set {codigo, componente, cantidad, esperado}
      const boms = await call("mrp.bom", "search_read", [[["product_tmpl_id.product_variant_ids", "in", [pid]], ["company_id", "in", [COMPANY_ID, false]], ["active", "=", true]]],
        { fields: ["id", "code", "product_qty", "product_uom_id", "bom_line_ids", "type"] }) as Row[];
      const lineas: Row[] = [];
      for (const b of boms) {
        const ls = await call("mrp.bom.line", "read", [b.bom_line_ids as number[]], { fields: ["id", "product_id", "product_qty", "product_uom_id"] }) as Row[];
        for (const l of ls) lineas.push({ bom: b.id, bom_qty: b.product_qty, linea: l.id, componente: m2oName(l.product_id), cantidad: l.product_qty, uom: m2oName(l.product_uom_id) });
      }
      if (accion === "receta") return new Response(JSON.stringify({ ok: true, accion, producto: p, boms: boms.map((b) => ({ id: b.id, code: b.code, qty: b.product_qty, tipo: b.type })), lineas }), { headers: cors });
      const comp = String(body.componente || "").trim(); const cant = Number(body.cantidad), esp = Number(body.esperado);
      if (!comp || !Number.isFinite(cant) || cant <= 0 || !Number.isFinite(esp)) throw new Error("Faltan componente, cantidad o esperado");
      const hits = lineas.filter((l) => String(l.componente).includes(`[${comp}]`));
      if (hits.length !== 1) throw new Error(`Se esperaba 1 renglón con [${comp}] y hay ${hits.length}. No se cambió nada.`);
      const h = hits[0];
      if (Math.abs(Number(h.cantidad) - esp) > 0.0005) throw new Error(`La receta cambió: se esperaba ${esp} y tiene ${h.cantidad}. No se cambió nada.`);
      await call("mrp.bom.line", "write", [[h.linea], { product_qty: cant }]);
      const r = await call("mrp.bom.line", "read", [[h.linea]], { fields: ["product_qty"] }) as Row[];
      return new Response(JSON.stringify({ ok: true, accion, codigo: cod, por: quien, componente: h.componente, de: h.cantidad, a: r[0].product_qty, bom: h.bom }), { headers: cors });
    }
    throw new Error("accion desconocida: " + accion);
  } catch (e) { return new Response(JSON.stringify({ ok: false, error: String((e as Error).message ?? e) }), { headers: cors }); }
});
