import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// ====== odoo-packs-precioventa (v7, 06-10-2026) ======
// v7: modos de solo lectura { ventas_producto }, { bom }, { producciones } y { crear_granel } (granel nuevo + lista de materiales).
// Funcion unica de "precios a canales" (el proyecto llego al tope de funciones del plan).
// v6: modo { tienda_nube: "ensayo"|"aplicar" } que alinea los precios de Tienda Nube con el Core.
// v5: modos { lista5 } y { combos } para Odoo.  v4: contexto solo company 2 y packs en Lista 2.
// Modos (todos en ensayo salvo dry_run:false / "aplicar"):
// 1) default { dry_run }: Odoo packs x4 -> list_price y regla Lista 2 (32) = v_lista_publica.prof_base.
// 2) { inspeccionar: [codigos] }: Odoo, solo lectura, variantes/templates/reglas por codigo.
// 3) { lista5: true, dry_run }: Odoo Lista 5 Tienda Online (56) = CEIL(L1*factor TN, redondeo) * (1 - promo TN del SKU).
// 4) { combos: {codigo: precio}, dry_run }: Odoo, list_price + recargo por variante de los combos.
// 5) { tienda_nube: "ensayo"|"aplicar" }: Tienda Nube. Suelto: price = CEIL(L1*factor, redondeo),
//    promotional_price = price*(1-promo). Combo (combos_canal): price = suma de sueltos TN,
//    promotional_price = price*(1-descuento_pct). "aplicar" no pide clave: solo puede dejar TN igual
//    a lo que calcula el Core (idempotente). Cada escritura queda en precios_canal_bitacora.
// 6) { prolijar: true, dry_run }: fix puntual ago-2026 (13312/10304 y duplicados -VIEJO).

const ODOO_URL = Deno.env.get("ODOO_URL")!;
const ODOO_DB = Deno.env.get("ODOO_DB")!;
const ODOO_LOGIN = Deno.env.get("ODOO_LOGIN")!;
const ODOO_KEY = Deno.env.get("ODOO_KEY")!;
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CTX = { allowed_company_ids: [2] };
const LISTA_PUBLICO = 53, LISTA_PROF = 32, LISTA_ONLINE = 56;
type Rec = Record<string, any>;

async function jsonrpc(service: string, method: string, args: unknown[]): Promise<any> {
  const res = await fetch(`${ODOO_URL}/jsonrpc`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: { service, method, args }, id: 1 }) });
  const j = await res.json();
  if (j.error) throw new Error("Odoo: " + JSON.stringify(j.error?.data?.message || j.error?.message || j.error));
  return j.result;
}
let _uid: number | null = null;
async function auth(): Promise<number> { if (_uid) return _uid; _uid = await jsonrpc("common", "authenticate", [ODOO_DB, ODOO_LOGIN, ODOO_KEY, {}]); return _uid!; }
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

async function callRaw(model: string, method: string, args: unknown[], kwargs: Record<string, unknown> = {}): Promise<any> {
  const uid = await auth(); kwargs.context = { ...CTX, ...((kwargs.context as any) || {}) };
  return await jsonrpc("object", "execute_kw", [ODOO_DB, uid, ODOO_KEY, model, method, args, kwargs]);
}
// Todo pasa por el puente de nombres de Odoo 19 (en la 18 no hace nada)
const call: ExecOdoo = (model, method, args, kw = {}) => exec19(callRaw, model, method, args, kw);
// Alinea Precio de Venta (= L1) y las reglas fijas de Lista 1 Público y Lista 2 Profesionales de Odoo con Core,
// para los códigos pedidos. Usado por { prolijar } y por { alinear_precios: [códigos] } (ensayo por defecto).
async function alinearPrecios(codes: string[], dry: boolean, acciones: any[]) {
  const precios = await corePrecios(codes);
  const activos = await call("product.product", "search_read",
    [[["default_code", "in", codes], ["active", "=", true]], ["id", "default_code", "product_tmpl_id"]]);
  for (const v of activos) {
    const code = v.default_code, tmplId = v.product_tmpl_id[0];
    const { l1, l2 } = precios[code] || {};
    if (l1 == null || l2 == null) { acciones.push({ code, error: "sin precio en Core", l1, l2 }); continue; }
    const [t] = await call("product.template", "read", [[tmplId], ["list_price"]]);
    if (Math.abs(t.list_price - l1) > 0.005) {
      if (!dry) await call("product.template", "write", [[tmplId], { list_price: l1 }]);
      acciones.push({ code, que: "list_price", antes: t.list_price, ahora: l1 });
    } else acciones.push({ code, que: "list_price", estado: "ya OK", valor: t.list_price });
    for (const [listaId, precio] of [[LISTA_PUBLICO, l1], [LISTA_PROF, l2]] as [number, number][]) {
      const reglas = await call("product.pricelist.item", "search_read",
        [[["pricelist_id", "=", listaId], ["product_tmpl_id", "=", tmplId], ["applied_on", "=", "1_product"]],
         ["id", "fixed_price"]]);
      if (!reglas.length) {
        let nuevoId = null;
        if (!dry) nuevoId = await call("product.pricelist.item", "create",
          [{ pricelist_id: listaId, applied_on: "1_product", product_tmpl_id: tmplId, compute_price: "fixed", fixed_price: precio, min_quantity: 0 }]);
        acciones.push({ code, que: `regla lista ${listaId}`, accion: "crear", fixed_price: precio, id: nuevoId });
      } else if (Math.abs(reglas[0].fixed_price - precio) > 0.005) {
        if (!dry) await call("product.pricelist.item", "write", [[reglas[0].id], { fixed_price: precio }]);
        acciones.push({ code, que: `regla lista ${listaId}`, accion: "actualizar", antes: reglas[0].fixed_price, ahora: precio });
      } else acciones.push({ code, que: `regla lista ${listaId}`, estado: "ya OK", valor: reglas[0].fixed_price });
    }
  }
}

async function corePrecios(codes: string[]): Promise<Record<string, { l1: number | null; l2: number | null }>> {
  const out: Record<string, { l1: number | null; l2: number | null }> = {};
  for (const c of codes) out[c] = { l1: null, l2: null };
  const lista = codes.map((c) => `"${c}"`).join(",");
  const h = { apikey: SRK, Authorization: `Bearer ${SRK}` };
  const r1 = await fetch(`${SB_URL}/rest/v1/items_lista_precio?select=codigo_vendible,precio_publicado,precio_iva_incl,listas_precios!inner(tipo_lista,estado)&listas_precios.tipo_lista=eq.publico&listas_precios.estado=eq.vigente&codigo_vendible=in.(${lista})`, { headers: h });
  for (const row of await r1.json()) out[row.codigo_vendible].l1 = Number(row.precio_publicado ?? row.precio_iva_incl);
  const r2 = await fetch(`${SB_URL}/rest/v1/items_lista_precio?select=codigo_vendible,precio_publicado,precio_iva_incl,listas_precios!inner(es_base_descuentos,estado)&listas_precios.es_base_descuentos=is.true&listas_precios.estado=eq.vigente&codigo_vendible=in.(${lista})`, { headers: h });
  for (const row of await r2.json()) out[row.codigo_vendible].l2 = Number(row.precio_publicado ?? row.precio_iva_incl);
  return out;
}

// ---------- Tienda Nube ----------
const STORE = 385079;
const UA = "Rosaint Core (rosaint.ar@gmail.com)";
const sbH = { apikey: SRK, Authorization: `Bearer ${SRK}`, "Content-Type": "application/json" };
async function tnSbGet(path: string): Promise<Rec[]> {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { headers: sbH });
  if (!r.ok) throw new Error(`Core ${r.status}: ${await r.text()}`);
  return await r.json();
}
async function sbRpc(fn: string, args: Rec): Promise<any> {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, { method: "POST", headers: sbH, body: JSON.stringify(args) });
  if (!r.ok) throw new Error(`Core rpc ${r.status}: ${await r.text()}`);
  return await r.json();
}
async function sbInsert(table: string, rows: Rec[]) {
  if (!rows.length) return;
  await fetch(`${SB_URL}/rest/v1/${table}`, { method: "POST", headers: { ...sbH, Prefer: "return=minimal" }, body: JSON.stringify(rows) });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const num = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number(v));
const igual = (a: number | null, b: number | null) => (a === null && b === null) || (a !== null && b !== null && Math.abs(a - b) < 0.005);

