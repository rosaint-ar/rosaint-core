import "jsr:@supabase/functions-js/edge-runtime.d.ts";
// ====== odoo-cobro-mp (9-dic-2026) — asienta UN cobro de Mercado Pago contra UNA factura de venta ======
// Body: { factura: "FA-A 00004-00000181", fecha: "2026-12-09", importe: 395420, mp_id?: "194232424188", dry_run? }
// Mismo esquema de siempre: asistente account.payment.register, diario Mercado Pago (42), fecha del movimiento real.
// Guardas: factura de venta validada de la compañía 2; importe > 0 y <= saldo; no existe ya un cobro en el diario 42
// con esa fecha, ese importe y ese cliente. Ensayo por defecto (dry_run !== false).
const ODOO_URL = Deno.env.get("ODOO_URL")!;
const ODOO_DB = Deno.env.get("ODOO_DB")!;
const ODOO_LOGIN = Deno.env.get("ODOO_LOGIN")!;
const ODOO_KEY = Deno.env.get("ODOO_KEY")!;
const CTX = { lang: "es_ES", allowed_company_ids: [2] };
const DIARIO_MP = 42;

async function rpc(service: string, method: string, args: unknown[]): Promise<any> {
  let res: Response | null = null, texto = "";
  for (let i = 0; i < 4; i++) {
    if (i) await new Promise((r) => setTimeout(r, 600 * i));
    res = await fetch(`${ODOO_URL}/jsonrpc`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: { service, method, args }, id: Date.now() }) });
    texto = await res.text();
    if (res.ok && texto.trimStart().startsWith("{")) break;
  }
  if (!texto.trimStart().startsWith("{")) throw new Error(`Odoo no respondió bien (HTTP ${res?.status})`);
  const j = JSON.parse(texto);
  if (j.error) throw new Error("Odoo: " + JSON.stringify(j.error?.data?.message || j.error?.message || j.error));
  return j.result;
}
let _uid: number | null = null;
async function call(model: string, method: string, args: unknown[], kwargs: Record<string, unknown> = {}): Promise<any> {
  if (!_uid) _uid = await rpc("common", "authenticate", [ODOO_DB, ODOO_LOGIN, ODOO_KEY, {}]);
  return await rpc("object", "execute_kw", [ODOO_DB, _uid, ODOO_KEY, model, method, args, { ...kwargs, context: { ...CTX, ...((kwargs.context as any) || {}) } }]);
}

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

const F = ["id", "name", "state", "move_type", "partner_id", "commercial_partner_id", "amount_total", "amount_residual", "payment_state", "company_id"];

