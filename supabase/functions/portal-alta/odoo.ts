const SB = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const PUB = "sb_publishable_I2b_s6jYVI1Cas3vGHLvbQ_OWXkU0vB";
const OD = Deno.env.get("ODOO_URL")!.replace(/\/+$/, "");
const DB = Deno.env.get("ODOO_DB")!;
const LOGIN = Deno.env.get("ODOO_LOGIN")!;
const KEY = Deno.env.get("ODOO_KEY")!;
const COMPANY = 2;
const APPROVERS = ["contacto@rosaint.com.ar", "rosaint.ar@gmail.com"];
export async function admin(req: Request) {
  const a = req.headers.get("authorization") || "";
  if (SERVICE && a === "Bearer " + SERVICE) return "sistema";
  if (!a.startsWith("Bearer ")) throw new Error("AUTH");
  const r = await fetch(SB + "/auth/v1/user", {
    headers: { apikey: PUB, Authorization: a },
  });
  if (!r.ok) throw new Error("AUTH");
  const u = await r.json();
  if (
    !u.email_confirmed_at ||
    !APPROVERS.includes(String(u.email).toLowerCase())
  )
    throw new Error("FORBIDDEN");
  return u.email;
}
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

let uid: number;
export async function serviceUserId() { uid ||= await rpc('common','authenticate',[DB,LOGIN,KEY,{}]);if(!uid)throw Error('No se pudo autenticar la integración.');return uid; }
async function rpc(service: string, method: string, args: unknown[]) {
  const r = await fetch(OD + "/jsonrpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "call",
      params: { service, method, args },
      id: crypto.randomUUID(),
    }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json();
  if (!r.ok || j.error) {
    const error=new Error(String(j.error?.data?.message || "Odoo no respondió"));
    const kind=String(j.error?.data?.name||'');
    // Exception class only; never attach RPC arguments, credentials or traceback.
    if(/^[A-Za-z_][A-Za-z0-9_.]{0,120}$/.test(kind))Object.assign(error,{odooErrorType:kind});
    // Retain only the recognized constraint category, never traceback data.
    const frames=Array.from(String(j.error?.data?.debug||'').matchAll(/^\s*File "[^"\r\n]+", line \d+, in ([A-Za-z_][A-Za-z0-9_]*)\s*$/gm),m=>m[1]);
    if(frames.includes('_check_login'))Object.assign(error,{odooLoginConflict:true});
    throw error;
  }
  return j.result;
}
async function kwRaw(
  model: string,
  method: string,
  args: unknown[],
  kwargs: Record<string, unknown> = {},
) {
  uid ||= await rpc("common", "authenticate", [DB, LOGIN, KEY, {}]);
  if (!uid) throw new Error("No se pudo conectar con Odoo");
  return rpc("object", "execute_kw", [
    DB,
    uid,
    KEY,
    model,
    method,
    args,
    {
      ...kwargs,
      context: {
        ...((kwargs.context as object) || {}),
        allowed_company_ids: [COMPANY],
        company_id: COMPANY,
      },
    },
  ]);
}
// Login uniqueness is database-wide. Search only this login, using the service
// user's existing companies, including archived access within that scope.
export async function lookupLogin(login:string) {
 const id=await serviceUserId();
 const [service]=await kw('res.users','read',[[id]],{fields:['company_ids']});
 const companies=Array.isArray(service?.company_ids)&&service.company_ids.length?service.company_ids:[COMPANY];
 return rpc('object','execute_kw',[DB,id,KEY,'res.users','search_read',[[['login','=ilike',login]]],{
  fields:['id','name','login','partner_id','active','share','company_id','company_ids'],limit:10,
  context:{active_test:false,allowed_company_ids:companies,company_id:COMPANY},
 }]);
}
export async function diagnostic() {
  const result: Record<string, unknown> = { odoo_url: OD, company_id: COMPANY };
  for (const [name, model, args, fields] of [
    [
      "company",
      "res.company",
      [[["id", "=", COMPANY]]],
      ["id", "name", "partner_id"],
    ],
    ["websites", "website", [[]], ["id", "name", "domain", "company_id"]],
    [
      "lists",
      "product.pricelist",
      [[]],
      ["id", "name", "company_id", "active"],
    ],
    ["country", "res.country", [[["code", "=", "AR"]]], ["id", "name"]],
    [
      "portal_group",
      "ir.model.data",
      [
        [
          ["module", "=", "base"],
          ["name", "=", "group_portal"],
        ],
      ],
      ["res_id"],
    ],
    [
      "commercials",
      "res.users",
      [
        [
          ["share", "=", false],
          ["active", "=", true],
        ],
      ],
      ["id", "name", "company_ids"],
    ],
    [
      "id_types",
      "l10n_latam.identification.type",
      [[["name", "ilike", "CUIT"]]],
      ["id", "name"],
    ],
    [
      "fiscal_types",
      "l10n_ar.afip.responsibility.type",
      [[]],
      ["id", "name", "code"],
    ],
  ] as any[]) {
    try {
      result[name] = await kw(model, "search_read", args, {
        fields,
        limit: 100,
      });
    } catch (e) {
      result[name] = { error: String(e.message) };
    }
  }
  result.partner_fields = Object.keys(
    await kw("res.partner", "fields_get", [], { attributes: ["type"] }),
  ).filter((k) => /pricelist|fantasia|rubro|category|padron/.test(k));
  result.provincias = await kw(
    "res.country.state",
    "search_read",
    [[["country_id", "=", 10]]],
    { fields: ["id", "name"], order: "name" },
  );
  result.portal_scope = await kw("ir.config_parameter", "get_param", [
    "auth_signup.invitation_scope",
  ]);
  result.typography_views = await kw('ir.ui.view','search_read',[[['key','in',['web.login_layout','rosaint.portal_login_alta','website.rosaint_portal_alta','rosaint.portal_access_type']]]],{fields:['id','key','arch_db','write_date'],limit:10});
  return result;
}
export { SB, SERVICE, PUB, OD, COMPANY };

// Todo pasa por el puente de nombres de Odoo 19 (en la 18 no hace nada)
export const kw: ExecOdoo = (model, method, args, kwargs = {}) => exec19(kwRaw, model, method, args, kwargs);
