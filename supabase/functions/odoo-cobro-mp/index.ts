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
    // Modo PAGO A PROVEEDOR (18-dic-2026): transferencia de Mercado Pago que paga UNA factura de compra.
    // Body { pago_proveedor: "FA-A 00006-00029766", proveedor: 722, fecha, importe, memo?, mp_id?, dif_cuenta?, dif_texto? }.
    // Asistente account.payment.register en PESOS, diario 42, método 22 (Manual), como los demás pagos a proveedores.
    // Factura en USD (Quetzal): Odoo cancela los USD a la cotización de la fecha (tiene que estar cargada); si los pesos
    // pagados difieren del saldo convertido (redondeo del proveedor), la diferencia va a dif_cuenta (código) con dif_texto
    // y la factura queda cerrada. Guardas: factura de compra validada del proveedor indicado; importe <= saldo (pesos) o
    // diferencia <= $50 (USD); no existe ya un pago igual (diario 42 + fecha + importe + proveedor). Ensayo por defecto:
    // arma el asistente y devuelve la diferencia que calcula Odoo, sin crear el pago.
    if ((b as any).pago_proveedor) {
      const x = b as any;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(x.fecha) || !(x.importe > 0) || !(x.proveedor > 0)) throw new Error("fecha AAAA-MM-DD, importe > 0 y proveedor (id)");
      const fs1 = await call("account.move", "search_read", [[["name", "=", x.pago_proveedor], ["partner_id", "child_of", x.proveedor], ["move_type", "=", "in_invoice"], ["state", "=", "posted"], ["company_id", "=", 2]]],
        { fields: [...F, "currency_id", "amount_residual_signed"] });
      if (fs1.length !== 1) throw new Error(`no encuentro una sola factura de compra validada «${x.pago_proveedor}» de ese proveedor`);
      const fa = fs1[0];
      const usd = fa.currency_id[0] !== 18;
      log.push({ factura: fa });
      if (fa.amount_residual <= 0) throw new Error("la factura ya está pagada");
      if (!usd && x.importe > fa.amount_residual + 0.005) throw new Error(`el importe ${x.importe} supera el saldo ${fa.amount_residual}`);
      const dup = await call("account.payment", "search_read", [[["journal_id", "=", DIARIO_MP], ["date", "=", x.fecha], ["amount", "=", x.importe],
        ["partner_id", "=", fa.commercial_partner_id[0]], ["payment_type", "=", "outbound"]]], { fields: ["name"] });
      if (dup.length) throw new Error("ya hay un pago igual en el diario Mercado Pago: " + dup.map((d: any) => d.name).join(", "));
      const ctx = { active_model: "account.move", active_ids: [fa.id] };
      const val: Record<string, unknown> = { payment_date: x.fecha, journal_id: DIARIO_MP, payment_method_line_id: 22, currency_id: 18, amount: x.importe,
        communication: x.memo || fa.name };
      const w0 = await call("account.payment.register", "create", [val], { context: ctx });
      const [wz] = await call("account.payment.register", "read", [[w0], ["amount", "currency_id", "payment_difference", "source_amount", "source_currency_id"]], { context: ctx });
      log.push({ asistente: wz });
      const dif = Math.round((wz.payment_difference || 0) * 100) / 100;
      if (usd && Math.abs(dif) > 50) throw new Error(`la diferencia contra el saldo convertido es ${dif}: revisar la cotización de la fecha`);
      if (dif !== 0 && usd) {
        if (!x.dif_cuenta) throw new Error(`hay diferencia de ${dif}: indicar dif_cuenta y dif_texto`);
        const ac = await call("account.account", "search_read", [[["code", "=", x.dif_cuenta]]], { fields: ["id", "name"] });
        if (ac.length !== 1) throw new Error("no encuentro la cuenta " + x.dif_cuenta);
        Object.assign(val, { payment_difference_handling: "reconcile", writeoff_account_id: ac[0].id, writeoff_label: x.dif_texto || "Diferencia de redondeo" });
        log.push({ diferencia: dif, a_cuenta: ac[0].name });
      }
      if (ensayo) return new Response(JSON.stringify({ ok: true, log }), { headers: H });
      const w = await call("account.payment.register", "create", [val], { context: ctx });
      await call("account.payment.register", "action_create_payments", [[w]], { context: ctx });
      const [fa2] = await call("account.move", "read", [[fa.id]], { fields: F });
      const pagos = await call("account.payment", "search_read", [[["journal_id", "=", DIARIO_MP], ["date", "=", x.fecha], ["amount", "=", x.importe],
        ["partner_id", "=", fa.commercial_partner_id[0]], ["payment_type", "=", "outbound"]]], { fields: ["id", "name", "date", "amount", "state", "memo", "reconciled_bill_ids"] });
      if (x.mp_id && pagos[0]) await call("account.payment", "message_post", [[pagos[0].id]], { body: `Transferencia verificada en Mercado Pago (${x.mp_id}).`, message_type: "comment", subtype_xmlid: "mail.mt_note" });
      log.push({ factura_final: fa2, pago: pagos });
      return new Response(JSON.stringify({ ok: true, log }), { headers: H });
    }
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