async function tn(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  for (let intento = 0; intento < 5; intento++) {
    const r = await fetch(`https://api.tiendanube.com/v1/${STORE}${path}`, {
      method,
      headers: { Authentication: `bearer ${token}`, "User-Agent": UA, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429) { await sleep(1500 * (intento + 1)); continue; }
    const txt = await r.text();
    let data: any = txt; try { data = JSON.parse(txt); } catch { /* texto */ }
    return { status: r.status, data };
  }
  return { status: 429, data: "Tienda Nube limito los pedidos (429) despues de 5 intentos" };
}

async function leerTienda(token: string): Promise<Rec[]> {
  const out: Rec[] = [];
  for (let page = 1; page <= 10; page++) {
    const r = await tn(token, "GET", `/products?per_page=200&page=${page}&fields=id,name,published,variants`);
    if (r.status === 404) break; // TN devuelve 404 cuando la pagina no existe
    if (r.status !== 200) throw new Error(`Tienda Nube ${r.status}: ${JSON.stringify(r.data).slice(0, 300)}`);
    for (const p of r.data) for (const v of p.variants || []) {
      out.push({ product_id: p.id, variant_id: v.id, nombre: p.name?.es || "", publicado: p.published, sku: String(v.sku || ""),
        price: num(v.price), promo: num(v.promotional_price) });
    }
    if (r.data.length < 200) break;
  }
  return out;
}

async function calcular(token: string) {
  const canal = (await tnSbGet("canales_venta?select=id,factor_lista,redondeo&nombre=eq.Tienda%20Nube"))[0];
  if (!canal) throw new Error("No encontre el canal Tienda Nube en el Core");
  const factor = Number(canal.factor_lista), red = Number(canal.redondeo) || 100;
  const l1 = await tnSbGet("items_lista_precio?select=codigo_vendible,precio_iva_incl,listas_precios!inner(tipo_lista,estado)&listas_precios.tipo_lista=eq.publico&listas_precios.estado=eq.vigente");
  const promos = await tnSbGet(`canal_descuento_sku?select=codigo_sku,descuento_promoc_pct&canal_id=eq.${canal.id}`);
  const combos = await tnSbGet("combos_canal?select=codigo,componentes,descuento_pct&activo=eq.true");
  const pct: Record<string, number> = {}; for (const p of promos) pct[p.codigo_sku] = Number(p.descuento_promoc_pct) || 0;
  const lista: Record<string, number> = {};
  for (const r of l1) if (r.precio_iva_incl != null) lista[r.codigo_vendible] = Math.ceil(Number(r.precio_iva_incl) * factor / red) * red;
  const objetivo: Record<string, { price: number; promo: number | null; tipo: string }> = {};
  for (const [cod, price] of Object.entries(lista)) {
    const d = pct[cod] || 0;
    objetivo[cod] = { price, promo: d > 0 ? Math.round(price * (1 - d / 100) * 100) / 100 : null, tipo: "producto" };
  }
  const combosSinPrecio: string[] = [];
  for (const c of combos) {
    const partes = (c.componentes as string[]).map((s) => lista[s]);
    if (partes.some((x) => x == null)) { combosSinPrecio.push(c.codigo); continue; }
    const price = partes.reduce((a, b) => a + b, 0);
    objetivo[c.codigo] = { price, promo: Math.round(price * (1 - Number(c.descuento_pct) / 100) * 100) / 100, tipo: "combo" };
  }
  const tienda = await leerTienda(token);
  // Productos con un evento activo (Core → Tienda Nube → Eventos): su precio promocional lo maneja tn-eventos hasta que termine.
  const enEvento = new Set((await tnSbGet("tn_evento_items?select=sku,tn_eventos!inner(estado)&estado=eq.aplicado&tn_eventos.estado=eq.activo")).map((r) => r.sku));
  const filas: Rec[] = []; const sinCore: Rec[] = [];
  for (const v of tienda) {
    if (enEvento.has(v.sku)) continue;
    const o = objetivo[v.sku];
    if (!o) { sinCore.push({ sku: v.sku, nombre: v.nombre }); continue; }
    const cambia = !igual(v.price, o.price) || !igual(v.promo, o.promo);
    filas.push({ ...v, tipo: o.tipo, price_nuevo: o.price, promo_nuevo: o.promo, cambia });
  }
  filas.sort((a, b) => a.sku.localeCompare(b.sku));
  return { factor, redondeo: red, filas, sinCore, combosSinPrecio };
}


// ===== Control de acceso (auditoría 6-oct-2026) =====
// Entra solo: un usuario con sesión de Core, un proceso automático con la clave interna (header
// x-cron-key = secreto CONTROL_CRON_KEY) o el propio servidor (service role). La clave pública que
// está en las páginas NO alcanza: antes dejaba entrar a cualquiera.
async function _accesoPermitido(req: Request): Promise<boolean> {
  const interna = Deno.env.get("CONTROL_CRON_KEY") || "";
  if (interna && req.headers.get("x-cron-key") === interna) return true;
  const a = req.headers.get("Authorization") || "";
  if (!a.startsWith("Bearer ")) return false;
  const srk = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (srk && a.slice(7) === srk) return true;
  const apikey = req.headers.get("apikey") || "sb_publishable_I2b_s6jYVI1Cas3vGHLvbQ_OWXkU0vB";
  try {
    const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/user`, { headers: { apikey, Authorization: a } });
    if (!r.ok) return false;
    const u = await r.json();
    return !!(u && u.id);
  } catch { return false; }
}
function _servirConGuardia(...args: any[]) {
  const h = args[args.length - 1];
  args[args.length - 1] = async (req: Request, info: any) => {
    if (req.method === "OPTIONS" || await _accesoPermitido(req)) return h(req, info);
    return new Response(JSON.stringify({ ok: false, error: "No autorizado: iniciá sesión en Core" }), {
      status: 401, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
  };
  return (Deno.serve as any)(...args);
}

_servirConGuardia(async (req: Request) => {
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Content-Type": "application/json" };
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const body = await req.json().catch(() => ({}));

    // ---- Modo tienda_nube: { tienda_nube: "ensayo" | "aplicar" } ----
    if (body.tienda_nube) {
      const modo = body.tienda_nube === "aplicar" ? "aplicar" : "ensayo";
      const token = await sbRpc("tn_token_interno", { p_store: STORE });
      if (!token) throw new Error("No hay acceso guardado para la tienda");
      const plan = await calcular(token);
      const aCambiar = plan.filas.filter((f) => f.cambia);
      const resumen = { variantes: plan.filas.length, a_cambiar: aCambiar.length, sin_precio_en_core: plan.sinCore.length };
      if (modo === "ensayo") {
        return new Response(JSON.stringify({ ok: true, modo, ...plan, resumen }), { headers: cors });
      }
      const resultados: Rec[] = []; const bit: Rec[] = [];
      for (const f of aCambiar) {
        const cuerpo: Rec = { price: String(f.price_nuevo) };
        if (f.promo_nuevo !== null) cuerpo.promotional_price = String(f.promo_nuevo);
        else if (f.promo !== null) cuerpo.promotional_price = ""; // sacar una promo que el Core ya no tiene (con null TN la deja puesta)
        const r = await tn(token, "PUT", `/products/${f.product_id}/variants/${f.variant_id}`, cuerpo);
        const ok = r.status >= 200 && r.status < 300;
        resultados.push({ sku: f.sku, ok, status: r.status });
        bit.push({ canal: "tienda_nube", codigo: f.sku, precio_antes: f.price, promo_antes: f.promo, precio_nuevo: f.price_nuevo, promo_nuevo: f.promo_nuevo, ok,
          detalle: ok ? null : `${r.status} ${JSON.stringify(r.data).slice(0, 300)}` });
        await sleep(350); // TN admite ~2 pedidos por segundo sostenidos
      }
      await sbInsert("precios_canal_bitacora", bit);
      const verif = await calcular(token); // releer la tienda y comparar de nuevo
      const pendientes = verif.filas.filter((f) => f.cambia).map((f) => ({ sku: f.sku, price: f.price, promo: f.promo, price_nuevo: f.price_nuevo, promo_nuevo: f.promo_nuevo }));
      return new Response(JSON.stringify({ ok: pendientes.length === 0, modo, resumen, escritos: resultados.filter((r) => r.ok).length,
        errores: resultados.filter((r) => !r.ok), verificacion: { variantes: verif.filas.length, distintas: pendientes.length, pendientes } }), { headers: cors });
    }

    // ---- Modo pedido (solo lectura): { pedido: id } → pedido de venta con todos sus renglones ----
    if (body.pedido) {
      const [o] = await call("sale.order", "read", [[Number(body.pedido)], ["name", "partner_id", "date_order", "state", "pricelist_id", "amount_untaxed", "amount_total", "note"]]);
      const ls = await call("sale.order.line", "search_read", [[["order_id", "=", Number(body.pedido)]],
        ["product_id", "name", "product_uom_qty", "price_unit", "discount", "price_subtotal", "price_total", "display_type"]], { order: "sequence, id" });
      return new Response(JSON.stringify({ ok: true, pedido: o, lineas: ls }), { headers: cors });
    }

    // ---- Modo mo_detalle (solo lectura): { mo_detalle: ["WH/MO/02428", ...] } → órdenes de fabricación con quién/cuándo y sus renglones ----
    if (Array.isArray(body.mo_detalle)) {
      const mos = await call("mrp.production", "search_read", [[["name", "in", body.mo_detalle.map(String)]],
        ["name", "state", "product_id", "product_qty", "qty_produced", "bom_id", "origin", "date_start", "date_finished", "create_date", "create_uid", "write_date", "write_uid", "user_id", ...(await serieOdoo() < 19 ? ["lot_producing_id"] : ["lot_producing_ids"]), "move_raw_ids", "move_finished_ids"]]);
      for (const m of mos) {
        m.raw = await call("stock.move", "read", [m.move_raw_ids, ["product_id", "product_uom_qty", "quantity", "state", "date"]]);
        m.fin = await call("stock.move", "read", [m.move_finished_ids, ["product_id", "product_uom_qty", "quantity", "state", "date"]]);
        delete m.move_raw_ids; delete m.move_finished_ids;
      }
      return new Response(JSON.stringify({ ok: true, mos }), { headers: cors });
    }

    // ---- Modo terminar_mo: { terminar_mo: "WH/MO/02549", dry_run } ----
    // Termina una orden de fabricación ya elaborada: reserva, completa cada componente a lo previsto por la LdM y la marca hecha.
    // No toca órdenes hechas/canceladas. Si un componente no alcanza en stock, no hace nada (primero hay que ajustar el inventario).
    if (body.terminar_mo) {
      const dry = body.dry_run !== false;
      const [mo] = await call("mrp.production", "search_read", [[["name", "=", String(body.terminar_mo)]], ["id", "state", "product_id", "product_qty", "move_raw_ids"]]);
      if (!mo) throw new Error("No existe la orden " + body.terminar_mo);
      if (["done", "cancel"].includes(mo.state)) throw new Error(`La orden está ${mo.state}`);
      const leer = async () => await call("stock.move", "read", [mo.move_raw_ids, ["product_id", "product_uom_qty", "quantity", "state"]]);
      const comps = await call("product.product", "read", [(await leer()).map((m: Rec) => m.product_id[0]), ["default_code", "qty_available", "type", "is_storable"]]);
      const stock: Record<number, number> = {}; for (const c of comps) stock[c.id] = (c.is_storable || c.type === "product") ? c.qty_available : Infinity; // consumibles (agua) no llevan stock
      const antes = await leer();
      const faltan = antes.filter((m: Rec) => m.quantity + 1e-9 < m.product_uom_qty && stock[m.product_id[0]] + 1e-9 < m.product_uom_qty)
        .map((m: Rec) => ({ producto: m.product_id[1], necesita: m.product_uom_qty, hay: stock[m.product_id[0]] }));
      if (dry || faltan.length) return new Response(JSON.stringify({ ok: !faltan.length, dry_run: dry, orden: mo, faltan, componentes: antes }), { headers: cors });
      if (mo.state === "draft") await call("mrp.production", "action_confirm", [[mo.id]]);
      await call("mrp.production", "action_assign", [[mo.id]]);
      // todos los renglones van "picked": si uno solo lo está, Odoo cancela al cerrar los que no (así se perdió el agua de MO/02549)
      for (const m of await leer()) await call("stock.move", "write", [[m.id], { quantity: m.product_uom_qty, picked: true }]);
      // lotes: { "20014": "20014MP261030" } → ese componente se consume de ese lote (no del que eligió Odoo)
      for (const [cod, lote] of Object.entries((body.lotes || {}) as Record<string, string>)) {
        const [l] = await call("stock.lot", "search_read", [[["name", "=", lote], ["product_id.default_code", "=", cod]], ["id"]]);
        if (!l) throw new Error(`No existe el lote ${lote} de ${cod}`);
        const mls = await call("stock.move.line", "search_read", [[["move_id", "in", mo.move_raw_ids], ["product_id.default_code", "=", cod]], ["id"]]);
        for (const ml of mls) await call("stock.move.line", "write", [[ml.id], { lot_id: l.id }]);
      }
      await call("mrp.production", "write", [[mo.id], { qty_producing: mo.product_qty }]);
      let r = await call("mrp.production", "button_mark_done", [[mo.id]]);
      for (let i = 0; i < 3 && r && typeof r === "object" && r.res_model; i++) {
        const w = await call(r.res_model, "create", [{}], { context: r.context || {} });
        const metodo = r.res_model === "mrp.production.backorder" ? "action_close_mo" : r.res_model === "expiry.picking.confirmation" ? "confirm_produce" : "action_confirm";
        r = await call(r.res_model, metodo, [[w]], { context: r.context || {} });
      }
      const [fin] = await call("mrp.production", "read", [[mo.id], ["state", "qty_produced"]]);
      return new Response(JSON.stringify({ ok: fin.state === "done", orden: mo.name, estado: fin.state, producido: fin.qty_produced, componentes: await leer() }), { headers: cors });
    }

    // ---- Modo sumar_componente_mo: { sumar_componente_mo: { mo, codigo, cantidad }, dry_run } ----
    // Agrega a una orden YA HECHA un componente que quedó sin consumir (p. ej. renglón cancelado en 0). Solo si no hay ya un renglón hecho de ese producto.
    if (body.sumar_componente_mo) {
      const dry = body.dry_run !== false; const q = body.sumar_componente_mo;
      const [mo] = await call("mrp.production", "search_read", [[["name", "=", String(q.mo)]], ["id", "state", "is_locked", "move_raw_ids", "location_src_id", "production_location_id"]]);
      if (!mo || mo.state !== "done") throw new Error("La orden no existe o no está hecha");
      const [p] = await call("product.product", "search_read", [[["default_code", "=", String(q.codigo)]], ["id", "uom_id"]]);
      if (!p) throw new Error("No existe el producto " + q.codigo);
      const movs = await call("stock.move", "read", [mo.move_raw_ids, ["product_id", "quantity", "state"]]);
      const yaHecho = movs.some((m: Rec) => m.product_id[0] === p.id && m.state === "done" && m.quantity > 0);
      if (yaHecho && dry) throw new Error("Ese componente ya está consumido en la orden");
      if (dry) return new Response(JSON.stringify({ ok: true, dry_run: true, orden: q.mo, renglones: movs }), { headers: cors });
      if (mo.is_locked) await call("mrp.production", "action_toggle_is_locked", [[mo.id]]);
      // si ya hay un renglón agregado sin procesar (intento anterior) se reusa en vez de duplicarlo
      if (!yaHecho && !movs.some((m: Rec) => m.product_id[0] === p.id && !["done", "cancel"].includes(m.state)))
        await call("mrp.production", "write", [[mo.id], { move_raw_ids: [[0, 0, { product_id: p.id, product_uom: p.uom_id[0], product_uom_qty: Number(q.cantidad),
          quantity: Number(q.cantidad), picked: true, location_id: mo.location_src_id[0], location_dest_id: mo.production_location_id[0] }]] }]);
      // el renglón nuevo queda en borrador: se confirma y se procesa con el mismo cierre de Odoo (solo toma los renglones no hechos)
      const nuevos = (await call("stock.move", "search_read", [[["raw_material_production_id", "=", mo.id], ["product_id", "=", p.id], ["state", "not in", ["done", "cancel"]]], ["id"]])).map((m: Rec) => m.id);
      if (nuevos.length) {
        await call("stock.move", "write", [nuevos, { quantity: Number(q.cantidad), picked: true }]);
        // Odoo no expone _action_done por RPC y button_mark_done no hace nada en una orden hecha:
        // se usa una acción de servidor temporal que corre el cierre estándar de Odoo sobre esos renglones y después se borra.
        const [mod] = await call("ir.model", "search_read", [[["model", "=", "stock.move"]], ["id"]]);
        const acc = await call("ir.actions.server", "create", [{ name: "Core: procesar renglón agregado a orden hecha", model_id: mod.id, state: "code",
          code: "records._action_confirm(merge=False)._action_done()" }]);
        try { await call("ir.actions.server", "run", [[acc]], { context: { active_model: "stock.move", active_ids: nuevos, active_id: nuevos[0] } }); }
        catch (e) { await call("ir.actions.server", "unlink", [[acc]]); return new Response(JSON.stringify({ ok: false, error: "No se pudo procesar el renglón: " + String((e as Error).message || e) }), { headers: cors }); }
        await call("ir.actions.server", "unlink", [[acc]]);
      }
      // el renglón viejo cancelado en 0 ya no sirve: se borra para que la orden no muestre el componente dos veces
      const hecho = await call("stock.move", "search_count", [[["raw_material_production_id", "=", mo.id], ["product_id", "=", p.id], ["state", "=", "done"]]]);
      if (hecho) { const viejos = (await call("stock.move", "search_read", [[["raw_material_production_id", "=", mo.id], ["product_id", "=", p.id], ["state", "=", "cancel"], ["quantity", "=", 0]], ["id"]])).map((m: Rec) => m.id);
        if (viejos.length) await call("stock.move", "unlink", [viejos]); }
      const [mo2] = await call("mrp.production", "read", [[mo.id], ["move_raw_ids", "is_locked", "state"]]);
      if (!mo2.is_locked) await call("mrp.production", "action_toggle_is_locked", [[mo.id]]);
      const despues = await call("stock.move", "read", [mo2.move_raw_ids, ["product_id", "product_uom_qty", "quantity", "state"]]);
      return new Response(JSON.stringify({ ok: despues.some((m: Rec) => m.product_id[0] === p.id && m.state === "done"), orden: q.mo, estado: mo2.state, renglones: despues }), { headers: cors });
    }

    // ---- Modo salidas_pendientes (solo lectura): { salidas_pendientes: ["10102", ...] } → movimientos de salida abiertos de esos productos ----
    if (Array.isArray(body.salidas_pendientes)) {
      const ms = await call("stock.move", "search_read", [[["product_id.default_code", "in", body.salidas_pendientes.map(String)],
        ...(body.desde ? [["date", ">=", String(body.desde)], ["state", "!=", "cancel"]] : [["state", "not in", ["done", "cancel", "draft"]]]),
        ["location_dest_id.usage", "in", ["customer", "production"]]],
        ["product_id", "product_uom_qty", "quantity", "state", "date", "date_deadline", "origin", "reference", "picking_id", "partner_id", "raw_material_production_id", "location_dest_id"]], { order: "date" });
      const pids = [...new Set(ms.filter((m: Rec) => m.picking_id).map((m: Rec) => (m.picking_id as [number, string])[0]))];
      const pk = pids.length ? await call("stock.picking", "read", [pids, ["name", "partner_id", "origin", "state", "scheduled_date", "create_date", "sale_id"]]) : [];
      return new Response(JSON.stringify({ ok: true, movimientos: ms, entregas: pk }), { headers: cors });
    }

    // ---- Modo pedido_descuento: { pedido_descuento: { id, lineas: [ids], descuento }, dry_run } ----
    // Pone el % de descuento en renglones de un presupuesto. Solo presupuestos en borrador (nunca pedidos confirmados).
    if (body.pedido_descuento) {
      const dry = body.dry_run !== false; const q = body.pedido_descuento;
      const [o] = await call("sale.order", "read", [[Number(q.id)], ["name", "state", "amount_total"]]);
      if (o.state !== "draft" && o.state !== "sent") throw new Error(`${o.name} no es un presupuesto (estado ${o.state})`);
      const ids = (q.lineas || []).map(Number);
      const ls = await call("sale.order.line", "search_read", [[["id", "in", ids], ["order_id", "=", Number(q.id)]], ["id"]]);
      if (ls.length !== ids.length) throw new Error("algún renglón no es de ese presupuesto");
      if (!dry) await call("sale.order.line", "write", [ids, { discount: Number(q.descuento) }]);
      const [o2] = await call("sale.order", "read", [[Number(q.id)], ["name", "amount_untaxed", "amount_total"]]);
      return new Response(JSON.stringify({ ok: true, dry_run: dry, antes: o.amount_total, despues: o2 }), { headers: cors });
    }

    // ---- Modo pedido_recompensa: { pedido_recompensa: { id, reward_id? } } ----
    // El descuento por volumen va SIEMPRE como recompensa de Odoo (programas por compra mínima), no a mano en el renglón.
    // Sin reward_id: lista las recompensas que el presupuesto puede reclamar. Con reward_id: la aplica (botón «Recompensas»).
    if (body.pedido_recompensa) {
      const q = body.pedido_recompensa; const id = Number(q.id);
      const [o] = await call("sale.order", "read", [[id], ["name", "state"]]);
      if (o.state !== "draft" && o.state !== "sent") throw new Error(`${o.name} no es un presupuesto (estado ${o.state})`);
      const ctx = { active_id: id, active_ids: [id], active_model: "sale.order" };
      const r = await call("sale.order", "action_open_reward_wizard", [[id]]);
      let opciones: any[] = [], aplicada = r === true;
      if (r && typeof r === "object") {
        const wid = await call("sale.loyalty.reward.wizard", "create", [{ order_id: id }], { context: { ...ctx, ...(r.context || {}) } });
        const [w] = await call("sale.loyalty.reward.wizard", "read", [[wid], ["reward_ids"]]);
        opciones = w.reward_ids?.length ? await call("loyalty.reward", "read", [w.reward_ids, ["description", "program_id", "discount"]]) : [];
        if (q.reward_id) {
          if (!w.reward_ids.includes(Number(q.reward_id))) throw new Error("esa recompensa no está disponible para este presupuesto");
          await call("sale.loyalty.reward.wizard", "write", [[wid], { selected_reward_id: Number(q.reward_id) }]);
          await call("sale.loyalty.reward.wizard", "action_apply", [[wid]], { context: ctx });
          aplicada = true;
        }
      }
      const [o2] = await call("sale.order", "read", [[id], ["name", "amount_total"]]);
      const ls = await call("sale.order.line", "search_read", [[["order_id", "=", id]], ["product_id", "name", "product_uom_qty", "price_unit", "discount", "price_total", "is_reward_line"]], { order: "sequence, id" });
      return new Response(JSON.stringify({ ok: true, aplicada, opciones, pedido: o2, lineas: ls }), { headers: cors });
    }

    // ---- Modo ventas_producto (solo lectura): renglones de pedidos de venta de un código ----
    if (body.ventas_producto) {
      const cod = String(body.ventas_producto);
      const vars = await call("product.product", "search_read", [[["default_code", "=", cod]], ["id"]], { context: { active_test: false } });
      const ids = vars.map((v: any) => v.id);
      const lineas = ids.length ? await call("sale.order.line", "search_read",
        [[["product_id", "in", ids], ["company_id", "=", 2]], ["order_id", "order_partner_id", "state", "product_uom_qty", "qty_delivered", "qty_invoiced", "price_unit", "discount", "price_subtotal", "price_total", "create_date"]],
        { order: "create_date desc", limit: 50 }) : [];
      const ordIds = [...new Set(lineas.map((l: any) => l.order_id[0]))];
      const ords = ordIds.length ? await call("sale.order", "read", [ordIds, ["name", "date_order", "pricelist_id", "amount_untaxed", "amount_total", "state"]]) : [];
      const facturas = ids.length ? await call("account.move.line", "search_read",
        [[["product_id", "in", ids], ["company_id", "=", 2], ["move_id.move_type", "in", ["out_invoice", "out_refund"]], ["display_type", "=", "product"]],
         ["move_id", "partner_id", "date", "parent_state", "quantity", "price_unit", "discount", "price_subtotal", "price_total", "sale_line_ids"]],
        { order: "date desc", limit: 50 }) : [];
      // Todos los renglones de esas facturas (descuentos cargados aparte, envíos, otros productos)
      const movIds = [...new Set(facturas.map((f: any) => f.move_id[0]))];
      const renglones_factura = movIds.length ? await call("account.move.line", "search_read",
        [[["move_id", "in", movIds], ["display_type", "in", ["product", "line_note"]]], ["move_id", "product_id", "name", "quantity", "price_unit", "discount", "price_subtotal", "price_total"]]) : [];
      return new Response(JSON.stringify({ ok: true, codigo: cod, lineas, pedidos: ords, facturas, renglones_factura }, null, 2), { headers: cors });
    }

    // ---- Modo bom (solo lectura): listas de materiales de Odoo, abiertas hasta 3 niveles ----
    // { bom: [codigos] } o { bom_buscar: "texto" } (busca listas por nombre de producto o referencia)
    if (Array.isArray(body.bom) || body.bom_buscar) {
      const campos = ["id", "code", "product_tmpl_id", "product_id", "product_qty", "product_uom_id", "type", "active", "bom_line_ids"];
      let boms: any[] = [];
      if (body.bom_buscar) {
        const t = String(body.bom_buscar);
        boms = await call("mrp.bom", "search_read", [["|", "|", ["product_tmpl_id.name", "ilike", t], ["code", "ilike", t], ["product_tmpl_id.default_code", "ilike", t]], campos], { context: { active_test: false } });
      } else {
        const tmpl = await call("product.product", "search_read", [[["default_code", "in", body.bom.map(String)]], ["product_tmpl_id"]], { context: { active_test: false } });
        const tids = [...new Set(tmpl.map((v: any) => v.product_tmpl_id[0]))];
        boms = tids.length ? await call("mrp.bom", "search_read", [[["product_tmpl_id", "in", tids]], campos], { context: { active_test: false } }) : [];
      }
      const abrir = async (bom: any, nivel: number): Promise<any> => {
        const ls = bom.bom_line_ids.length ? await call("mrp.bom.line", "read", [bom.bom_line_ids, ["product_id", "product_qty", "product_uom_id"]]) : [];
        const pids = ls.map((l: any) => l.product_id[0]);
        const prods = pids.length ? await call("product.product", "read", [pids, ["default_code", "name", "standard_price", "uom_id", "product_tmpl_id"]], { context: { active_test: false } }) : [];
        const lineas: any[] = [];
        for (const l of ls) {
          const p = prods.find((x: any) => x.id === l.product_id[0]) || {};
          const fila: any = { codigo: p.default_code, nombre: p.name, cantidad: l.product_qty, unidad: l.product_uom_id?.[1], costo_unit: p.standard_price, unidad_costo: p.uom_id?.[1] };
          if (nivel < 3 && p.product_tmpl_id) {
            const sub = await call("mrp.bom", "search_read", [[["product_tmpl_id", "=", p.product_tmpl_id[0]]], campos], { limit: 1 });
            if (sub.length) fila.sub = await abrir(sub[0], nivel + 1);
          }
          lineas.push(fila);
        }
        return { bom_id: bom.id, ref: bom.code, producto: bom.product_tmpl_id?.[1], rinde: bom.product_qty, unidad: bom.product_uom_id?.[1], tipo: bom.type, activa: bom.active, lineas };
      };
      const out = [];
      for (const b of boms.slice(0, 15)) out.push(await abrir(b, 1));
      return new Response(JSON.stringify({ ok: true, listas: out }, null, 2), { headers: cors });
    }

    // ---- Modo compras_borrador (15-oct-2026): facturas de compra EN BORRADOR en un diario sin comprobante fiscal ----
    // { compras_borrador: { diario: {code, name}, facturas: [{ partner_id? , partner_nombre?, fecha, ref, moneda?, renglones: [{cuenta, descripcion, monto}] }] }, dry_run }
    // No valida nada: quedan en borrador para revisar en Odoo. Si ya hay una factura con el mismo ref y proveedor, no la repite.
    if (body.compras_borrador) {
      const q = body.compras_borrador; const dry = body.dry_run !== false; const ctx = { lang: "es_ES" };
      const pasos: any[] = [];
      // diario
      let [dia] = await call("account.journal", "search_read", [[["company_id", "=", 2], ["code", "=", String(q.diario.code)]], ["id", "name", "type"]]);
      if (!dia) {
        pasos.push({ paso: "crear diario", code: q.diario.code, nombre: q.diario.name, tipo: "compras", documentos_afip: false });
        if (!dry) { const id = await call("account.journal", "create", [{ name: String(q.diario.name), code: String(q.diario.code), type: "purchase", company_id: 2, l10n_latam_use_documents: false }], { context: ctx }); dia = { id: Array.isArray(id) ? id[0] : id, name: q.diario.name, type: "purchase" }; }
      } else pasos.push({ paso: "diario existente", id: dia.id, nombre: dia.name });
      // cuentas por código
      const codigos = [...new Set(q.facturas.flatMap((f: any) => f.renglones.map((r: any) => String(r.cuenta))))];
      const cuentas = await call("account.account", "search_read", [[["code", "in", codigos], ["company_ids", "in", [2]]], ["id", "code", "name"]], { context: ctx });
      const cuentaId: Record<string, number> = {}; for (const c of cuentas) cuentaId[c.code] = c.id;
      const faltan = codigos.filter((c) => !cuentaId[c]); if (faltan.length) throw new Error(`No encontré las cuentas ${faltan.join(", ")}`);
      const partnerCache: Record<string, number> = {};
      const creadas: any[] = [];
      for (const f of q.facturas) {
        let pid = f.partner_id ? Number(f.partner_id) : null;
        if (!pid && f.partner_nombre) {
          const k = String(f.partner_nombre);
          if (partnerCache[k]) pid = partnerCache[k];
          else {
            const [p] = await call("res.partner", "search_read", [[["name", "=ilike", k]], ["id"]], { limit: 1 });
            if (p) pid = p.id;
            else { pasos.push({ paso: "crear contacto proveedor", nombre: k }); if (!dry) { const id = await call("res.partner", "create", [{ name: k, supplier_rank: 1, is_company: false }]); pid = Array.isArray(id) ? id[0] : id; } }
            if (pid) partnerCache[k] = pid;
          }
        }
        const total = f.renglones.reduce((a: number, r: any) => a + Number(r.monto), 0);
        const ya = (pid && dia?.id) ? await call("account.move", "search_read", [[["partner_id", "=", pid], ["ref", "=", String(f.ref)], ["move_type", "=", "in_invoice"], ["company_id", "=", 2], ["state", "!=", "cancel"]], ["id", "name", "state"]], {}) : [];
        if (ya.length) { pasos.push({ paso: "ya existe, no se repite", ref: f.ref, id: ya[0].id, estado: ya[0].state }); creadas.push({ ref: f.ref, id: ya[0].id, existente: true }); continue; }
        pasos.push({ paso: "factura de compra (borrador)", proveedor: pid ?? f.partner_nombre, fecha: f.fecha, ref: f.ref, total, renglones: f.renglones.map((r: any) => `${r.cuenta} ${r.descripcion}: ${r.monto}`) });
        if (!dry) {
          const id = await call("account.move", "create", [{
            move_type: "in_invoice", journal_id: dia.id, company_id: 2, partner_id: pid, invoice_date: f.fecha, date: f.fecha, ref: String(f.ref),
            ...(f.moneda ? { currency_id: (await call("res.currency", "search_read", [[["name", "=", String(f.moneda)]], ["id"]]))[0].id } : {}), // factura del exterior en otra moneda (ej. "USD")
            invoice_line_ids: f.renglones.map((r: any) => [0, 0, { name: String(r.descripcion), account_id: cuentaId[String(r.cuenta)], quantity: 1, price_unit: Number(r.monto), tax_ids: [[6, 0, []]] }]),
          }], { context: ctx });
          const mid = Array.isArray(id) ? id[0] : id;
          const [m] = await call("account.move", "read", [[mid], ["name", "state", "amount_total", "amount_tax"]]);
          creadas.push({ ref: f.ref, id: mid, ...m });
        }
      }
      return new Response(JSON.stringify({ ok: true, dry_run: dry, diario: dia?.id ?? null, pasos, creadas }, null, 2), { headers: cors });
    }

    // ---- Modo validar_y_pagar (15-oct-2026): valida facturas de compra y registra pagos parciales/totales con el asistente de Odoo ----
    // { validar_y_pagar: { diario_pago: 42, facturas: [{ id, pagos: [{ monto, fecha, memo }] }] }, dry_run }
    // Igual que "Registrar pago" desde la factura: crea el pago en el diario elegido y lo concilia con la factura.
    // No repite: si la factura ya tiene un pago conciliado con ese mismo memo, lo saltea.
    if (body.validar_y_pagar) {
      const q = body.validar_y_pagar; const dry = body.dry_run !== false; const diario = Number(q.diario_pago);
      const out: any[] = [];
      for (const f of q.facturas) {
        const [m] = await call("account.move", "read", [[Number(f.id)], ["name", "state", "partner_id", "amount_total", "amount_residual", "payment_state", "move_type", "company_id", "ref"]]);
        if (!m || m.move_type !== "in_invoice" || m.company_id[0] !== 2) throw new Error(`Factura ${f.id} inválida`);
        const fila: any = { id: f.id, ref: m.ref, estado_antes: m.state, total: m.amount_total, pagos: [] };
        if (m.state === "draft") { fila.validar = true; if (!dry) await call("account.move", "action_post", [[m.id]]); }
        // memos ya pagados en esta factura (pagos conciliados)
        let hechos: string[] = [];
        try {
          const info = await call("account.move", "read", [[m.id], ["invoice_payments_widget"]]);
          const w = info[0]?.invoice_payments_widget; const cont = w && (w.content || (typeof w === "string" ? JSON.parse(w).content : []));
          hechos = (cont || []).map((c: any) => String(c.ref || c.name || ""));
        } catch (_) { /* sin widget */ }
        for (const p of (f.pagos || [])) {
          if (hechos.some((h) => h.includes(String(p.memo)))) { fila.pagos.push({ ...p, estado: "ya registrado" }); continue; }
          if (dry) { fila.pagos.push({ ...p, estado: "se registraría" }); continue; }
          const wiz = await call("account.payment.register", "create", [{ amount: Number(p.monto), payment_date: p.fecha, journal_id: diario, communication: String(p.memo), payment_difference_handling: "open" }],
            { context: { active_model: "account.move", active_ids: [m.id], lang: "es_ES" } });
          const wid = Array.isArray(wiz) ? wiz[0] : wiz;
          await call("account.payment.register", "action_create_payments", [[wid]], { context: { active_model: "account.move", active_ids: [m.id] } });
          fila.pagos.push({ ...p, estado: "registrado" });
        }
        const [d] = await call("account.move", "read", [[m.id], ["name", "state", "amount_residual", "payment_state"]]);
        Object.assign(fila, { numero: d.name, estado: d.state, saldo: d.amount_residual, pago: d.payment_state });
        out.push(fila);
      }
      return new Response(JSON.stringify({ ok: true, dry_run: dry, facturas: out }, null, 2), { headers: cors });
    }

    // ---- Modo reclasificar_pasivo (20-oct-2026): pasa facturas de compra (y sus pagos) a otra cuenta de deuda ----
    // { reclasificar_pasivo: { cuenta_nueva: {code, name}, partner_id, facturas: [ids] }, dry_run }
    // 1) crea la cuenta si no existe (liability_payable, conciliable) y la pone como cuenta de proveedor del contacto;
    // 2) por factura: desconcilia, pasa factura y pagos a borrador, cambia la cuenta de deuda, valida y vuelve a conciliar.
    if (body.reclasificar_pasivo) {
      const q = body.reclasificar_pasivo; const dry = body.dry_run !== false; const ctx = { lang: "es_ES" };
      const pasos: any[] = [];
      let [cta] = await call("account.account", "search_read", [[["code", "=", String(q.cuenta_nueva.code)], ["company_ids", "in", [2]]], ["id", "code", "name", "account_type", "reconcile"]], { context: ctx });
      if (!cta) {
        pasos.push({ paso: "crear cuenta", code: q.cuenta_nueva.code, nombre: q.cuenta_nueva.name, tipo: "liability_payable" });
        if (!dry) { const id = await call("account.account", "create", [{ code: String(q.cuenta_nueva.code), name: String(q.cuenta_nueva.name), account_type: "liability_payable", reconcile: true, company_ids: [[6, 0, [2]]] }], { context: ctx }); cta = { id: Array.isArray(id) ? id[0] : id, code: q.cuenta_nueva.code }; }
      } else {
        if (cta.account_type !== "liability_payable" || !cta.reconcile) throw new Error(`La cuenta ${cta.code} no es de deuda conciliable`);
        pasos.push({ paso: "cuenta existente", id: cta.id, code: cta.code, nombre: cta.name });
      }
      pasos.push({ paso: "cuenta de proveedor del contacto", partner_id: q.partner_id, cuenta: q.cuenta_nueva.code });
      if (!dry) await call("res.partner", "write", [[Number(q.partner_id)], { property_account_payable_id: cta.id }], { context: { ...ctx, allowed_company_ids: [2] } });
      const out: any[] = [];
      for (const fid of q.facturas.map(Number)) {
        const [m] = await call("account.move", "read", [[fid], ["name", "state", "partner_id", "amount_residual", "move_type"]]);
        const lineas = await call("account.move.line", "search_read", [[["move_id", "=", fid], ["account_id.account_type", "=", "liability_payable"]], ["id", "account_id", "matched_debit_ids", "credit", "amount_residual"]]);
        const lp = lineas[0]; if (!lp) throw new Error(`Factura ${fid} sin línea de deuda`);
        if (cta && lp.account_id[0] === cta.id) { out.push({ factura: m.name, estado: "ya estaba en la cuenta nueva" }); continue; }
        const parciales = lp.matched_debit_ids.length ? await call("account.partial.reconcile", "read", [lp.matched_debit_ids, ["debit_move_id"]]) : [];
        const lineasPago = parciales.length ? await call("account.move.line", "read", [parciales.map((p: any) => p.debit_move_id[0]), ["id", "move_id", "payment_id", "debit"]]) : [];
        const pagos = [...new Set(lineasPago.map((l: any) => l.payment_id && l.payment_id[0]).filter(Boolean))] as number[];
        const fila: any = { factura: m.name, saldo_antes: m.amount_residual, pagos: pagos.length, de: lp.account_id[1], a: q.cuenta_nueva.code };
        if (!dry) {
          await call("account.move.line", "remove_move_reconcile", [[lp.id]]);
          await call("account.move", "button_draft", [[fid]]);
          await call("account.move", "write", [[fid], { line_ids: [[1, lp.id, { account_id: cta.id }]] }]);
          await call("account.move", "action_post", [[fid]]);
          for (const pid of pagos) {
            await call("account.payment", "action_draft", [[pid]]);
            await call("account.payment", "write", [[pid], { destination_account_id: cta.id }]);
            await call("account.payment", "action_post", [[pid]]);
          }
          const [lpN] = await call("account.move.line", "search_read", [[["move_id", "=", fid], ["account_id", "=", cta.id]], ["id"]]);
          const lPag = pagos.length ? await call("account.move.line", "search_read", [[["payment_id", "in", pagos], ["account_id", "=", cta.id], ["reconciled", "=", false]], ["id"]]) : [];
          if (lpN && lPag.length) await call("account.move.line", "reconcile", [[lpN.id, ...lPag.map((l: any) => l.id)]]);
          const [d] = await call("account.move", "read", [[fid], ["name", "state", "amount_residual", "payment_state"]]);
          Object.assign(fila, { estado: d.state, saldo: d.amount_residual, pago: d.payment_state });
        }
        out.push(fila);
      }
      return new Response(JSON.stringify({ ok: true, dry_run: dry, pasos, facturas: out }, null, 2), { headers: cors });
    }

    // ---- Modo renombrar_cuenta (13-nov-2026): cambia SOLO el nombre de una cuenta contable de VELAZQUEZ (el código no se toca) ----
    // { renombrar_cuenta: { code, name }, dry_run }
    if (body.renombrar_cuenta) {
      const q = body.renombrar_cuenta; const dry = body.dry_run !== false; const ctx = { lang: "es_ES" };
      const [cta] = await call("account.account", "search_read", [[["code", "=", String(q.code)], ["company_ids", "in", [2]]], ["id", "code", "name"]], { context: ctx });
      if (!cta) throw new Error(`No existe la cuenta ${q.code}`);
      if (!String(q.name || "").trim()) throw new Error("Falta el nombre nuevo");
      if (!dry) await call("account.account", "write", [[cta.id], { name: String(q.name).trim() }], { context: ctx });
      const [d] = await call("account.account", "read", [[cta.id], ["code", "name"]], { context: ctx });
      return new Response(JSON.stringify({ ok: true, dry_run: dry, antes: cta.name, ahora: d.name, codigo: d.code }, null, 2), { headers: cors });
    }

    // ---- Modo reclasificar_contacto (16-nov-2026): pasa TODA la deuda de un contacto (facturas, NC y pagos) a otra cuenta ----
    // { reclasificar_contacto: { partner_id, cuenta_code, limite?, excluir_asientos?: [move ids] }, dry_run }
    // A diferencia de reclasificar_pasivo, respeta los grupos de conciliación tal cual estaban (factura+pago, factura+NC,
    // pagos parciales): arma los grupos por matching_number, los desconcilia, cambia la cuenta de deuda de cada asiento
    // (pagos: destination_account_id; facturas/NC: el renglón de deuda) y reconcilia de nuevo el mismo grupo.
    // Solo toca el renglón de deuda: importes, impuestos, fechas y números no cambian. Idempotente; `limite` = grupos por llamada.
    if (body.reclasificar_contacto) {
      const q = body.reclasificar_contacto; const dry = body.dry_run !== false; const ctx = { lang: "es_ES" };
      const pid = Number(q.partner_id); const limite = Number(q.limite) || 15;
      const [cta] = await call("account.account", "search_read", [[["code", "=", String(q.cuenta_code)], ["company_ids", "in", [2]]], ["id", "code", "name", "account_type", "reconcile"]], { context: ctx });
      if (!cta || cta.account_type !== "liability_payable" || !cta.reconcile) throw new Error(`La cuenta ${q.cuenta_code} no existe o no es de deuda conciliable`);
      if (!dry) await call("res.partner", "write", [[pid], { property_account_payable_id: cta.id }], { context: { ...ctx, allowed_company_ids: [2] } });
      const lineas = await call("account.move.line", "search_read", [[["partner_id", "=", pid], ["company_id", "=", 2], ["parent_state", "=", "posted"], ["account_id.account_type", "=", "liability_payable"], ["account_id", "!=", cta.id]],
        ["id", "move_id", "move_type", "payment_id", "matching_number", "balance", "journal_id"]], { context: ctx });
      // grupos: por matching_number (los sin conciliar van solos)
      const grupos: Record<string, any[]> = {};
      for (const l of lineas) { const k = l.matching_number ? "m" + l.matching_number : "s" + l.id; (grupos[k] = grupos[k] || []).push(l); }
      const excluir = new Set(((q.excluir_asientos as any[]) || []).map(Number));
      const claves = Object.keys(grupos).filter((k) => !grupos[k].some((l: any) => excluir.has(l.move_id[0]))); const hacer = claves.slice(0, limite);
      const out: any[] = [];
      for (const k of hacer) {
        const g = grupos[k]; const fila: any = { grupo: k, asientos: g.map((l: any) => l.move_id[1]), saldo: Math.round(g.reduce((a: number, l: any) => a + l.balance, 0) * 100) / 100 };
        if (dry) { out.push(fila); continue; }
        await call("account.move.line", "remove_move_reconcile", [g.map((l: any) => l.id)]);
        const movidos = new Set<number>();
        for (const l of g) {
          const mid = l.move_id[0]; if (movidos.has(mid)) continue; movidos.add(mid);
          if (l.payment_id) {
            const pagoId = l.payment_id[0];
            await call("account.payment", "action_draft", [[pagoId]]);
            await call("account.payment", "write", [[pagoId], { destination_account_id: cta.id }]);
            await call("account.payment", "action_post", [[pagoId]]);
          } else {
            const delAsiento = g.filter((x: any) => x.move_id[0] === mid);
            await call("account.move", "button_draft", [[mid]]);
            await call("account.move", "write", [[mid], { line_ids: delAsiento.map((x: any) => [1, x.id, { account_id: cta.id }]) }]);
            await call("account.move", "action_post", [[mid]]);
          }
        }
        const nuevas = await call("account.move.line", "search_read", [[["move_id", "in", [...movidos]], ["account_id", "=", cta.id], ["reconciled", "=", false]], ["id", "balance"]]);
        if (nuevas.length > 1) await call("account.move.line", "reconcile", [nuevas.map((l: any) => l.id)]);
        const fin = await call("account.move.line", "search_read", [[["move_id", "in", [...movidos]], ["account_id", "=", cta.id]], ["reconciled", "amount_residual"]]);
        fila.ok = fin.length === g.length; fila.pendiente = Math.round(fin.reduce((a: number, l: any) => a + l.amount_residual, 0) * 100) / 100;
        out.push(fila);
      }
      return new Response(JSON.stringify({ ok: true, dry_run: dry, cuenta: cta.code, grupos_total: claves.length, procesados: out.length, quedan: claves.length - out.length, grupos: out }, null, 2), { headers: cors });
    }

    // ---- Modo borrar_borradores (16-nov-2026): elimina asientos/pagos EN BORRADOR que quedaron sin uso ----
    // { borrar_borradores: { ids: [move ids] }, dry_run }  Solo company 2 y state=draft. Si Odoo no deja borrarlo
    // (ya consumió número), lo cancela.
    if (body.borrar_borradores) {
      const dry = body.dry_run !== false; const out: any[] = [];
      for (const id of (body.borrar_borradores.ids as any[]).map(Number)) {
        const [m] = await call("account.move", "read", [[id], ["name", "state", "company_id", "move_type", "amount_total", "ref", "origin_payment_id"]]);
        if (!m || m.company_id[0] !== 2 || m.state !== "draft") { out.push({ id, error: "no existe, no es de VELAZQUEZ o no está en borrador" }); continue; }
        const fila: any = { id, nombre: m.name, tipo: m.move_type, total: m.amount_total, ref: m.ref };
        if (dry) { out.push(fila); continue; }
        try {
          if (m.origin_payment_id) await call("account.payment", "unlink", [[m.origin_payment_id[0]]]);
          else await call("account.move", "unlink", [[id]]);
          fila.resultado = "borrado";
        } catch (e) {
          try { await call("account.move", "button_cancel", [[id]]); fila.resultado = "cancelado (Odoo no deja borrarlo: " + String((e as Error).message).slice(0, 120) + ")"; }
          catch (e2) { fila.error = String((e2 as Error).message).slice(0, 200); }
        }
        out.push(fila);
      }
      return new Response(JSON.stringify({ ok: true, dry_run: dry, borradores: out }, null, 2), { headers: cors });
    }

    // ---- Modo cambiar_cuenta_gasto (16-nov-2026): pasa los renglones de gasto de facturas SIN impuestos a otra cuenta ----
    // { cambiar_cuenta_gasto: { facturas: [ids], de: code, a: code, a_nombre?: string }, dry_run }
    // Crea la cuenta de gasto `a` si no existe (con a_nombre). Solo facturas sin impuestos (las CSC): así no hay recálculo de IVA.
    // Desconcilia, borrador, cambia la cuenta de los renglones `de`, valida, verifica el total y reconcilia con lo mismo de antes.
    if (body.cambiar_cuenta_gasto) {
      const q = body.cambiar_cuenta_gasto; const dry = body.dry_run !== false; const ctx = { lang: "es_ES" };
      const [de] = await call("account.account", "search_read", [[["code", "=", String(q.de)], ["company_ids", "in", [2]]], ["id", "code", "name"]], { context: ctx });
      if (!de) throw new Error("No existe la cuenta " + q.de);
      let [a] = await call("account.account", "search_read", [[["code", "=", String(q.a)], ["company_ids", "in", [2]]], ["id", "code", "name", "account_type"]], { context: ctx });
      const pasos: any[] = [];
      if (!a) {
        if (!q.a_nombre) throw new Error(`No existe la cuenta ${q.a}: pasá a_nombre para crearla`);
        pasos.push({ paso: "crear cuenta de gasto", code: q.a, nombre: q.a_nombre });
        if (!dry) { const id = await call("account.account", "create", [{ code: String(q.a), name: String(q.a_nombre), account_type: "expense", company_ids: [[6, 0, [2]]] }], { context: ctx }); a = { id: Array.isArray(id) ? id[0] : id, code: q.a, name: q.a_nombre }; }
      } else if (!String(a.account_type).startsWith("expense")) throw new Error(`La cuenta ${q.a} no es de gasto`);
      const out: any[] = [];
      for (const fid of (q.facturas as any[]).map(Number)) {
        const [m] = await call("account.move", "read", [[fid], ["name", "state", "company_id", "amount_tax", "amount_total", "payment_state"]]);
        if (!m || m.company_id[0] !== 2 || m.state !== "posted") throw new Error(`Factura ${fid} inválida o no validada`);
        if (Math.abs(m.amount_tax) > 0.001) throw new Error(`${m.name} tiene impuestos: este modo es solo para facturas sin impuestos`);
        const ls = await call("account.move.line", "search_read", [[["move_id", "=", fid]], ["id", "display_type", "account_id", "matched_debit_ids", "matched_credit_ids"]]);
        const cambiar = ls.filter((l: any) => l.display_type === "product" && l.account_id[0] === de.id);
        const fila: any = { factura: m.name, renglones: cambiar.length, total: m.amount_total };
        if (!cambiar.length || dry) { out.push(fila); continue; }
        const pt = ls.filter((l: any) => l.display_type === "payment_term"); const ptIds = new Set(pt.map((l: any) => l.id));
        const parc = [...new Set(pt.flatMap((l: any) => [...l.matched_debit_ids, ...l.matched_credit_ids]))];
        const pr = parc.length ? await call("account.partial.reconcile", "read", [parc, ["debit_move_id", "credit_move_id"]]) : [];
        const contra = [...new Set(pr.flatMap((p: any) => [p.debit_move_id[0], p.credit_move_id[0]]).filter((id: number) => !ptIds.has(id)))];
        if (pt.length) await call("account.move.line", "remove_move_reconcile", [pt.map((l: any) => l.id)]);
        await call("account.move", "button_draft", [[fid]]);
        await call("account.move", "write", [[fid], { line_ids: cambiar.map((l: any) => [1, l.id, { account_id: a.id }]) }]);
        await call("account.move", "action_post", [[fid]]);
        const pt2 = await call("account.move.line", "search_read", [[["move_id", "=", fid], ["display_type", "=", "payment_term"]], ["id"]]);
        if (contra.length) await call("account.move.line", "reconcile", [[...pt2.map((l: any) => l.id), ...contra]]);
        const [d] = await call("account.move", "read", [[fid], ["amount_total", "amount_tax", "payment_state", "amount_residual"]]);
        Object.assign(fila, { ok: Math.abs(d.amount_total - m.amount_total) < 0.005 && d.payment_state === m.payment_state, pago: d.payment_state, saldo: d.amount_residual });
        out.push(fila);
      }
      return new Response(JSON.stringify({ ok: true, dry_run: dry, de: de.code, a: q.a, pasos, facturas: out }, null, 2), { headers: cors });
    }

    // ---- Modo fijar_impuestos (16-nov-2026): deja el IVA y la percepción de una factura de compra en los importes dados ----
    // { fijar_impuestos: { facturas: [{ id, iva, otros, total }] }, dry_run }  (importes de ARCA / del PDF)
    // Para reparar facturas cuyo impuesto Odoo recalculó al pasar a borrador. Mismo método que compras-ml corregir_arca:
    // desconcilia, borrador, escribe el balance de los renglones de impuesto (check_move_validity=false), valida,
    // verifica contra `total` y reconcilia de nuevo con lo que estaba conciliado. Si no cierra, no publica y avisa.
    if (body.fijar_impuestos) {
      const q = body.fijar_impuestos; const dry = body.dry_run !== false; const out: any[] = [];
      const r2 = (n: number) => Math.round(n * 100) / 100;
      for (const f of q.facturas) {
        const fid = Number(f.id);
        const [m] = await call("account.move", "read", [[fid], ["name", "state", "move_type", "company_id", "amount_tax", "amount_total", "currency_id"]]);
        if (!m || m.company_id[0] !== 2 || !["in_invoice", "in_refund"].includes(m.move_type)) throw new Error(`Factura ${fid} inválida`);
        const ls = await call("account.move.line", "search_read", [[["move_id", "=", fid]], ["id", "display_type", "tax_line_id", "balance", "account_id", "matched_debit_ids", "matched_credit_ids"]]);
        const ivaL = ls.filter((l: any) => l.tax_line_id && [188, 186, 190].includes(l.tax_line_id[0]));
        const otrL = ls.filter((l: any) => l.tax_line_id && ![188, 186, 190].includes(l.tax_line_id[0]));
        const pt = ls.filter((l: any) => l.display_type === "payment_term");
        const fila: any = { factura: m.name, antes: { iva: r2(ivaL.reduce((a: number, l: any) => a + l.balance, 0)), otros: r2(otrL.reduce((a: number, l: any) => a + l.balance, 0)), total: m.amount_total }, objetivo: { iva: f.iva, otros: f.otros, total: f.total } };
        if (ivaL.length !== 1 || otrL.length > 1 || (Number(f.otros) && otrL.length !== 1)) { fila.error = `renglones de impuesto inesperados (IVA ${ivaL.length}, otros ${otrL.length})`; out.push(fila); continue; }
        if (!Array.isArray(f.contra_ids) && Math.abs(fila.antes.iva - f.iva) < 0.005 && Math.abs(fila.antes.otros - (f.otros || 0)) < 0.005 && Math.abs(m.amount_total - f.total) < 0.005) { fila.estado = "ya estaba bien"; out.push(fila); continue; }
        if (dry) { out.push(fila); continue; }
        const parc = [...new Set(pt.flatMap((l: any) => [...l.matched_debit_ids, ...l.matched_credit_ids]))];
        const pr = parc.length ? await call("account.partial.reconcile", "read", [parc, ["debit_move_id", "credit_move_id"]]) : [];
        const ptIds = new Set(pt.map((l: any) => l.id));
        const contra = Array.isArray(f.contra_ids) ? f.contra_ids.map(Number) : [...new Set(pr.flatMap((p: any) => [p.debit_move_id[0], p.credit_move_id[0]]).filter((id: number) => !ptIds.has(id)))];
        if (pt.length) await call("account.move.line", "remove_move_reconcile", [pt.map((l: any) => l.id)]);
        if (m.state === "posted") await call("account.move", "button_draft", [[fid]]);
        const vals: any[] = [[1, ivaL[0].id, { balance: Number(f.iva), amount_currency: Number(f.iva) }]];
        if (otrL.length) vals.push([1, otrL[0].id, { balance: Number(f.otros), amount_currency: Number(f.otros) }]);
        await call("account.move", "write", [[fid], { line_ids: vals }], { context: { check_move_validity: false } });
        const [d0] = await call("account.move", "read", [[fid], ["amount_total", "amount_tax"]]);
        if (Math.abs(d0.amount_total - Number(f.total)) > 0.005) { fila.error = `no cierra en borrador: total ${d0.amount_total}`; out.push(fila); continue; }
        await call("account.move", "action_post", [[fid]]);
        const [d] = await call("account.move", "read", [[fid], ["amount_total", "amount_tax", "payment_state"]]);
        const pt2 = await call("account.move.line", "search_read", [[["move_id", "=", fid], ["display_type", "=", "payment_term"]], ["id"]]);
        if (contra.length) await call("account.move.line", "reconcile", [[...pt2.map((l: any) => l.id), ...contra]]);
        const [d2] = await call("account.move", "read", [[fid], ["amount_total", "amount_tax", "amount_residual", "payment_state"]]);
        Object.assign(fila, { despues: { tax: d2.amount_tax, total: d2.amount_total }, pago: d2.payment_state, saldo: d2.amount_residual, ok: Math.abs(d2.amount_total - Number(f.total)) < 0.005 && Math.abs(d2.amount_tax - r2(Number(f.iva) + Number(f.otros || 0))) < 0.005 });
        out.push(fila);
      }
      return new Response(JSON.stringify({ ok: true, dry_run: dry, facturas: out }, null, 2), { headers: cors });
    }

    // ---- Modo corregir_importe (16-nov-2026): cambia el importe de una factura de compra VALIDADA y SIN PAGOS de un solo renglón ----
    // { corregir_importe: { id, precio, detalle? }, dry_run }  (ej. alquiler cargado provisorio antes del ajuste por IPC)
    // Pasa a borrador, cambia el precio unitario del renglón (cantidad 1) y vuelve a validar. Mismo número de comprobante.
    if (body.corregir_importe) {
      const q = body.corregir_importe; const dry = body.dry_run !== false; const ctx = { lang: "es_ES" };
      const fid = Number(q.id); const precio = Number(q.precio);
      if (!(precio > 0)) throw new Error("Falta el precio nuevo");
      const [m] = await call("account.move", "read", [[fid], ["name", "state", "move_type", "company_id", "payment_state", "amount_total", "amount_residual", "invoice_line_ids"]], { context: ctx });
      if (!m) throw new Error("No existe la factura " + fid);
      if (m.company_id?.[0] !== 2) throw new Error("Solo facturas de VELAZQUEZ");
      if (m.move_type !== "in_invoice") throw new Error("Solo facturas de compra");
      if (m.state !== "posted" && m.state !== "draft") throw new Error("Estado no permitido: " + m.state);
      if (m.payment_state !== "not_paid" || Math.abs(m.amount_residual - m.amount_total) > 0.005) throw new Error("La factura ya tiene pagos: no se toca");
      const ls = await call("account.move.line", "read", [m.invoice_line_ids, ["id", "quantity", "price_unit", "tax_ids", "name"]], { context: ctx });
      if (ls.length !== 1) throw new Error("La factura tiene " + ls.length + " renglones: este modo es para uno solo");
      if (ls[0].tax_ids?.length) throw new Error("El renglón tiene impuestos: corregir a mano");
      const antes = { total: m.amount_total, renglon: ls[0] };
      if (!dry) {
        if (m.state === "posted") await call("account.move", "button_draft", [[fid]], { context: ctx });
        await call("account.move", "write", [[fid], { invoice_line_ids: [[1, ls[0].id, { quantity: 1, price_unit: precio, ...(q.detalle ? { name: String(q.detalle) } : {}) }]] }], { context: ctx });
        if (m.state === "posted") await call("account.move", "action_post", [[fid]], { context: ctx });
      }
      const [d] = await call("account.move", "read", [[fid], ["name", "state", "amount_total", "amount_residual", "invoice_date_due"]], { context: ctx });
      return new Response(JSON.stringify({ ok: true, dry_run: dry, antes, ahora: d }, null, 2), { headers: cors });
    }

    // ---- Modo cuotas_vencimiento (12-nov-2026): pone en una factura de compra YA VALIDADA las cuotas reales con su fecha ----
    // { cuotas_vencimiento: { facturas: [{ id, cuotas: [{ fecha, monto }] }] }, dry_run }
    // Las cuotas son el cronograma COMPLETO (las pagadas también) y deben sumar el total de la factura.
    // Crea una condición de pago propia ("Cuotas <número>": montos fijos + la última por el resto, en días desde
    // la fecha de la factura), desconcilia, pasa a borrador, asigna la condición, valida y vuelve a conciliar los
    // mismos pagos (Odoo los aplica a las cuotas más viejas). Así Finanzas ve cada cuota con su vencimiento.
    if (body.cuotas_vencimiento) {
      const q = body.cuotas_vencimiento; const dry = body.dry_run !== false; const ctx = { lang: "es_ES" };
      const out: any[] = [];
      const dias = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
      for (const f of q.facturas) {
        const fid = Number(f.id);
        const [m] = await call("account.move", "read", [[fid], ["name", "state", "move_type", "company_id", "invoice_date", "amount_total", "amount_residual", "invoice_payment_term_id"]]);
        if (!m || m.move_type !== "in_invoice" || m.company_id[0] !== 2 || m.state !== "posted") throw new Error(`Factura ${fid} inválida o no validada`);
        const cuotas = (f.cuotas || []).map((c: any) => ({ fecha: String(c.fecha), monto: Math.round(Number(c.monto) * 100) / 100 })).sort((a: any, b: any) => a.fecha.localeCompare(b.fecha));
        const suma = Math.round(cuotas.reduce((s: number, c: any) => s + c.monto, 0) * 100) / 100;
        if (!cuotas.length || Math.abs(suma - m.amount_total) > 0.005) throw new Error(`${m.name}: las cuotas suman ${suma} y la factura ${m.amount_total}`);
        if (cuotas.some((c: any) => c.fecha < m.invoice_date)) throw new Error(`${m.name}: hay una cuota antes de la fecha de la factura (${m.invoice_date})`);
        const lineasTerm = cuotas.map((c: any, i: number) => i < cuotas.length - 1
          ? { value: "fixed", value_amount: c.monto, delay_type: "days_after", nb_days: dias(m.invoice_date, c.fecha) }
          : { value: "percent", value_amount: 100, delay_type: "days_after", nb_days: dias(m.invoice_date, c.fecha) });
        const fila: any = { factura: m.name, total: m.amount_total, saldo_antes: m.amount_residual, cuotas: cuotas.map((c: any) => `${c.fecha} ${c.monto}`) };
        // líneas de deuda actuales y lo que tienen conciliado
        const lps = await call("account.move.line", "search_read", [[["move_id", "=", fid], ["account_id.account_type", "=", "liability_payable"]], ["id", "account_id", "matched_debit_ids"]]);
        const cta = lps[0]?.account_id?.[0];
        const parciales = lps.flatMap((l: any) => l.matched_debit_ids);
        const contra = parciales.length ? [...new Set((await call("account.partial.reconcile", "read", [parciales, ["debit_move_id"]])).map((p: any) => p.debit_move_id[0]))] as number[] : [];
        fila.lineas_conciliadas = contra.length;
        if (dry) { fila.estado = "se aplicaría"; out.push(fila); continue; }
        const tid = await call("account.payment.term", "create", [{ name: `Cuotas ${m.name}`, company_id: 2, line_ids: lineasTerm.map((l: any) => [0, 0, l]) }], { context: ctx });
        const termId = Array.isArray(tid) ? tid[0] : tid;
        for (const l of lps) if (l.matched_debit_ids.length) await call("account.move.line", "remove_move_reconcile", [[l.id]]);
        // Odoo arma las cuotas nuevas con la cuenta de proveedor del contacto: se pone la de esta factura y después se restituye
        const [mp] = await call("account.move", "read", [[fid], ["partner_id"]]);
        const pctx = { ...ctx, allowed_company_ids: [2] };
        const [pp] = await call("res.partner", "read", [[mp.partner_id[0]], ["property_account_payable_id"]], { context: pctx });
        const ctaContacto = pp?.property_account_payable_id?.[0];
        if (cta && ctaContacto !== cta) await call("res.partner", "write", [[mp.partner_id[0]], { property_account_payable_id: cta }], { context: pctx });
        try {
          await call("account.move", "button_draft", [[fid]]);
          await call("account.move", "write", [[fid], { invoice_payment_term_id: termId }], { context: ctx });
          await call("account.move", "action_post", [[fid]]);
        } finally {
          if (cta && ctaContacto && ctaContacto !== cta) await call("res.partner", "write", [[mp.partner_id[0]], { property_account_payable_id: ctaContacto }], { context: pctx });
        }
        const nuevas = await call("account.move.line", "search_read", [[["move_id", "=", fid], ["account_id.account_type", "=", "liability_payable"]], ["id", "date_maturity", "credit", "account_id"]], { order: "date_maturity asc" });
        if (contra.length) {
          const libres = await call("account.move.line", "search_read", [[["id", "in", contra], ["reconciled", "=", false]], ["id"]]);
          if (libres.length) await call("account.move.line", "reconcile", [[...nuevas.map((l: any) => l.id), ...libres.map((l: any) => l.id)]]);
        }
        const [d] = await call("account.move", "read", [[fid], ["state", "amount_residual", "payment_state"]]);
        const abiertas = await call("account.move.line", "search_read", [[["move_id", "=", fid], ["account_id.account_type", "=", "liability_payable"], ["reconciled", "=", false]], ["date_maturity", "amount_residual"]], { order: "date_maturity asc" });
        Object.assign(fila, { condicion: termId, cuenta_igual: nuevas.every((l: any) => l.account_id[0] === cta), estado: d.state, saldo: d.amount_residual, pago: d.payment_state, cuotas_abiertas: abiertas.map((l: any) => `${l.date_maturity} ${-l.amount_residual}`) });
        out.push(fila);
      }
      return new Response(JSON.stringify({ ok: true, dry_run: dry, facturas: out }, null, 2), { headers: cors });
    }

    // ---- Modo conta_relevar (solo lectura, 15-oct-2026): cuentas, diarios de pago, contactos y productos por texto ----
    // { conta_relevar: { cuentas_prefijos?: ["1.2","5.3"], cuentas_texto?: "alquil", contactos?: "lopez", productos?: [ids], diarios?: true, movs_cuenta?: "5.9.1.01.020" } }
    // ---- Modo origen_ventas: { origen_ventas: true, dry_run } ----
    // La campaña de marketing 4 ponía "Tienda Nube" a todo pedido con Lista 5 (también a los de WhatsApp).
    // TN y ML ya ponen su origen al crear el pedido, así que la campaña pasa a etiquetar solo los que quedan
    // sin origen: con tienda web = Portal web; sin tienda web = WhatsApp (los cargados a mano). Y corrige lo viejo.
    if (body.origen_ventas) {
      const dry = body.dry_run !== false; const ctx = { lang: "es_ES" }; const out: any = { dry_run: dry, pasos: [] };
      const SRC_TN = 16, SRC_PORTAL = 31, SRC_WSP = 32, CAMP = 4, CAMP_ML = 5, CAMP_EMPRESA = 6, ACT_PORTAL = 13;
      const NOMBRES: Record<number, string> = { [SRC_PORTAL]: "🟣 Portal web", [SRC_WSP]: "🟢 WhatsApp" };
      for (const [id, name] of Object.entries(NOMBRES)) {
        const [s] = await call("utm.source", "read", [[Number(id)], ["name"]], { context: ctx });
        if (s.name !== name) { if (!dry) await call("utm.source", "write", [[Number(id)], { name }], { context: ctx }); out.pasos.push(`origen ${id}: «${s.name}» → «${name}»`); }
      }
      // Piso de id: las campañas de pedidos solo miran pedidos nuevos (todos los de hoy ya están etiquetados y son participantes).
      // Odoo no deja pedir "los últimos 30", pero sí "desde el pedido X"; así cada búsqueda revisa poquitos.
      // El piso de cada campaña es el último pedido que ya tiene como participante: lo que entró después igual se revisa.
      const ultimoDe = async (campId: number) => (await call("marketing.participant", "search_read", [[["campaign_id", "=", campId]], ["res_id"]], { context: ctx, order: "res_id desc", limit: 1 }))[0]?.res_id || 0;
      const [camp] = await call("marketing.campaign", "read", [[CAMP], ["name", "domain", "marketing_activity_ids"]], { context: ctx });
      const piso = (dom: string) => (String(dom).match(/\("id", ">", (\d+)\)/) || [])[1];
      const dominioCamp = `[("id", ">", ${piso(camp.domain) || await ultimoDe(CAMP)}), ("company_id", "=", 2), ("source_id", "=", False)]`;
      const [campMl] = await call("marketing.campaign", "read", [[CAMP_ML], ["domain"]], { context: ctx });
      if (!piso(campMl.domain)) {
        const nuevo = `[("id", ">", ${await ultimoDe(CAMP_ML)}), ` + String(campMl.domain).trim().slice(1);
        if (!dry) await call("marketing.campaign", "write", [[CAMP_ML], { domain: nuevo }], { context: ctx });
        out.pasos.push(`campaña ${CAMP_ML}: dominio ${campMl.domain} → ${nuevo}`);
      }
      // Campaña 6 (contactos, dominio vacío = todos): mismo piso, pero por debajo del contacto más viejo que todavía no procesó.
      const [campEmp] = await call("marketing.campaign", "read", [[CAMP_EMPRESA], ["domain"]], { context: ctx });
      if (!piso(campEmp.domain)) {
        const ya = new Set((await call("marketing.participant", "search_read", [[["campaign_id", "=", CAMP_EMPRESA]], ["res_id"]], { context: ctx })).map((p: any) => p.res_id));
        const todos = await call("res.partner", "search", [[]], { context: { ...ctx, allowed_company_ids: [1, 2] } });
        const pendientes = todos.filter((id: number) => !ya.has(id));
        const n = Math.min(Math.max(0, ...ya), ...pendientes.map((id: number) => id - 1));
        const nuevo = `[("id", ">", ${n})]`;
        if (!dry) await call("marketing.campaign", "write", [[CAMP_EMPRESA], { domain: nuevo }], { context: ctx });
        out.pasos.push(`campaña ${CAMP_EMPRESA}: dominio ${campEmp.domain} → ${nuevo} (pendientes: ${pendientes.join(", ") || "ninguno"})`);
      }
      if (camp.domain !== dominioCamp) {
        if (!dry) await call("marketing.campaign", "write", [[CAMP], { name: "Tag - Origen de Ventas [WhatsApp / Portal web]", domain: dominioCamp }], { context: ctx });
        out.pasos.push(`campaña ${CAMP}: dominio ${camp.domain} → ${dominioCamp}`);
      }
      const acts = await call("marketing.activity", "read", [camp.marketing_activity_ids, ["name", "activity_domain", "server_action_id"]], { context: ctx });
      const portal = acts.find((a: any) => a.id === ACT_PORTAL);
      if (!portal) throw new Error("No está la actividad 13 en la campaña 4");
      const accPortal = portal.server_action_id[0];
      if (portal.activity_domain !== `[("website_id", "!=", False)]`) {
        if (!dry) {
          await call("ir.actions.server", "write", [[accPortal], { name: "Origen = Portal web", resource_ref: `utm.source,${SRC_PORTAL}` }], { context: ctx });
          await call("marketing.activity", "write", [[ACT_PORTAL], { name: "Add Origen [Portal web]", activity_domain: `[("website_id", "!=", False)]` }], { context: ctx });
        }
        out.pasos.push("actividad 13 → Portal web (pedidos con tienda web)");
      }
      if (!acts.some((a: any) => /WhatsApp/.test(a.name))) {
        if (!dry) {
          const [previa] = await call("ir.actions.server", "search_read", [[["name", "=", "Origen = WhatsApp"]], ["id"]], { context: ctx });
          const copia = previa ? previa.id : await call("ir.actions.server", "copy", [accPortal, { name: "Origen = WhatsApp" }], { context: ctx });
          const accWsp = Array.isArray(copia) ? copia[0] : copia;
          await call("ir.actions.server", "write", [[accWsp], { resource_ref: `utm.source,${SRC_WSP}` }], { context: ctx });
          await call("marketing.activity", "create", [{ name: "Add Origen [WhatsApp]", campaign_id: CAMP, activity_type: "action", trigger_type: "begin",
            interval_number: 0, interval_type: "hours", activity_domain: `[("website_id", "=", False)]`, server_action_id: accWsp }], { context: ctx });
        }
        out.pasos.push("actividad nueva → WhatsApp (pedidos sin tienda web)");
      }
      // La campaña suma pedidos con el cron 93 (sync participants) y los etiqueta con el 94 (execute activities).
      // Con el piso de id cada pasada revisa solo pedidos nuevos: los dos van cada 15 min, el 93 cinco minutos antes.
      const MIN = 15;
      const crons = await call("ir.cron", "read", [[93, 94], ["cron_name", "interval_number", "interval_type", "nextcall"]], { context: ctx });
      const prox94 = new Date(Date.now() + 2 * 60000), prox93 = new Date(prox94.getTime() + (MIN - 5) * 60000);
      const fmt = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
      for (const c of crons) {
        if (c.interval_number === MIN && c.interval_type === "minutes") continue;
        const nextcall = fmt(c.id === 94 ? prox94 : prox93);
        if (!dry) await call("ir.cron", "write", [[c.id], { interval_number: MIN, interval_type: "minutes", nextcall }], { context: ctx });
        out.pasos.push(`cron ${c.id} «${c.cron_name}»: cada ${c.interval_number} ${c.interval_type} → cada ${MIN} minutes, próxima ${nextcall} UTC`);
      }
      // Lo viejo: sin origen, más los pedidos nombrados en body.a_whatsapp (manuales con Lista 5 que la campaña marcó TN).
      // Los "Tienda Nube" viejos sin número no se tocan: antes del conector las ventas de TN se cargaban a mano.
      const viejos = await call("sale.order", "search_read", [["&", ["company_id", "=", 2], "|", ["source_id", "=", false], ["name", "in", (body.a_whatsapp || []).map(String)]],
        ["name", "website_id", "source_id", "state"]], { context: ctx });
      const aPortal = viejos.filter((o: any) => o.website_id), aWsp = viejos.filter((o: any) => !o.website_id);
      if (!dry) {
        if (aPortal.length) await call("sale.order", "write", [aPortal.map((o: any) => o.id), { source_id: SRC_PORTAL }], { context: ctx });
        if (aWsp.length) await call("sale.order", "write", [aWsp.map((o: any) => o.id), { source_id: SRC_WSP }], { context: ctx });
      }
      out.corregidos = { portal: aPortal.length, whatsapp: aWsp.length, nombrados: viejos.filter((o: any) => o.source_id).map((o: any) => `${o.name} (${o.source_id[1]})`) };
      return new Response(JSON.stringify({ ok: true, ...out }, null, 2), { headers: cors });
    }

    // ---- Modo automatizaciones (solo lectura): reglas automáticas de un modelo con su código, y pedidos recientes con origen ----
    if (body.automatizaciones) {
      const modelo = String(body.automatizaciones === true ? "sale.order" : body.automatizaciones);
      const ctx = { lang: "es_ES", active_test: false };
      const aut = await call("base.automation", "search_read", [body.todas ? [] : [["model_name", "=", modelo]],
        ["id", "name", "active", "trigger", "trigger_field_ids", "filter_domain", "filter_pre_domain", "action_server_ids"]], { context: ctx });
      const accIds = aut.flatMap((a: any) => a.action_server_ids || []);
      const acc = accIds.length ? await call("ir.actions.server", "read", [accIds, ["id", "name", "state", "code", "update_field_id", "value", "evaluation_type", "update_path", "resource_ref"]], { context: ctx }) : [];
      const fuentes = await call("utm.source", "search_read", [[], ["id", "name"]], { context: ctx });
      let campanas: any[] = [], actividades: any[] = [], carga: any[] = [];
      try {
        campanas = await call("marketing.campaign", "search_read", [[], ["id", "name", "state", "model_name", "domain", "unique_field_id", "last_sync_date", "create_date"]], { context: ctx });
        actividades = await call("marketing.activity", "search_read", [[], ["id", "name", "campaign_id", "activity_type", "trigger_type", "interval_number", "interval_type", "domain", "activity_domain", "server_action_id", "parent_id"]], { context: ctx });
        const sa = actividades.map((a: any) => a.server_action_id?.[0]).filter(Boolean);
        const sas = sa.length ? await call("ir.actions.server", "read", [sa, ["id", "name", "state", "update_path", "value", "resource_ref", "code"]], { context: ctx }) : [];
        actividades = actividades.map((a: any) => ({ ...a, accion: sas.find((s: any) => s.id === a.server_action_id?.[0]) }));
        if (body.carga) for (const c of campanas) {
          const dom = JSON.parse(String(c.domain).replace(/\(/g, "[").replace(/\)/g, "]").replace(/False/g, "false").replace(/True/g, "true").replace(/'/g, "\""));
          carga.push({ campana: c.name, modelo: c.model_name, coinciden: await call(c.model_name, "search_count", [dom], { context: { ...ctx, allowed_company_ids: [1, 2] } }),
            participantes: await call("marketing.participant", "search_count", [[["campaign_id", "=", c.id]]], { context: ctx }),
            trazas_pendientes: await call("marketing.trace", "search_count", [[["participant_id.campaign_id", "=", c.id], ["state", "=", "scheduled"]]], { context: ctx }) });
        }
      } catch (e) { campanas = [{ error: String(e) }]; }
      const pedidos = await call("sale.order", "search_read", [[["company_id", "=", 2]], ["name", "date_order", "pricelist_id", "source_id", "team_id", "user_id", "partner_id", "create_uid", "origin", "client_order_ref", "medium_id", "campaign_id", "x_studio_mtodo_de_pago_2", "carrier_id", "tag_ids", "payment_term_id", "website_id"]], { context: ctx, order: "id desc", limit: Number(body.limite || 60) });
      const campos = await call("ir.model.fields", "search_read", [[["model", "=", modelo], ["name", "in", ["source_id", "pricelist_id", "x_studio_origen", "tag_ids"]]],
        ["name", "ttype", "related", "compute", "depends", "store", "readonly"]], { context: ctx });
      const defaults = await call("ir.default", "search_read", [[["field_id.model", "=", modelo]], ["field_id", "json_value", "condition", "user_id", "company_id"]], { context: ctx });
      const vistas = await call("ir.ui.view", "search_read", [[["model", "=", modelo], "|", ["arch_db", "ilike", "source_id"], ["arch_db", "ilike", "x_studio_origen"]], ["id", "name", "inherit_id", "active", ...(body.arch ? ["arch_db"] : [])]], { context: ctx });
      const filtros = await call("ir.filters", "search_read", [[["model_id", "=", modelo], "|", ["domain", "ilike", "source"], ["context", "ilike", "source"]], ["name", "domain", "context", await serieOdoo() < 19 ? "user_id" : "user_ids"]], { context: ctx });
      const crons = await call("ir.cron", "search_read", [[["cron_name", "ilike", "marketing"]], ["cron_name", "active", "interval_number", "interval_type", "nextcall", "lastcall"]], { context: ctx });
      const accionesVentana = await call("ir.actions.act_window", "search_read", [[["res_model", "=", modelo], ["context", "ilike", "source"]], ["id", "name", "context", "domain"]], { context: ctx });
      let historial: any[] = [];
      if (Array.isArray(body.historial) && body.historial.length) {
        const sos = await call("sale.order", "search_read", [[["name", "in", body.historial.map(String)]], ["id", "name"]], { context: ctx });
        const msgs = sos.length ? await call("mail.message", "search_read", [[["model", "=", modelo], ["res_id", "in", sos.map((s: any) => s.id)]],
          ["res_id", "date", "author_id", "body", "tracking_value_ids", "message_type", "subtype_id"]], { context: ctx, order: "id asc" }) : [];
        const tvIds = msgs.flatMap((m: any) => m.tracking_value_ids || []);
        const tvs = tvIds.length ? await call("mail.tracking.value", "read", [tvIds, ["field_id", "old_value_char", "new_value_char", "old_value_integer", "new_value_integer"]], { context: ctx }) : [];
        historial = msgs.map((m: any) => ({ pedido: sos.find((s: any) => s.id === m.res_id)?.name, fecha: m.date, autor: m.author_id?.[1], tipo: m.message_type,
          texto: String(m.body || "").replace(/<[^>]+>/g, " ").slice(0, 200), cambios: tvs.filter((t: any) => (m.tracking_value_ids || []).includes(t.id)).map((t: any) => `${t.field_id?.[1]}: ${t.old_value_char || ""} → ${t.new_value_char || ""}`) }));
      }
      return new Response(JSON.stringify({ ok: true, carga, campanas, actividades, campos, defaults, vistas, filtros, crons, accionesVentana, historial, automatizaciones: aut.map((a: any) => ({ ...a, acciones: acc.filter((x: any) => (a.action_server_ids || []).includes(x.id)) })), fuentes, pedidos }, null, 2), { headers: cors });
    }

    if (body.conta_relevar) {
      const q = body.conta_relevar; const ctx = { lang: "es_ES", active_test: false }; const out: any = {};
      // la 19 reemplazó `deprecated` por `active`, que significa lo contrario
      const v19 = await serieOdoo() >= 19;
      const cf = ["id", "code", "name", "account_type", v19 ? "active" : "deprecated", "reconcile"];
      if (q.cuentas_prefijos || q.cuentas_texto) {
        const dom: any[] = [["company_ids", "in", [2]]];
        const todas = await call("account.account", "search_read", [dom, cf], { context: ctx, order: "code" });
        const pre = (q.cuentas_prefijos || []) as string[]; const tx = q.cuentas_texto ? new RegExp(String(q.cuentas_texto), "i") : null;
        if (v19) for (const c of todas) c.deprecated = c.active === false;   // para que se lea igual que antes
        out.cuentas = todas.filter((c: any) => pre.some((p) => String(c.code || "").startsWith(p)) || (tx && tx.test(c.name || "")));
      }
      if (q.diarios) out.diarios = await call("account.journal", "search_read", [[["company_id", "=", 2], ["type", "in", ["bank", "cash", "purchase", "general"]]], ["id", "name", "code", "type", "default_account_id"]], { context: ctx });
      if (q.contactos) out.contactos = await call("res.partner", "search_read", [[["name", "ilike", String(q.contactos)]], ["id", "name", "vat", "supplier_rank", "property_account_payable_id", "company_id"]], { context: ctx, limit: 40 });
      if (q.productos) out.productos = await call("product.product", "read", [q.productos.map(Number), ["id", "default_code", "name", "property_account_expense_id", "supplier_taxes_id", "categ_id", "active"]], { context: ctx });
      if (q.movs_cuenta) {
        const [ac] = await call("account.account", "search_read", [[["code", "=", String(q.movs_cuenta)], ["company_ids", "in", [2]]], ["id"]], { context: ctx });
        out.movs = ac ? await call("account.move.line", "search_read", [[["account_id", "=", ac.id], ["parent_state", "!=", "cancel"]], ["date", "move_id", "partner_id", "name", "debit", "credit", "parent_state"]], { context: ctx, order: "date", limit: 200 }) : [];
      }
      if (q.extracto_montos) {
        // renglones de extracto bancario (cualquier diario de banco de company 2) con esos importes
        out.extracto = await call("account.bank.statement.line", "search_read", [[["company_id", "=", 2], ["amount", "in", q.extracto_montos.map(Number)]],
          ["date", "journal_id", "amount", "payment_ref", "partner_id", "is_reconciled", "move_id"]], { context: ctx, order: "date", limit: 200 });
        out.extracto_rango = {};
        for (const j of [42, 54]) {
          const p = await call("account.bank.statement.line", "search_read", [[["journal_id", "=", j]], ["date"]], { context: ctx, order: "date asc", limit: 1 });
          const u = await call("account.bank.statement.line", "search_read", [[["journal_id", "=", j]], ["date"]], { context: ctx, order: "date desc", limit: 1 });
          out.extracto_rango[j] = { desde: p[0]?.date ?? null, hasta: u[0]?.date ?? null, n: await call("account.bank.statement.line", "search_count", [[["journal_id", "=", j]]]) };
        }
      }
      if (q.lineas_asiento) {
        // todas las líneas de unos asientos (cualquier cuenta), con el tipo de cuenta
        const ls = await call("account.move.line", "search_read", [[["move_id", "in", q.lineas_asiento.map(Number)]], ["move_id", "account_id", "partner_id", "debit", "credit", "amount_residual", "reconciled"]], { context: ctx });
        const accIds = [...new Set(ls.map((l: any) => l.account_id[0]))];
        const accs = accIds.length ? await call("account.account", "read", [accIds, ["code", "name", "account_type", "reconcile"]], { context: ctx }) : [];
        out.lineas = ls.map((l: any) => ({ ...l, cuenta: accs.find((a: any) => a.id === l.account_id[0]) }));
      }
      if (q.saldo_cuentas) {
        // saldo (posteado) de cuentas por código, total y hasta una fecha
        out.saldos = [];
        for (const code of q.saldo_cuentas) {
          const [ac] = await call("account.account", "search_read", [[["code", "=", String(code)], ["company_ids", "in", [2]]], ["id", "code", "name", "account_type"]], { context: ctx });
          if (!ac) { out.saldos.push({ code, error: "no existe" }); continue; }
          const g = await agrupar(call, "account.move.line", [["account_id", "=", ac.id], ["parent_state", "=", "posted"], ...(q.hasta ? [["date", "<=", q.hasta]] : [])], ["debit:sum", "credit:sum", "balance:sum"], [], { context: ctx });
          out.saldos.push({ ...ac, debe: g[0]?.debit ?? 0, haber: g[0]?.credit ?? 0, saldo: g[0]?.balance ?? 0 });
        }
      }
      if (q.movs_contacto) {
        out.docs = await call("account.move", "search_read", [[["partner_id", "=", Number(q.movs_contacto)], ["company_id", "in", q.todas_empresas ? [1, 2] : [2]], ["state", "!=", "cancel"]],
          ["name", "date", "invoice_date", "move_type", "state", "amount_total", "amount_residual", "payment_state", "ref", "journal_id", "company_id"]], { context: q.todas_empresas ? { ...ctx, allowed_company_ids: [1, 2] } : ctx, order: "date", limit: 200 });
        const ids = out.docs.map((d: any) => d.id);
        out.renglones = ids.length ? await call("account.move.line", "search_read", [[["move_id", "in", ids], ["display_type", "in", ["product", false]], ["account_id.account_type", "not in", ["liability_payable", "asset_receivable"]]],
          ["move_id", "account_id", "product_id", "name", "debit", "credit"]], { context: ctx, limit: 600 }) : [];
      }
      return new Response(JSON.stringify({ ok: true, ...out }, null, 2), { headers: cors });
    }

    // ---- Modo programas_descuento (solo lectura): promociones automáticas de Odoo (loyalty) con reglas y premios ----
    if (body.programas_descuento) {
      const progs = await call("loyalty.program", "search_read", [[], ["id", "name", "active", "program_type", "trigger", "applies_on", "pricelist_ids", "company_id", "date_from", "date_to", "rule_ids", "reward_ids"]], { context: { active_test: false } });
      for (const p of progs) {
        p.reglas = p.rule_ids.length ? await call("loyalty.rule", "read", [p.rule_ids, ["minimum_amount", "minimum_amount_tax_mode", "minimum_qty", "product_ids", "product_category_id", "product_domain", "product_tag_id"]]) : [];
        p.premios = p.reward_ids.length ? await call("loyalty.reward", "read", [p.reward_ids, ["reward_type", "discount", "discount_mode", "discount_applicability", "discount_product_ids", "discount_product_category_id", "discount_product_domain", "discount_max_amount", "description"]]) : [];
        delete p.rule_ids; delete p.reward_ids;
      }
      return new Response(JSON.stringify({ ok: true, programas: progs }, null, 2), { headers: cors });
    }

    // ---- Modo crear_presentacion: producto vendible nuevo copiando otro (categoría, impuestos, rutas) + su lista de materiales ----
    // { crear_presentacion: { codigo, nombre, copiar_de, lineas: [{codigo, cantidad}] }, dry_run }   (15-oct-2026)
    // ---- Modo comparar_productos (solo lectura): { comparar_productos: [base, otro1, otro2...] } ----
    // Lee todos los campos guardados de la ficha (template y variante) y devuelve solo los que difieren de la base.
    if (Array.isArray(body.comparar_productos)) {
      const codes = body.comparar_productos.map(String);
      const ignorar = /^(id|create_date|write_date|create_uid|write_uid|__last_update|display_name|message_|activity_|website_message|rating_|.*_count$|image_|avatar|product_variant_id|product_variant_ids|product_tmpl_id|default_code|name|code|barcode)/;
      const todos = body.todos_campos === true;
      const leer = async (modelo: string, ids: number[]) => {
        const f = await call("ir.model.fields", "search_read", [[["model", "=", modelo], ["store", "=", true], ["ttype", "not in", ["binary", "one2many"]]], ["name"]]);
        if (Array.isArray(body.campos)) return await call(modelo, "read", [ids, body.campos.filter((n: string) => f.some((x: any) => x.name === n))], { context: { active_test: false } });
        return await call(modelo, "read", [ids, f.map((x: any) => x.name).filter((n: string) => !ignorar.test(n))], { context: { active_test: false } });
      };
      const vars = await call("product.product", "search_read", [[["default_code", "in", codes]], ["id", "default_code", "product_tmpl_id"]], { context: { active_test: false } });
      const orden = codes.map((c: string) => vars.find((v: any) => v.default_code === c)).filter(Boolean);
      const tm = await leer("product.template", orden.map((v: any) => v.product_tmpl_id[0]));
      const pp = await leer("product.product", orden.map((v: any) => v.id));
      const norm = (x: any) => JSON.stringify(Array.isArray(x) && x.length === 2 && typeof x[1] === "string" ? x[0] : x);
      const dif = (filas: any[], key: (r: any) => number) => {
        const base = filas.find((r) => key(r) === key({ id: filas[0].id, ...filas[0] })) || filas[0]; const out: any = {};
        for (const k of Object.keys(base)) if (filas.some((r) => norm(r[k]) !== norm(base[k]))) out[k] = filas.map((r) => r[k]);
        return out;
      };
      const tmOrd = orden.map((v: any) => tm.find((t: any) => t.id === v.product_tmpl_id[0]));
      const ppOrd = orden.map((v: any) => pp.find((p: any) => p.id === v.id));
      // Lo que cuelga de cada producto (cantidades por código)
      const cuenta = async (modelo: string, campo: string, ids: number[]) => { try { return await call(modelo, "search_count", [[[campo, "in", ids]]], { context: { active_test: false } }); } catch { return "—"; } };
      const relacionados: any = {};
      for (const v of orden) {
        const pid = [v.id], tid = [v.product_tmpl_id[0]];
        relacionados[v.default_code] = {
          reposicion: await cuenta("stock.warehouse.orderpoint", "product_id", pid), proveedores: await cuenta("product.supplierinfo", "product_tmpl_id", tid),
          empaques: await serieOdoo() < 19 ? await cuenta("product.packaging", "product_id", pid) : null,   // la 19 los pasó a unidades de medida
          listas_materiales: await cuenta("mrp.bom", "product_tmpl_id", tid),
          en_listas_de_otros: await cuenta("mrp.bom.line", "product_id", pid), reglas_tarifa: await cuenta("product.pricelist.item", "product_tmpl_id", tid),
          promos: await cuenta("loyalty.reward", "discount_product_ids", pid), ventas: await cuenta("sale.order.line", "product_id", pid),
        };
      }
      return new Response(JSON.stringify({ ok: true, codigos: orden.map((v: any) => v.default_code), relacionados, template: dif(tmOrd, (r) => r.id), variante: dif(ppOrd, (r) => r.id) }, null, 2), { headers: cors });
    }

    // ---- Modo copiar_textos: { copiar_textos: { pares: [[desde, hacia], ...], campos? }, dry_run } ----
    // Copia las descripciones de una ficha a otra (por defecto, la de la tienda y la de la web).
    if (body.copiar_textos) {
      const g = body.copiar_textos; const dry = body.dry_run !== false;
      const campos: string[] = g.campos || ["description_ecommerce", "website_description"];
      const out: any[] = [];
      for (const [desde, hacia] of g.pares) {
        const vs = await call("product.product", "search_read", [[["default_code", "in", [String(desde), String(hacia)]]], ["default_code", "product_tmpl_id"]], { context: { active_test: false } });
        const a = vs.find((v: any) => v.default_code === String(desde)), b = vs.find((v: any) => v.default_code === String(hacia));
        if (!a || !b) { out.push({ desde, hacia, error: "no encontrado" }); continue; }
        const [ta] = await call("product.template", "read", [[a.product_tmpl_id[0]], campos]);
        const vals: any = {}; for (const c of campos) vals[c] = ta[c];
        if (!dry) await call("product.template", "write", [[b.product_tmpl_id[0]], vals]);
        out.push({ desde, hacia, campos, largo: campos.map((c) => String(ta[c] || "").length) });
      }
      return new Response(JSON.stringify({ ok: true, dry_run: dry, out }, null, 2), { headers: cors });
    }

    // ---- Modo copiar_producto: { copiar_producto: { codigo, copiar_de, nombre, costo? }, dry_run } ----
    // Producto nuevo copiado de otro (categoría, impuestos, rutas, unidad, compra/venta), sin lista de materiales. Para insumos.
    if (body.copiar_producto) {
      const g = body.copiar_producto; const dry = body.dry_run !== false;
      const buscar = async (cod: string) => (await call("product.product", "search_read", [[["default_code", "=", cod]], ["id", "product_tmpl_id", "name"]], { context: { active_test: false } }))[0];
      if (await buscar(String(g.codigo))) throw new Error(`Ya existe un producto con código ${g.codigo} en Odoo`);
      const base = await buscar(String(g.copiar_de)); if (!base) throw new Error(`No encontré ${g.copiar_de}`);
      const plan = { codigo: g.codigo, nombre: g.nombre, copia_de: `${g.copiar_de} ${base.name}`, costo: g.costo ?? "el de la copia en 0" };
      if (dry) return new Response(JSON.stringify({ ok: true, dry_run: true, plan }, null, 2), { headers: cors });
      let tmpl = await call("product.template", "copy", [base.product_tmpl_id[0], { name: String(g.nombre), default_code: String(g.codigo) }]);
      if (Array.isArray(tmpl)) tmpl = tmpl[0];
      if (g.costo != null) await call("product.template", "write", [[tmpl], { standard_price: Number(g.costo) }]);
      const [t] = await call("product.template", "read", [[tmpl], ["default_code", "name", "standard_price", "categ_id", "uom_id", "purchase_ok", "sale_ok"]]);
      return new Response(JSON.stringify({ ok: true, dry_run: false, producto: t }, null, 2), { headers: cors });
    }

    // ---- Modo bom_completar: { bom_completar: { codigo, lineas: [{codigo, cantidad}] }, dry_run } ----
    // Si el producto no tiene lista de materiales la crea (1 unidad); si la tiene, agrega solo los renglones que faltan.
    if (body.bom_completar) {
      const g = body.bom_completar; const dry = body.dry_run !== false;
      const buscar = async (cod: string) => (await call("product.product", "search_read", [[["default_code", "=", cod]], ["id", "product_tmpl_id", "uom_id", "name"]], { context: { active_test: false } }))[0];
      const prod = await buscar(String(g.codigo)); if (!prod) throw new Error(`No encontré ${g.codigo}`);
      const comps: any[] = [];
      for (const l of (g.lineas || [])) { const p = await buscar(String(l.codigo)); if (!p) throw new Error(`No encontré el componente ${l.codigo}`); comps.push({ codigo: l.codigo, cantidad: Number(l.cantidad), id: p.id, uom: p.uom_id[0], nombre: p.name }); }
      const [bom] = await call("mrp.bom", "search_read", [[["product_tmpl_id", "=", prod.product_tmpl_id[0]]], ["id", "bom_line_ids"]], { limit: 1 });
      const ya = bom?.bom_line_ids.length ? await call("mrp.bom.line", "read", [bom.bom_line_ids, ["product_id", "product_qty"]]) : [];
      const faltan = comps.filter((c) => !ya.some((l: any) => l.product_id[0] === c.id));
      const plan = { producto: `${g.codigo} ${prod.name}`, bom: bom ? `agrega a la lista ${bom.id}` : "crea la lista (rinde 1 unidad)", tiene: ya.map((l: any) => `${l.product_id[1]} × ${l.product_qty}`), agrega: faltan.map((c) => `${c.codigo} ${c.nombre} × ${c.cantidad}`) };
      if (dry || !faltan.length) return new Response(JSON.stringify({ ok: true, dry_run: dry, plan }, null, 2), { headers: cors });
      const lineas = faltan.map((c) => [0, 0, { product_id: c.id, product_qty: c.cantidad, product_uom_id: c.uom }]);
      if (bom) await call("mrp.bom", "write", [[bom.id], { bom_line_ids: lineas }]);
      else await call("mrp.bom", "create", [{ product_tmpl_id: prod.product_tmpl_id[0], product_qty: 1, product_uom_id: prod.uom_id[0], type: "normal", bom_line_ids: lineas }]);
      return new Response(JSON.stringify({ ok: true, dry_run: false, plan }, null, 2), { headers: cors });
    }

    if (body.crear_presentacion) {
      const g = body.crear_presentacion; const dry = body.dry_run !== false;
      const buscar = async (cod: string) => (await call("product.product", "search_read", [[["default_code", "=", cod]], ["id", "product_tmpl_id", "uom_id", "name"]], { context: { active_test: false } }))[0];
      if (await buscar(String(g.codigo))) throw new Error(`Ya existe un producto con código ${g.codigo} en Odoo`);
      const base = await buscar(String(g.copiar_de)); if (!base) throw new Error(`No encontré ${g.copiar_de}`);
      const comps: any[] = [];
      for (const l of (g.lineas || [])) { const p = await buscar(String(l.codigo)); if (!p) throw new Error(`No encontré el componente ${l.codigo}`); comps.push({ codigo: l.codigo, cantidad: Number(l.cantidad), id: p.id, uom: p.uom_id[0], nombre: p.name, unidad: p.uom_id[1] }); }
      if (!comps.length) throw new Error("Falta la lista de materiales");
      const pasos = [
        { paso: "crear producto", codigo: g.codigo, nombre: g.nombre, copia_de: `${g.copiar_de} (categoría, impuestos, rutas, unidad)` },
        { paso: "crear lista de materiales (1 unidad)", lineas: comps.map((c) => ({ codigo: c.codigo, nombre: c.nombre, cantidad: c.cantidad, unidad: c.unidad })) },
      ];
      if (dry) return new Response(JSON.stringify({ ok: true, dry_run: true, pasos }, null, 2), { headers: cors });
      let tmpl = await call("product.template", "copy", [base.product_tmpl_id[0], { name: String(g.nombre), default_code: String(g.codigo) }]);
      if (Array.isArray(tmpl)) tmpl = tmpl[0]; // Odoo 17+ devuelve una lista
      const bomId = await call("mrp.bom", "create", [{ product_tmpl_id: tmpl, product_qty: 1, product_uom_id: base.uom_id[0], type: "normal",
        bom_line_ids: comps.map((c) => [0, 0, { product_id: c.id, product_qty: c.cantidad, product_uom_id: c.uom }]) }]);
      const [t] = await call("product.template", "read", [[tmpl], ["default_code", "name", "list_price", "categ_id", "sale_ok"]]);
      return new Response(JSON.stringify({ ok: true, dry_run: false, producto: t, bom: Array.isArray(bomId) ? bomId[0] : bomId }, null, 2), { headers: cors });
    }

    // ---- Modo crear_granel: granel nuevo copiando otro + su lista de materiales, y lo pone en la lista de un SKU ----
    // { crear_granel: { codigo, nombre, copiar_de, lineas: [{codigo, kg}], usar_en: "SKU", reemplaza: "granel viejo" }, dry_run }
    if (body.crear_granel) {
      const g = body.crear_granel; const dry = body.dry_run !== false; const pasos: any[] = [];
      const buscar = async (cod: string) => (await call("product.product", "search_read", [[["default_code", "=", cod]], ["id", "product_tmpl_id", "uom_id", "name"]], { context: { active_test: false } }))[0];
      const yaCreado = await buscar(g.codigo); // si una corrida anterior lo creó y falló después, se retoma
      if (yaCreado && (await call("mrp.bom", "search_count", [[["product_tmpl_id", "=", yaCreado.product_tmpl_id[0]]]]))) throw new Error(`Ya existe ${g.codigo} en Odoo y tiene lista de materiales`);
      const base = await buscar(g.copiar_de); if (!base) throw new Error(`No encontré ${g.copiar_de}`);
      const comps: any[] = [];
      for (const l of g.lineas) { const p = await buscar(l.codigo); if (!p) throw new Error(`No encontré el componente ${l.codigo}`); comps.push({ ...l, id: p.id, uom: p.uom_id[0], nombre: p.name }); }
      const total = comps.reduce((a, c) => a + Number(c.kg), 0);
      if (Math.abs(total - 1) > 0.0005) throw new Error(`Las cantidades suman ${total} kg, deben sumar 1 kg`);
      const sku = await buscar(g.usar_en); if (!sku) throw new Error(`No encontré ${g.usar_en}`);
      const bomSku = (await call("mrp.bom", "search_read", [[["product_tmpl_id", "=", sku.product_tmpl_id[0]]], ["id", "bom_line_ids"]]))[0];
      if (!bomSku) throw new Error(`${g.usar_en} no tiene lista de materiales`);
      const viejo = await buscar(g.reemplaza);
      const lineasSku = await call("mrp.bom.line", "read", [bomSku.bom_line_ids, ["product_id", "product_qty"]]);
      const lineaVieja = lineasSku.find((l: any) => l.product_id[0] === viejo?.id);
      if (!lineaVieja) throw new Error(`La lista de ${g.usar_en} no usa ${g.reemplaza}`);
      pasos.push({ paso: "crear producto", codigo: g.codigo, nombre: g.nombre, copia_de: `${g.copiar_de} (categoría, unidad, rutas)` });
      pasos.push({ paso: "crear lista de materiales (1 kg)", lineas: comps.map((c) => ({ codigo: c.codigo, nombre: c.nombre, kg: c.kg })) });
      pasos.push({ paso: `en la lista de ${g.usar_en}`, cambia: `${g.reemplaza} → ${g.codigo}`, kg: lineaVieja.product_qty });
      if (dry) return new Response(JSON.stringify({ ok: true, dry_run: true, pasos }, null, 2), { headers: cors });
      let nuevoTmpl = yaCreado ? yaCreado.product_tmpl_id[0] : await call("product.template", "copy", [base.product_tmpl_id[0], { name: g.nombre, default_code: g.codigo }]);
      if (Array.isArray(nuevoTmpl)) nuevoTmpl = nuevoTmpl[0]; // Odoo 17+ devuelve una lista
      const [nuevoVar] = await call("product.product", "search_read", [[["product_tmpl_id", "=", nuevoTmpl]], ["id"]]);
      const bomId = await call("mrp.bom", "create", [{ product_tmpl_id: nuevoTmpl, product_qty: 1, product_uom_id: base.uom_id[0], type: "normal",
        bom_line_ids: comps.map((c) => [0, 0, { product_id: c.id, product_qty: Number(c.kg), product_uom_id: c.uom }]) }]);
      await call("mrp.bom.line", "write", [[lineaVieja.id], { product_id: nuevoVar.id }]);
      const verif = await call("mrp.bom.line", "read", [bomSku.bom_line_ids, ["product_id", "product_qty"]]);
      return new Response(JSON.stringify({ ok: true, dry_run: false, producto_tmpl: nuevoTmpl, bom: bomId, lista_sku: verif.map((l: any) => ({ producto: l.product_id[1], qty: l.product_qty })) }, null, 2), { headers: cors });
    }

    // ---- Modo renombrar: cambia código y nombre de un producto (template) ----
    // { renombrar: { de, a, nombre }, dry_run }
    if (body.renombrar) {
      const r = body.renombrar; const dry = body.dry_run !== false;
      const [v] = await call("product.product", "search_read", [[["default_code", "=", String(r.de)]], ["product_tmpl_id", "display_name"]], { context: { active_test: false } });
      if (!v) throw new Error(`No encontré ${r.de} en Odoo`);
      const choca = await call("product.product", "search_count", [[["default_code", "=", String(r.a)]]], { context: { active_test: false } });
      if (choca) throw new Error(`Ya existe ${r.a} en Odoo`);
      if (!dry) await call("product.template", "write", [[v.product_tmpl_id[0]], { default_code: String(r.a), ...(r.nombre ? { name: String(r.nombre) } : {}) }]);
      const [t] = await call("product.template", "read", [[v.product_tmpl_id[0]], ["default_code", "name"]]);
      return new Response(JSON.stringify({ ok: true, dry_run: dry, antes: v.display_name, ahora: t }, null, 2), { headers: cors });
    }

    // ---- Modo archivar_productos (19-oct-2026): archiva productos creados por error (sin código, sin uso) ----
    // { archivar_productos: [ids product.product], dry_run }. Se niega si el producto tiene código o aparece en
    // ventas, compras, asientos, movimientos de stock o listas de materiales. Archivar es reversible.
    if (Array.isArray(body.archivar_productos)) {
      const dry = body.dry_run !== false; const out: any[] = [];
      for (const id of body.archivar_productos.map(Number)) {
        const [p] = await call("product.product", "read", [[id], ["display_name", "default_code", "product_tmpl_id", "active"]], { context: { active_test: false } });
        if (!p) { out.push({ id, error: "no existe" }); continue; }
        const usos: Record<string, number> = {};
        for (const [m, campo] of [["sale.order.line", "product_id"], ["purchase.order.line", "product_id"], ["account.move.line", "product_id"], ["stock.move", "product_id"], ["mrp.bom.line", "product_id"], ["mrp.bom", "product_id"]]) {
          try { const n = await call(m, "search_count", [[[campo, "=", id], ...(m === "stock.move" ? [["state", "!=", "cancel"]] : [])]], { context: { active_test: false } }); if (n) usos[m] = n; } catch (_) { /* modelo ausente */ }
        }
        if (p.default_code || Object.keys(usos).length) { out.push({ id, nombre: p.display_name, no_se_archiva: p.default_code ? "tiene código" : "tiene uso", usos }); continue; }
        if (!dry && p.active) await call("product.template", "write", [[p.product_tmpl_id[0]], { active: false }]);
        out.push({ id, nombre: p.display_name, archivado: !dry });
      }
      return new Response(JSON.stringify({ ok: true, dry_run: dry, productos: out }, null, 2), { headers: cors });
    }

    // ---- Modo costo_desde_bom: "Calcular costo desde lista de materiales" de Odoo, en orden ----
    // { costo_desde_bom: [codigos], dry_run }
    if (Array.isArray(body.costo_desde_bom)) {
      const dry = body.dry_run !== false; const out: any[] = [];
      for (const cod of body.costo_desde_bom.map(String)) {
        const [v] = await call("product.product", "search_read", [[["default_code", "=", cod]], ["id", "product_tmpl_id", "standard_price"]]);
        if (!v) { out.push({ codigo: cod, error: "no está en Odoo" }); continue; }
        if (!dry) await call("product.product", "button_bom_cost", [[v.id]]);
        const [d] = await call("product.product", "read", [[v.id], ["standard_price"]]);
        out.push({ codigo: cod, antes: v.standard_price, ahora: d.standard_price });
      }
      return new Response(JSON.stringify({ ok: true, dry_run: dry, costos: out }, null, 2), { headers: cors });
    }

    // ---- Modo categorias (solo lectura): configuración contable de las categorías de producto ----
    if (body.categorias) {
      const campos = ["id", "complete_name", "property_valuation", "property_cost_method", "property_account_expense_categ_id", "property_account_income_categ_id",
        "property_stock_valuation_account_id", "property_stock_account_production_cost_id",
        // la 19 eliminó las cuentas puente de entrada y salida de la categoría
        ...(await serieOdoo() < 19 ? ["property_stock_account_input_categ_id", "property_stock_account_output_categ_id"] : [])];
      let cats: any[];
      try { cats = await call("product.category", "search_read", [[], campos]); }
      catch { cats = await call("product.category", "search_read", [[], campos.filter((c) => c !== "property_stock_account_production_cost_id")]); }
      for (const c of cats) c.productos = await call("product.template", "search_count", [[["categ_id", "=", c.id]]]);
      return new Response(JSON.stringify({ ok: true, categorias: cats }, null, 2), { headers: cors });
    }

    // ---- Modo fijar_costo: { fijar_costo: {codigo: costo}, dry_run } ----
    // Solo productos de categorías SIN valuación automática (manual_periodic): ahí cambiar el costo no genera asientos.
    if (body.fijar_costo && typeof body.fijar_costo === "object") {
      const dry = body.dry_run !== false; const out: any[] = [];
      for (const [cod, valor] of Object.entries(body.fijar_costo)) {
        const [v] = await call("product.product", "search_read", [[["default_code", "=", cod]], ["id", "standard_price", "categ_id"]]);
        if (!v) { out.push({ codigo: cod, error: "no está en Odoo" }); continue; }
        const [c] = await call("product.category", "read", [[v.categ_id[0]], ["property_valuation"]]);
        if (c.property_valuation !== "manual_periodic") { out.push({ codigo: cod, error: `categoría ${v.categ_id[1]} con valuación automática: no se toca` }); continue; }
        if (!dry) await call("product.product", "write", [[v.id], { standard_price: Number(valor) }]);
        const [d] = await call("product.product", "read", [[v.id], ["standard_price"]]);
        out.push({ codigo: cod, categoria: v.categ_id[1], antes: v.standard_price, ahora: d.standard_price });
      }
      return new Response(JSON.stringify({ ok: out.every((o) => !o.error), dry_run: dry, costos: out }, null, 2), { headers: cors });
    }

    // ---- Modo vincular_nc: marca a qué factura de proveedor corrige una NC cargada suelta ----
    // { vincular_nc: { nc: "NC-A 00002-00000369", factura: "FA-A 00002-00007607" }, dry_run }
    // Solo escribe reversed_entry_id en la NC: no toca importes, asientos, stock ni el pedido de compra.
    if (body.vincular_nc && typeof body.vincular_nc === "object") {
      const dry = body.dry_run !== false;
      const { nc, factura } = body.vincular_nc as { nc: string; factura: string };
      const campos = ["id", "name", "move_type", "state", "partner_id", "invoice_date", "amount_untaxed", "reversed_entry_id"];
      const [n] = await call("account.move", "search_read", [[["name", "=", String(nc)]], campos]);
      const [f] = await call("account.move", "search_read", [[["name", "=", String(factura)]], campos]);
      if (!n || !f) throw new Error(`No encontré ${!n ? nc : factura}`);
      if (n.move_type !== "in_refund" || f.move_type !== "in_invoice") throw new Error("La NC tiene que ser NC de proveedor y la factura, factura de proveedor");
      if (n.partner_id?.[0] !== f.partner_id?.[0]) throw new Error("La NC y la factura son de proveedores distintos");
      if (n.reversed_entry_id && n.reversed_entry_id[0] !== f.id) throw new Error(`La NC ya está vinculada a ${n.reversed_entry_id[1]}`);
      if (!dry) await call("account.move", "write", [[n.id], { reversed_entry_id: f.id }]);
      const [d] = await call("account.move", "read", [[n.id], campos]);
      return new Response(JSON.stringify({ ok: true, dry_run: dry, factura: f, nc_antes: n, nc_ahora: d }, null, 2), { headers: cors });
    }

    // ---- Modo flete_config (solo lectura): cómo está armado el costo en destino ----
    // Productos marcados como costo en destino + cómo reparte cada línea de los costos en destino ya hechos.
    if (body.flete_config) {
      const prods = await call("product.product", "search_read", [[["landed_cost_ok", "=", true]], ["id", "default_code", "name", "split_method_landed_cost", "property_account_expense_id", "categ_id", "type"]], { context: { active_test: false } });
      const lineas = await call("stock.landed.cost.lines", "search_read", [[["cost_id.company_id", "=", 2]], ["cost_id", "product_id", "split_method", "price_unit", "account_id"]]);
      const resumen: Record<string, number> = {};
      for (const l of lineas) { const k = `${l.product_id?.[1]} | ${l.split_method}`; resumen[k] = (resumen[k] || 0) + 1; }
      return new Response(JSON.stringify({ ok: true, productos: prods, lineas_por_metodo: resumen }, null, 2), { headers: cors });
    }

    // ---- Modo metodo_flete: método de reparto de los productos de costo en destino ----
    // { metodo_flete: { codigos: ["GP01","GP03"], metodo: "by_current_cost_price" }, dry_run }
    // Solo escribe split_method_landed_cost (vale para los costos en destino NUEVOS; los validados no cambian).
    if (body.metodo_flete && typeof body.metodo_flete === "object") {
      const dry = body.dry_run !== false;
      const { codigos, metodo } = body.metodo_flete as { codigos: string[]; metodo: string };
      if (!["equal", "by_quantity", "by_current_cost_price", "by_weight", "by_volume"].includes(metodo)) throw new Error(`Método no válido: ${metodo}`);
      const out: any[] = [];
      for (const cod of (codigos || []).map(String)) {
        const [v] = await call("product.product", "search_read", [[["default_code", "=", cod], ["landed_cost_ok", "=", true]], ["id", "product_tmpl_id", "name", "split_method_landed_cost"]], { context: { active_test: false } });
        if (!v) { out.push({ codigo: cod, error: "no es un producto de costo en destino" }); continue; }
        if (!dry) await call("product.template", "write", [[v.product_tmpl_id[0]], { split_method_landed_cost: metodo }]);
        const [d] = await call("product.product", "read", [[v.id], ["split_method_landed_cost"]]);
        out.push({ codigo: cod, nombre: v.name, antes: v.split_method_landed_cost, ahora: d.split_method_landed_cost });
      }
      return new Response(JSON.stringify({ ok: out.every((o) => !o.error), dry_run: dry, productos: out }, null, 2), { headers: cors });
    }

    // ---- Modo revaluar_costo: lleva el costo de un producto con stock al valor indicado ----
    // { revaluar_costo: { codigo: costo_unitario_en_pesos }, dry_run }
    // Usa el asistente nativo de revaluación (contrapartida 923 Stock intermedio (entrada), diario 40),
    // igual que la jojoba el 18-09. En ensayo crea el asistente, lee el resultado y NO lo valida.
    if (body.revaluar_costo && typeof body.revaluar_costo === "object") {
      if (await serieOdoo() >= 19) return new Response(JSON.stringify({ ok: false,
        error: "Odoo 19 eliminó el asistente de revaluación (stock.valuation.layer.revaluation) y el valor por producto (value_svl). La revaluación manual ahora se hace desde Inventario › Informes › Valoración de stock. Avisame y lo hacemos juntos." }, null, 2), { headers: cors, status: 400 });
      const dry = body.dry_run !== false; const out: any[] = [];
      for (const [cod, valor] of Object.entries(body.revaluar_costo)) {
        const [v] = await call("product.product", "search_read", [[["default_code", "=", cod]], ["id", "name", "qty_available", "value_svl", "standard_price", "categ_id"]]);
        if (!v) { out.push({ codigo: cod, error: "no está en Odoo" }); continue; }
        if (!(v.qty_available > 0)) { out.push({ codigo: cod, error: "sin stock: no hay nada que revaluar" }); continue; }
        const added = Math.round((v.qty_available * Number(valor) - v.value_svl) * 100) / 100;
        const wid = await call("stock.valuation.layer.revaluation", "create", [{
          product_id: v.id, added_value: added, company_id: 2, account_id: 923, account_journal_id: 40,
          reason: `Costo inicial (inventario de marzo cargado en $0): ${Number(valor).toFixed(2)}/unidad según precio en USD de Core` }]);
        const [w] = await call("stock.valuation.layer.revaluation", "read", [[wid], ["current_value_svl", "current_quantity_svl", "added_value", "new_value", "new_value_by_qty", "account_id", "account_journal_id"]]);
        if (!dry) await call("stock.valuation.layer.revaluation", "action_validate_revaluation", [[wid]]);
        const [d] = await call("product.product", "read", [[v.id], ["standard_price", "value_svl"]]);
        out.push({ codigo: cod, nombre: v.name, stock: v.qty_available, costo_antes: v.standard_price, valor_antes: v.value_svl, asistente: w, costo_ahora: d.standard_price, valor_ahora: d.value_svl });
      }
      return new Response(JSON.stringify({ ok: out.every((o) => !o.error), dry_run: dry, revaluaciones: out }, null, 2), { headers: cors });
    }

    // ---- Modo cambiar_componente: en UNA orden de fabricación no terminada, cambia un componente por otro ----
    // { cambiar_componente: { orden: "WH/MO/xxxxx", de: "cod", a: "cod" }, dry_run }
    if (body.cambiar_componente) {
      const r = body.cambiar_componente; const dry = body.dry_run !== false;
      const [mo] = await call("mrp.production", "search_read", [[["name", "=", String(r.orden)]], ["id", "state", "product_id", "move_raw_ids"]]);
      if (!mo) throw new Error(`No encontré la orden ${r.orden}`);
      if (["done", "cancel"].includes(mo.state)) throw new Error(`La orden está ${mo.state}: no se toca`);
      const buscar = async (cod: string) => (await call("product.product", "search_read", [[["default_code", "=", cod]], ["id", "uom_id"]]))[0];
      const de = await buscar(String(r.de)), a = await buscar(String(r.a));
      if (!de || !a) throw new Error("No encontré alguno de los productos");
      const movs = await call("stock.move", "read", [mo.move_raw_ids, ["id", "product_id", "product_uom_qty", "quantity", "state", "product_uom"]]);
      const m = movs.find((x: any) => x.product_id[0] === de.id);
      if (!m) throw new Error(`La orden no usa ${r.de}`);
      if (m.quantity) throw new Error(`El componente ya tiene ${m.quantity} reservado/consumido: revisar a mano`);
      const plan = { orden: r.orden, estado: mo.state, cambia: `${r.de} → ${r.a}`, cantidad: m.product_uom_qty, unidad: m.product_uom[1] };
      if (dry) return new Response(JSON.stringify({ ok: true, dry_run: true, plan }, null, 2), { headers: cors });
      await call("mrp.production", "write", [[mo.id], { move_raw_ids: [[1, m.id, { product_id: a.id, product_uom: a.uom_id[0] }]] }]);
      try { await call("mrp.production", "action_assign", [[mo.id]]); } catch (_e) { /* si no hay stock queda sin reservar */ }
      const despues = await call("stock.move", "read", [(await call("mrp.production", "read", [[mo.id], ["move_raw_ids"]]))[0].move_raw_ids, ["product_id", "product_uom_qty", "quantity", "state"]]);
      const [mo2] = await call("mrp.production", "read", [[mo.id], ["state", "components_availability"]]);
      return new Response(JSON.stringify({ ok: true, dry_run: false, plan, orden: mo2, componentes: despues.map((x: any) => ({ producto: x.product_id[1], pedido: x.product_uom_qty, reservado: x.quantity, estado: x.state })) }, null, 2), { headers: cors });
    }

    // ---- Modo conteo (solo lectura): quants con cantidad contada cargada (Inventario físico) ----
    if (body.conteo) {
      const qs = await call("stock.quant", "search_read", [[["inventory_quantity_set", "=", true], ["company_id", "=", 2]],
        ["id", "product_id", "location_id", "lot_id", "quantity", "inventory_quantity", "inventory_diff_quantity", "inventory_date", "user_id", "write_date"]], { order: "product_id" });
      const pids = [...new Set(qs.map((q: any) => q.product_id[0]))];
      const prods = pids.length ? await call("product.product", "read", [pids, ["default_code", "standard_price", "uom_id"]], { context: { active_test: false } }) : [];
      for (const q of qs) { const p = prods.find((x: any) => x.id === q.product_id[0]); q.codigo = p?.default_code; q.costo = p?.standard_price; q.unidad = p?.uom_id?.[1]; }
      return new Response(JSON.stringify({ ok: true, quants: qs }, null, 2), { headers: cors });
    }

    // ---- Modo ajuste_inventario: { ajuste_inventario: {codigo: cantidad_final}, dry_run } ----
    // Productos con lote: faltante = se descuenta de los lotes más viejos primero; sobrante = se suma al lote más nuevo.
    // Se aplica como ajuste de inventario de Odoo (stock.quant.action_apply_inventory).
    if (body.ajuste_inventario && typeof body.ajuste_inventario === "object") {
      const dry = body.dry_run !== false; const out: any[] = [];
      const r4 = (x: number) => Math.round(x * 10000) / 10000;
      for (const [cod, finalQ] of Object.entries(body.ajuste_inventario)) {
        const [p] = await call("product.product", "search_read", [[["default_code", "=", cod]], ["id", "tracking", "uom_id", "standard_price"]]);
        if (!p) { out.push({ codigo: cod, error: "no está en Odoo" }); continue; }
        const qs = await call("stock.quant", "search_read", [[["product_id", "=", p.id], ["location_id.usage", "=", "internal"], ["company_id", "=", 2], ["quantity", "!=", 0]],
          ["id", "location_id", "lot_id", "quantity", "in_date"]], { order: "in_date asc, id asc" });
        const total = r4(qs.reduce((a: number, q: any) => a + q.quantity, 0));
        const dif = r4(Number(finalQ) - total);
        const mov: { qid: number; lote: string; ubic: string; antes: number; despues: number }[] = [];
        if (dif < 0) { let falta = -dif;
          for (const q of qs) { if (falta <= 1e-9) break; if (q.quantity <= 0) continue; const saca = Math.min(q.quantity, falta);
            mov.push({ qid: q.id, lote: q.lot_id?.[1] || "-", ubic: q.location_id[1], antes: q.quantity, despues: r4(q.quantity - saca) }); falta = r4(falta - saca); }
          if (falta > 1e-9) { out.push({ codigo: cod, error: `no alcanza el stock por lote (faltan ${falta})` }); continue; }
        } else if (dif > 0) { const q = qs[qs.length - 1];
          if (!q) { out.push({ codigo: cod, error: "sin lote con stock donde sumar: hacerlo a mano" }); continue; }
          mov.push({ qid: q.id, lote: q.lot_id?.[1] || "-", ubic: q.location_id[1], antes: q.quantity, despues: r4(q.quantity + dif) }); }
        const fila: any = { codigo: cod, unidad: p.uom_id[1], stock_odoo: total, final: Number(finalQ), diferencia: dif, valor_dif: Math.round(dif * p.standard_price),
          lotes: qs.map((q: any) => `${q.lot_id?.[1] || "-"} (${q.location_id[1]}): ${q.quantity}`), cambios: mov.map((m) => `lote ${m.lote}: ${m.antes} → ${m.despues}`) };
        if (!dry) {
          for (const m of mov) { await call("stock.quant", "write", [[m.qid], { inventory_quantity: m.despues }]); await call("stock.quant", "action_apply_inventory", [[m.qid]]); }
          const [pp] = await call("product.product", "read", [[p.id], ["qty_available"]]); fila.stock_despues = pp.qty_available;
        }
        out.push(fila);
      }
      return new Response(JSON.stringify({ ok: out.every((o) => !o.error), dry_run: dry, ajustes: out }, null, 2), { headers: cors });
    }

    // ---- Modo producciones (solo lectura): órdenes de fabricación de unos códigos con lo consumido ----
    if (Array.isArray(body.producciones)) {
      const vars = await call("product.product", "search_read", [[["default_code", "in", body.producciones.map(String)]], ["id"]], { context: { active_test: false } });
      const ids = vars.map((v: any) => v.id);
      const ops = ids.length ? await call("mrp.production", "search_read",
        [[["product_id", "in", ids]], ["name", "origin", "product_id", "product_qty", "qty_produced", "state", "date_start", "bom_id", "move_raw_ids"]],
        { order: "date_start desc", limit: Number(body.limite) || 12 }) : [];
      for (const o of ops) {
        const mv = o.move_raw_ids.length ? await call("stock.move", "read", [o.move_raw_ids, ["product_id", "product_uom_qty", "quantity", "product_uom"]]) : [];
        o.consumos = mv.map((m: any) => ({ producto: m.product_id[1], previsto: m.product_uom_qty, real: m.quantity, unidad: m.product_uom?.[1] }));
        delete o.move_raw_ids;
      }
      return new Response(JSON.stringify({ ok: true, ordenes: ops }, null, 2), { headers: cors });
    }

    // ---- Modo inspeccionar (solo lectura) ----
    if (Array.isArray(body.inspeccionar) && body.inspeccionar.length) {
      const codes = body.inspeccionar.map(String);
      const vars = await call("product.product", "search_read",
        [[["default_code", "in", codes]], ["id", "default_code", "active", "product_tmpl_id", "lst_price", "price_extra", "display_name", "qty_available", "standard_price", "value_svl"]],
        { context: { active_test: false } });
      const tmplIds = [...new Set(vars.map((v: any) => v.product_tmpl_id[0]))];
      const tmpls = tmplIds.length ? await call("product.template", "read",
        [tmplIds, ["id", "name", "active", "list_price", "default_code", "categ_id", "sale_ok", "product_variant_count"]],
        { context: { active_test: false } }) : [];
      const varIds = vars.map((v: any) => v.id);
      const reglas = varIds.length ? await call("product.pricelist.item", "search_read",
        [["|", ["product_id", "in", varIds], ["product_tmpl_id", "in", tmplIds]],
         ["pricelist_id", "product_id", "product_tmpl_id", "fixed_price", "compute_price", "applied_on", "min_quantity"]],
        { context: { active_test: false } }) : [];
      return new Response(JSON.stringify({ ok: true, variantes: vars, templates: tmpls, reglas_tarifa: reglas }, null, 2), { headers: cors });
    }

    // ---- Modo lista5: Lista 5 Tienda Online (56) = CEIL(L1*1,2,100) * (1 - promo TN) ----
    if (body.lista5 === true) {
      const dry = body.dry_run !== false;
      const h = { apikey: SRK, Authorization: `Bearer ${SRK}` };
      const cv = await (await fetch(`${SB_URL}/rest/v1/canales_venta?select=id,factor_lista,redondeo&nombre=eq.Tienda%20Nube`, { headers: h })).json();
      if (!cv.length) throw new Error("No encontre el canal Tienda Nube en Core");
      const factor = Number(cv[0].factor_lista), red = Number(cv[0].redondeo) || 100, canalId = cv[0].id;
      const l1rows = await (await fetch(`${SB_URL}/rest/v1/items_lista_precio?select=codigo_vendible,precio_iva_incl,listas_precios!inner(tipo_lista,estado)&listas_precios.tipo_lista=eq.publico&listas_precios.estado=eq.vigente`, { headers: h })).json();
      const promos = await (await fetch(`${SB_URL}/rest/v1/canal_descuento_sku?select=codigo_sku,descuento_promoc_pct&canal_id=eq.${canalId}`, { headers: h })).json();
      const pct: Record<string, number> = {}; for (const p of promos) pct[p.codigo_sku] = Number(p.descuento_promoc_pct) || 0;
      const objetivo: Record<string, number> = {};
      for (const r of l1rows) if (r.precio_iva_incl != null) {
        const lista = Math.ceil(Number(r.precio_iva_incl) * factor / red) * red;
        objetivo[r.codigo_vendible] = Math.round(lista * (1 - (pct[r.codigo_vendible] || 0) / 100) * 100) / 100;
      }
      const reglas = await call("product.pricelist.item", "search_read",
        [[["pricelist_id", "=", LISTA_ONLINE], ["applied_on", "=", "1_product"]], ["id", "product_tmpl_id", "fixed_price"]]);
      const tmplIds = [...new Set(reglas.map((x: any) => x.product_tmpl_id[0]))];
      const tmpls = tmplIds.length ? await call("product.template", "read", [tmplIds, ["id", "default_code"]], { context: { active_test: false } }) : [];
      const codPorTmpl: Record<number, string> = {}; for (const t of tmpls) codPorTmpl[t.id] = String(t.default_code || "");
      const plan: any[] = []; const sinCore: string[] = [];
      for (const it of reglas) {
        const cod = codPorTmpl[it.product_tmpl_id[0]];
        const obj = objetivo[cod];
        if (obj == null) { sinCore.push(cod || String(it.product_tmpl_id[1])); continue; }
        const cambia = Math.abs(it.fixed_price - obj) > 0.005;
        if (cambia && !dry) await call("product.pricelist.item", "write", [[it.id], { fixed_price: obj }]);
        plan.push({ code: cod, antes: it.fixed_price, objetivo: obj, promo_pct: pct[cod] || 0, accion: cambia ? (dry ? "cambiaria" : "cambiado") : "ya OK" });
      }
      plan.sort((a, b) => a.code.localeCompare(b.code));
      let verif: any = null;
      if (!dry) {
        const r2 = await call("product.pricelist.item", "search_read", [[["pricelist_id", "=", LISTA_ONLINE], ["applied_on", "=", "1_product"]], ["product_tmpl_id", "fixed_price"]]);
        const mal = r2.filter((x: any) => { const o = objetivo[codPorTmpl[x.product_tmpl_id[0]]]; return o != null && Math.abs(x.fixed_price - o) > 0.005; });
        verif = { reglas: r2.length, distintas: mal.length };
      }
      return new Response(JSON.stringify({ ok: true, dry_run: dry, factor, redondeo: red, cambios: plan.filter(p => p.accion !== "ya OK").length, plan, reglas_sin_precio_core: sinCore, verificacion: verif }, null, 2), { headers: cors });
    }

    // ---- Modo combos: { combos: {codigo: precio_con_iva}, dry_run } ----
    // Precio de un combo con variantes = list_price del template + price_extra del valor de atributo.
    // Se pone list_price = el precio mas bajo entre sus variantes y el resto va como recargo.
    if (body.combos && typeof body.combos === "object") {
      const dry = body.dry_run !== false;
      const pedido: Record<string, number> = {};
      for (const [k, v] of Object.entries(body.combos)) pedido[String(k)] = Number(v);
      const vars = await call("product.product", "search_read",
        [[["default_code", "in", Object.keys(pedido)], ["active", "=", true]], ["id", "default_code", "product_tmpl_id", "lst_price", "product_template_attribute_value_ids"]]);
      const porTmpl: Record<number, any[]> = {};
      for (const v of vars) (porTmpl[v.product_tmpl_id[0]] ||= []).push(v);
      const plan: any[] = []; const problemas: string[] = [];
      for (const [tidS, vs] of Object.entries(porTmpl)) {
        const tid = Number(tidS);
        const tmplVars = await call("product.product", "search_read", [[["product_tmpl_id", "=", tid], ["active", "=", true]], ["id", "default_code"]]);
        const faltan = tmplVars.filter((x: any) => pedido[x.default_code] == null).map((x: any) => x.default_code);
        if (faltan.length) { problemas.push(`Template ${tid}: faltan precios para ${faltan.join(",")}`); continue; }
        const base = Math.min(...vs.map((v: any) => pedido[v.default_code]));
        const [t] = await call("product.template", "read", [[tid], ["list_price", "name"]]);
        plan.push({ tmpl_id: tid, nombre: t.name, que: "list_price", antes: t.list_price, ahora: base });
        const extras: { ptav: number; extra: number; code: string }[] = [];
        let ok = true;
        for (const v of vs) {
          const ids = v.product_template_attribute_value_ids || [];
          const extra = Math.round((pedido[v.default_code] - base) * 100) / 100;
          if (ids.length > 1) { problemas.push(`${v.default_code}: tiene ${ids.length} atributos, no se ajusta solo`); ok = false; continue; }
          if (!ids.length) { if (extra !== 0) { problemas.push(`${v.default_code}: sin atributo y necesita recargo ${extra}`); ok = false; } continue; }
          extras.push({ ptav: ids[0], extra, code: v.default_code });
        }
        const ptavs = extras.length ? await call("product.template.attribute.value", "read", [extras.map(e => e.ptav), ["id", "name", "price_extra"]]) : [];
        for (const e of extras) {
          const p = ptavs.find((x: any) => x.id === e.ptav);
          plan.push({ tmpl_id: tid, code: e.code, que: `recargo "${p?.name}"`, antes: p?.price_extra, ahora: e.extra, precio_final: base + e.extra });
        }
        if (!dry && ok) {
          await call("product.template", "write", [[tid], { list_price: base }]);
          for (const e of extras) await call("product.template.attribute.value", "write", [[e.ptav], { price_extra: e.extra }]);
        }
      }
      let verif: any = null;
      if (!dry) {
        const v2 = await call("product.product", "search_read", [[["default_code", "in", Object.keys(pedido)], ["active", "=", true]], ["default_code", "lst_price"]]);
        verif = v2.map((v: any) => ({ code: v.default_code, precio: v.lst_price, objetivo: pedido[v.default_code], ok: Math.abs(v.lst_price - pedido[v.default_code]) < 0.005 }));
      }
      const sinOdoo = Object.keys(pedido).filter(c => !vars.find((v: any) => v.default_code === c));
      return new Response(JSON.stringify({ ok: problemas.length === 0, dry_run: dry, plan, problemas, sin_odoo: sinOdoo, verificacion: verif }, null, 2), { headers: cors });
    }

    // ---- Modo alinear_precios: { alinear_precios: ["10211-AD", ...], dry_run } ----
    if (Array.isArray(body.alinear_precios) && body.alinear_precios.length) {
      const dry = body.dry_run !== false; const acciones: any[] = [];
      await alinearPrecios(body.alinear_precios.map(String), dry, acciones);
      return new Response(JSON.stringify({ ok: !acciones.some(x => x.error), dry_run: dry, acciones }, null, 2), { headers: cors });
    }

    // ---- Modo prolijar ----
    if (body.prolijar === true) {
      const dry = body.dry_run !== false;
      const acciones: any[] = [];
      const TARGETS = ["13312", "10304"];
      await alinearPrecios(TARGETS, dry, acciones);
      const DUPES = ["13310", "13311", "13312"];
      const archivados = await call("product.template", "search_read",
        [[["default_code", "in", DUPES], ["active", "=", false]], ["id", "name", "default_code"]],
        { context: { active_test: false } });
      for (const t of archivados) {
        const nuevo = t.default_code + "-VIEJO";
        if (!dry) await call("product.template", "write", [[t.id], { default_code: nuevo }]);
        acciones.push({ tmpl_id: t.id, nombre: t.name, que: "default_code", antes: t.default_code, ahora: nuevo });
        const reglas = await call("product.pricelist.item", "search_read",
          [[["product_tmpl_id", "=", t.id]], ["id", "pricelist_id", "fixed_price"]], { context: { active_test: false } });
        if (reglas.length) {
          if (!dry) await call("product.pricelist.item", "unlink", [reglas.map((r: any) => r.id)]);
          acciones.push({ tmpl_id: t.id, que: "reglas_borradas", reglas: reglas.map((r: any) => ({ id: r.id, lista: r.pricelist_id[1], fixed: r.fixed_price })) });
        }
      }
      return new Response(JSON.stringify({ ok: true, dry_run: dry, acciones }, null, 2), { headers: cors });
    }

    // ---- Modo default: packs x4 -> list_price + regla Lista 2 (32) ----
    const dry = body.dry_run !== false;
    const r = await fetch(`${SB_URL}/rest/v1/v_lista_publica?tipo=eq.PACK&select=codigo,nombre,prof_base`,
      { headers: { apikey: SRK, Authorization: `Bearer ${SRK}` } });
    if (!r.ok) throw new Error("Core: " + (await r.text()));
    const packs: { codigo: string; nombre: string; prof_base: string | null }[] = await r.json();
    const preciosPacks: Record<string, number> = {};
    for (const p of packs) if (p.prof_base != null) preciosPacks[p.codigo] = Number(p.prof_base);
    const codes = Object.keys(preciosPacks);
    if (!codes.length) throw new Error("Core no devolvio packs con precio");
    const vars = await call("product.product", "search_read",
      [[["default_code", "in", codes], ["active", "=", true]], ["default_code", "product_tmpl_id"]]);
    const tmplIds = [...new Set(vars.map((v: any) => v.product_tmpl_id[0]))];
    const tmpls = tmplIds.length ? await call("product.template", "read", [tmplIds, ["list_price"]]) : [];
    const lpPorTmpl: Record<number, number> = {};
    for (const t of tmpls) lpPorTmpl[t.id] = t.list_price;
    const reglasL2 = tmplIds.length ? await call("product.pricelist.item", "search_read",
      [[["pricelist_id", "=", LISTA_PROF], ["product_tmpl_id", "in", tmplIds], ["applied_on", "=", "1_product"]],
       ["id", "product_tmpl_id", "fixed_price", "min_quantity"]]) : [];
    const reglaPorTmpl: Record<number, any> = {};
    for (const it of reglasL2) {
      const tid = it.product_tmpl_id[0];
      if (!reglaPorTmpl[tid] || (it.min_quantity || 0) < (reglaPorTmpl[tid].min_quantity || 0)) reglaPorTmpl[tid] = it;
    }
    const plan: any[] = [];
    for (const v of vars) {
      const objetivo = preciosPacks[v.default_code];
      const tmplId = v.product_tmpl_id[0];
      const lpAntes = lpPorTmpl[tmplId];
      const lpCambia = Math.abs(lpAntes - objetivo) > 0.005;
      const regla = reglaPorTmpl[tmplId];
      const l2Antes = regla ? regla.fixed_price : null;
      const l2Accion = !regla ? "crear" : (Math.abs(regla.fixed_price - objetivo) > 0.005 ? "actualizar" : "ya OK");
      if (!dry) {
        if (lpCambia) await call("product.template", "write", [[tmplId], { list_price: objetivo }]);
        if (l2Accion === "crear") await call("product.pricelist.item", "create",
          [{ pricelist_id: LISTA_PROF, applied_on: "1_product", product_tmpl_id: tmplId, compute_price: "fixed", fixed_price: objetivo, min_quantity: 0 }]);
        else if (l2Accion === "actualizar") await call("product.pricelist.item", "write", [[regla.id], { fixed_price: objetivo }]);
      }
      plan.push({ code: v.default_code, tmpl_id: tmplId, objetivo, list_price_antes: lpAntes, list_price: lpCambia ? (dry ? "cambiaria" : "cambiado") : "ya OK", l2_antes: l2Antes, l2: l2Accion });
    }
    const sinOdoo = codes.filter((c) => !vars.find((v: any) => v.default_code === c));
    let verif: any = null;
    if (!dry) {
      const t2 = await call("product.template", "read", [tmplIds, ["list_price"]]);
      const r2 = await call("product.pricelist.item", "search_read",
        [[["pricelist_id", "=", LISTA_PROF], ["product_tmpl_id", "in", tmplIds], ["applied_on", "=", "1_product"]], ["product_tmpl_id", "fixed_price"]]);
      verif = vars.map((v: any) => {
        const tid = v.product_tmpl_id[0];
        const lp = t2.find((t: any) => t.id === tid)?.list_price;
        const l2 = r2.filter((x: any) => x.product_tmpl_id[0] === tid).map((x: any) => x.fixed_price);
        const obj = preciosPacks[v.default_code];
        return { code: v.default_code, list_price: lp, l2, ok: Math.abs(lp - obj) < 0.005 && l2.length > 0 && l2.every((x: number) => Math.abs(x - obj) < 0.005) };
      });
    }
    return new Response(JSON.stringify({ ok: true, dry_run: dry, total_core: codes.length, plan, sin_odoo: sinOdoo, verificacion: verif }, null, 2), { headers: cors });
  } catch (e) { return new Response(JSON.stringify({ ok: false, error: String((e as Error).message || e) }), { headers: cors, status: 200 }); }
});