Deno.serve(async (req: Request) => {
  const H = { "Content-Type": "application/json" };
  if (!(await _accesoPermitido(req))) return new Response(JSON.stringify({ ok: false, error: "No autorizado" }), { status: 401, headers: H });
  const log: any[] = [];
  try {
    const b = await req.json() as { factura: string; fecha: string; importe: number; mp_id?: string; dry_run?: boolean; aplicar_pago?: string; a_cuenta?: string };
    const ensayo = b.dry_run !== false;
    log.push({ ensayo, pedido: b });
    // Modo A CUENTA (18-dic-2026): cobro de un pedido todavía sin facturar (clientes que se facturan a fin de mes, p. ej.
    // José Abatedaga). Body { a_cuenta: "S01772", fecha, importe, mp_id? }. Crea el cobro en el diario 42 para el cliente
    // del pedido, sin factura; al facturar se aplica con aplicar_pago. Guardas: pedido confirmado; importe <= total del
    // pedido; no existe ya un cobro igual (diario 42 + fecha + importe + cliente).
    if (b.a_cuenta) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(b.fecha) || !(b.importe > 0)) throw new Error("fecha AAAA-MM-DD e importe > 0");
      const so = await call("sale.order", "search_read", [[["name", "=", b.a_cuenta], ["company_id", "=", 2], ["state", "=", "sale"]]], { fields: ["id", "name", "partner_id", "amount_total", "invoice_status"] });
      if (so.length !== 1) throw new Error(`no encuentro un pedido confirmado «${b.a_cuenta}»`);
      const [cp] = await call("res.partner", "read", [[so[0].partner_id[0]]], { fields: ["commercial_partner_id"] });
      const cliente = cp.commercial_partner_id[0];
      log.push({ pedido_odoo: so[0], cliente });
      if (b.importe > so[0].amount_total + 0.005) throw new Error(`el importe ${b.importe} supera el total del pedido ${so[0].amount_total}`);
      const dup0 = await call("account.payment", "search_read", [[["journal_id", "=", DIARIO_MP], ["date", "=", b.fecha], ["amount", "=", b.importe],
        ["partner_id", "=", cliente], ["payment_type", "=", "inbound"]]], { fields: ["name"] });
      if (dup0.length) throw new Error("ya hay un cobro igual en el diario Mercado Pago: " + dup0.map((d: any) => d.name).join(", "));
      if (ensayo) return new Response(JSON.stringify({ ok: true, log }), { headers: H });
      const pid = await call("account.payment", "create", [{ payment_type: "inbound", partner_type: "customer", partner_id: cliente, amount: b.importe,
        date: b.fecha, journal_id: DIARIO_MP, memo: `${so[0].name} · a cuenta`, company_id: 2 }]);
      await call("account.payment", "action_post", [[pid]]);
      if (b.mp_id) await call("account.payment", "message_post", [[pid]], { body: `Cobro a cuenta del pedido ${so[0].name}, sin factura todavía. Transferencia verificada en Mercado Pago (movimiento ${b.mp_id}).`, message_type: "comment", subtype_xmlid: "mail.mt_note" });
      log.push({ pago: (await call("account.payment", "read", [[pid]], { fields: ["id", "name", "date", "amount", "state", "memo", "partner_id", "journal_id", "is_reconciled"] }))[0] });
      return new Response(JSON.stringify({ ok: true, log }), { headers: H });
    }
    // Modo APLICAR: un cobro YA cargado y sin aplicar se concilia con la factura. No crea nada.
    if (b.aplicar_pago) {
      const fs0 = await call("account.move", "search_read", [[["name", "=", b.factura], ["move_type", "=", "out_invoice"], ["state", "=", "posted"], ["company_id", "=", 2]]], { fields: F });
      if (fs0.length !== 1) throw new Error(`no encuentro la factura «${b.factura}»`);
      const fa = fs0[0];
      const ps = await call("account.payment", "search_read", [[["name", "=", b.aplicar_pago]]], { fields: ["id", "name", "amount", "partner_id", "is_reconciled", "move_id", "state"] });
      if (ps.length !== 1) throw new Error(`no encuentro el cobro «${b.aplicar_pago}»`);
      const p = ps[0];
      log.push({ factura: fa, pago: p });
      if (p.is_reconciled) throw new Error("el cobro ya está aplicado a una factura");
      if (p.partner_id[0] !== fa.commercial_partner_id[0]) throw new Error("el cobro y la factura son de clientes distintos");
      // un cobro a cuenta puede ser menor que el saldo (pago parcial); nunca mayor
      if (p.amount > fa.amount_residual + 0.005) throw new Error(`el cobro (${p.amount}) supera el saldo (${fa.amount_residual})`);
      if (ensayo) return new Response(JSON.stringify({ ok: true, log }), { headers: H });
      const lin = async (moveId: number) => (await call("account.move.line", "search_read", [[["move_id", "=", moveId], ["account_id.account_type", "=", "asset_receivable"], ["reconciled", "=", false]]], { fields: ["id"] }));
      const lf = await lin(fa.id), lp = await lin(p.move_id[0]);
      if (lf.length !== 1 || lp.length !== 1) throw new Error("no encuentro las líneas a cobrar para conciliar");
      await call("account.move.line", "reconcile", [[lf[0].id, lp[0].id]]);
      log.push({ factura_final: (await call("account.move", "read", [[fa.id]], { fields: F }))[0] });
      return new Response(JSON.stringify({ ok: true, log }), { headers: H });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.fecha) || !(b.importe > 0)) throw new Error("fecha AAAA-MM-DD e importe > 0");
    const fs = await call("account.move", "search_read", [[["name", "=", b.factura], ["move_type", "=", "out_invoice"], ["state", "=", "posted"], ["company_id", "=", 2]]], { fields: F });
    if (fs.length !== 1) throw new Error(`no encuentro una sola factura de venta validada «${b.factura}»`);
    const fa = fs[0];
    log.push({ factura: fa });
    if (b.importe > fa.amount_residual + 0.005) throw new Error(`el importe ${b.importe} supera el saldo ${fa.amount_residual}`);
    const dup = await call("account.payment", "search_read", [[["journal_id", "=", DIARIO_MP], ["date", "=", b.fecha], ["amount", "=", b.importe],
      ["partner_id", "=", fa.commercial_partner_id[0]], ["payment_type", "=", "inbound"]]], { fields: ["name"] });
    if (dup.length) throw new Error("ya hay un cobro igual en el diario Mercado Pago: " + dup.map((d: any) => d.name).join(", "));
    if (ensayo) return new Response(JSON.stringify({ ok: true, log }), { headers: H });

    const ctx = { active_model: "account.move", active_ids: [fa.id] };
    const w = await call("account.payment.register", "create", [{ payment_date: b.fecha, journal_id: DIARIO_MP, amount: b.importe }], { context: ctx });
    await call("account.payment.register", "action_create_payments", [[w]], { context: ctx });
    const [fa2] = await call("account.move", "read", [[fa.id]], { fields: F });
    const pagos = await call("account.payment", "search_read", [[["journal_id", "=", DIARIO_MP], ["date", "=", b.fecha], ["amount", "=", b.importe],
      ["partner_id", "=", fa.commercial_partner_id[0]]]], { fields: ["id", "name", "date", "amount", "state", "memo", "partner_id", "reconciled_invoice_ids"] });
    log.push({ factura_final: fa2, pago: pagos });
    if (b.mp_id && pagos[0]) {
      await call("account.payment", "message_post", [[pagos[0].id]], { body: `Transferencia verificada en Mercado Pago (movimiento ${b.mp_id}).`, message_type: "comment", subtype_xmlid: "mail.mt_note" });
    }
    return new Response(JSON.stringify({ ok: true, log }), { headers: H });
  } catch (e) {
    log.push({ error: String((e as Error).message || e) });
    return new Response(JSON.stringify({ ok: false, log }), { headers: H });
  }
});
