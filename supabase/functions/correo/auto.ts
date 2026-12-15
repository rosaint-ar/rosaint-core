// ====== Orden automático de la casilla (corre en cada pasada del cron correo-reglas) ======
// 1) promociones: lo NUEVO de la Bandeja cuyo remitente no tiene regla, no está en la lista blanca y no es
//    cliente ni proveedor de Odoo, y que trae el link de «darse de baja» → carpeta Promociones (no se borra).
//    Queda anotado en correo_promos para la tarjeta «Promociones nuevas» (Papelera siempre / No es publicidad).
// 2) separarImpuestos: lo que cae en «Impuestos y organismos» se lee y va a Velázquez o a RST Cosmetics
//    según el CUIT o el nombre que trae el correo.
import { pareceFactura } from "./facturas.ts";
type Rec = Record<string, unknown>;
type Puente = (b: Rec) => Promise<Rec>;
type Db = (ruta: string, init?: RequestInit) => Promise<Response>;

export const CARPETA_PROMOS = "INBOX.Promociones";
export const CARPETA_IMPUESTOS = "INBOX.Impuestos y organismos";
const IMP_VELAZQUEZ = CARPETA_IMPUESTOS + ".Velázquez";
const IMP_RST = CARPETA_IMPUESTOS + ".RST Cosmetics";

async function estado(db: Db, clave: string): Promise<Rec | null> {
  const r = await (await db(`correo_estado?select=valor&clave=eq.${encodeURIComponent(clave)}`)).json();
  return r[0]?.valor ?? null;
}
async function guardarEstado(db: Db, clave: string, valor: Rec) {
  await db("correo_estado?on_conflict=clave", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ clave, valor, actualizado: new Date().toISOString() }) });
}
function coincide(email: string, patron: string) {
  email = email.toLowerCase();
  if (patron.startsWith("*@")) return (email.split("@")[1] || "") === patron.slice(2);
  if (patron[0] !== "@") return email === patron;
  const d = email.split("@")[1] || "", dom = patron.slice(1);
  return d === dom || d.endsWith("." + dom);
}
const PUBLICOS = new Set(["gmail.com", "hotmail.com", "outlook.com", "yahoo.com", "yahoo.com.ar", "live.com", "icloud.com", "hotmail.com.ar", "live.com.ar", "outlook.com.ar"]);
function dominioBase(d: string) { const p = d.split("."); if (p.length <= 2) return d; const dos = p.slice(-2).join("."); return /^(com|gov|gob|org|net|edu)\.[a-z]{2}$/.test(dos) ? p.slice(-3).join(".") : dos; }

// ¿es alguien con quien trabajamos? (cliente, proveedor o persona de una empresa en Odoo)
async function conocido(db: Db, email: string): Promise<boolean> {
  const dom = email.split("@")[1] || "";
  const filtro = PUBLICOS.has(dom) ? `email=ilike.${encodeURIComponent(email)}` : `email=ilike.*${encodeURIComponent("@" + dominioBase(dom))}`;
  for (const t of ["cliente_metricas", "odoo_contactos", "proveedores"]) {
    const r = await (await db(`${t}?select=email&${filtro}&limit=1`)).json();
    if (Array.isArray(r) && r.length) return true;
  }
  return false;
}
const BAJA = /unsubscribe|desuscrib|darte de baja|dar de baja|date de baja|dejar de recibir|cancelar (la |tu )?suscripci|anular (la )?suscripci|opt-?out|preferencias de (correo|e-?mail|comunicaci|suscripci)|manage (your )?preferences|email preferences|no quiero recibir/i;

export async function promociones(puente: Puente, db: Db, opciones: { soloCarpeta?: string; maxLeer?: number } = {}): Promise<Rec> {
  const carpeta = opciones.soloCarpeta || "INBOX";
  const clave = "promos:" + carpeta;
  const e = await estado(db, clave);
  const b = await puente({ accion: "buscar", carpeta, desde_uid: e ? Number(e.ultimo) + 1 : undefined, limite: e ? 300 : 1 });
  if (!b.ok) return { error: String(b.error) };
  const validez = Number(b.uid_validez), siguiente = Number(b.uid_siguiente);
  if (!e || Number(e.validez) !== validez) { await guardarEstado(db, clave, { validez, ultimo: siguiente - 1 }); return { revisados: 0, iniciado: true }; }
  const correos = ((b.correos as Rec[]) || []).sort((x, y) => Number(x.uid) - Number(y.uid));
  if (!correos.length) return { revisados: 0, promos: 0 };
  const reglas: Rec[] = await (await db("correo_reglas?select=patron&activa=eq.true")).json();
  const blanca: Rec[] = await (await db("correo_lista_blanca?select=patron")).json();
  const patrones = [...reglas, ...blanca].map((x) => String(x.patron));
  const cacheConocido = new Map<string, boolean>();
  let ultimo = Number(e.ultimo), leidos = 0, promos = 0;
  const aMover: number[] = [], filas: Rec[] = [];
  for (const m of correos) {
    if (leidos >= (opciones.maxLeer ?? 25)) break;   // el resto, en la próxima pasada
    ultimo = Math.max(ultimo, Number(m.uid));
    const de = String(m.de_email || "").toLowerCase();
    if (!de || /@rosaint\.com\.ar$/.test(de)) continue;
    if (patrones.some((p) => coincide(de, p))) continue;                       // tiene regla o está en la lista blanca
    if (pareceFactura(String(m.asunto || ""), de, !!m.tiene_adjuntos)) continue;
    if (!cacheConocido.has(de)) cacheConocido.set(de, await conocido(db, de));
    if (cacheConocido.get(de)) continue;
    leidos++;
    const l = await puente({ accion: "leer", carpeta, uid: m.uid });
    if (!l.ok) continue;
    const enlaces = ((l.enlaces as Rec[]) || []).map((x) => `${x.texto} ${x.url}`).join(" ");
    const cola = String(l.texto || "").slice(-3000);
    const motivo = BAJA.test(enlaces) ? "link para darse de baja" : BAJA.test(cola) ? "texto para darse de baja" : null;
    if (!motivo) continue;
    aMover.push(Number(m.uid));
    filas.push({ clave: String(m.message_id || "").trim() || `${de}|${m.fecha}|${m.asunto}`, recibido: m.recibido || m.fecha || null,
      de_email: de, de_nombre: m.de_nombre || null, asunto: String(m.asunto || "").slice(0, 300), motivo, _uid: Number(m.uid) });
  }
  if (aMover.length) {
    const r = await puente({ accion: "mover", carpeta, uids: aMover, destino: CARPETA_PROMOS });
    if (!r.ok) return { error: "mover a Promociones: " + r.error };
    // uids nuevos en Promociones (COPYUID: «a:b,c» en el mismo orden que los originales)
    const nuevos: number[] = [];
    for (const p of String(r.uids_nuevos || "").split(",").filter(Boolean)) { const [a, z] = p.split(":").map(Number); for (let i = a; i <= (z || a); i++) nuevos.push(i); }
    const orden = [...aMover].sort((a, z) => a - z);
    for (const f of filas) { const i = orden.indexOf(Number(f._uid)); f.uid = nuevos[i] ?? null; delete f._uid; }
    await db("correo_promos?on_conflict=clave", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" }, body: JSON.stringify(filas) });
    promos = filas.length;
  }
  await guardarEstado(db, clave, { validez, ultimo });
  return { revisados: correos.length, leidos, promos };
}

// La persona decide desde la tarjeta: «papelera» = regla para siempre + lo que haya en Promociones a la Papelera;
// «bandeja» = no es publicidad: a la lista blanca y lo que haya en Promociones vuelve a la Bandeja.
export async function decidirPromo(puente: Puente, db: Db, email: string, decision: string, usuario: string): Promise<Rec> {
  email = email.trim().toLowerCase();
  if (!/^[^@\s]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) throw new Error("Dirección inválida");
  const destino = decision === "papelera" ? "INBOX.Trash" : "INBOX";
  if (decision === "papelera") {
    await db("correo_reglas?on_conflict=patron", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ patron: email, carpeta: "INBOX.Trash", activa: true, creado_por: usuario }) });
  } else {
    await db("correo_lista_blanca?on_conflict=patron", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ patron: email, nota: "No es publicidad (tarjeta Promociones)", creado_por: usuario }) });
  }
  const o = await puente({ accion: "ordenar", origenes: [CARPETA_PROMOS], reglas: [{ patron: email, carpeta: destino }] });
  await db(`correo_promos?de_email=eq.${encodeURIComponent(email)}&estado=eq.nueva`, { method: "PATCH", body: JSON.stringify({ estado: decision === "papelera" ? "papelera" : "bandeja" }) });
  return { ok: !!o.ok, movidos: o.movidos ?? 0, error: o.ok ? undefined : o.error };
}

export async function listarPromos(db: Db): Promise<Rec> {
  // todas las que siguen sin decidir (están en la carpeta Promociones hasta que se elija)
  const filas = await (await db(`correo_promos?select=*&estado=eq.nueva&order=recibido.desc&limit=500`)).json();
  return { ok: true, promos: filas };
}

// ---------------- Respuestas que llegan reenviadas por Odoo («Ventas Pura Química <notifications@rosaint.odoo.com>»)
// La dirección de Odoo es la misma para todos, pero el NOMBRE es el del contacto que respondió («Pablo Godoy»):
// se busca ese nombre en los contactos de Odoo (odoo_contactos), se toma su email y se le aplican las reglas
// de siempre, como si hubiera escrito directo. Así cualquier proveedor con regla recibe también lo que llega por Odoo.
// Sirve también para rescatarlas de Spam (Ferozo las marca como ****SPAM**** a menudo).
// Nunca a la Papelera ni a Promociones: es una respuesta a un pedido nuestro.
const RELAY_ODOO = /@rosaint\.odoo\.com$/i;
const NO_DESTINO = new Set(["INBOX.Trash", CARPETA_PROMOS, "INBOX"]);
// nombres que no son un contacto de Odoo (el alias de ventas de la empresa)
const POR_NOMBRE: { nombre: RegExp; carpeta: string }[] = [
  // Diego 17/11: Pura Química es la misma empresa que antes se llamaba Todo Droga
  { nombre: /pura\s*qu[ií]mica|todo\s*droga/i, carpeta: "INBOX.@Proveedores.Pura Química" },
  // Diego 15/12: DHACAM responde las órdenes de compra como «Ventas - DHACAM S.R.L.»
  { nombre: /dhacam/i, carpeta: "INBOX.@Proveedores.DHACAM" },
];
// lo que no es de un proveedor y habla de un pedido de venta (S01536, «Ref S01772») es un cliente escribiendo en su pedido
export const CARPETA_CLIENTES = "INBOX.Clientes";
const PEDIDO_VENTA = /\bS\d{4,6}\b/;

// busca en odoo_contactos los nombres de los reenvíos que todavía no se buscaron (nombre → emails)
async function nombresOdoo(db: Db, relay: Rec[], emailsDe: Map<string, string[]>) {
  const faltan = [...new Set(relay.map((m) => String(m.de_nombre || "").trim()))].filter((n) => n && !emailsDe.has(n));
  for (let i = 0; i < faltan.length; i += 40) {
    const lote = faltan.slice(i, i + 40);
    const lista = lote.map((n) => `"${n.replace(/["\\]/g, "")}"`).join(",");
    const filas: Rec[] = await (await db(`odoo_contactos?select=nombre,email&email=not.is.null&nombre=in.(${encodeURIComponent(lista)})`)).json();
    for (const n of lote) emailsDe.set(n, []);
    for (const f of Array.isArray(filas) ? filas : []) emailsDe.get(String(f.nombre))?.push(String(f.email).toLowerCase().trim());
  }
}
// a qué carpeta va un reenvío de Odoo (null = no se sabe, queda donde está)
function destinoRelay(m: Rec, emailsDe: Map<string, string[]>, reglas: Rec[]): string | null {
  const nombre = String(m.de_nombre || "").trim(), asunto = String(m.asunto || "");
  for (const email of emailsDe.get(nombre) || []) {
    const r = reglas.find((x) => coincide(email, String(x.patron)));
    if (r) return String(r.carpeta);
  }
  const p = POR_NOMBRE.find((x) => x.nombre.test(nombre));
  if (p) return p.carpeta;
  if (PEDIDO_VENTA.test(asunto)) return CARPETA_CLIENTES;
  // alertas de vencimiento de lotes que manda OdooBot («20071MP261203: Fecha de Alerta Alcanzada»)
  if (/fecha de alerta/i.test(asunto)) return "INBOX.Avisos";
  return null;
}

export async function porNombre(puente: Puente, db: Db, origenes = ["INBOX", "INBOX.spam"], simular = false): Promise<Rec> {
  const movidos: Rec = {};
  const reglas: Rec[] = (await (await db("correo_reglas?select=patron,carpeta&activa=eq.true")).json())
    .filter((r: Rec) => !NO_DESTINO.has(String(r.carpeta)));
  // primero las de una dirección puntual, después las de dominio (igual que en aplicar_reglas)
  reglas.sort((a, b) => Number(String(a.patron).startsWith("@") || String(a.patron).startsWith("*@")) - Number(String(b.patron).startsWith("@") || String(b.patron).startsWith("*@")));
  const emailsDe = new Map<string, string[]>();
  for (const origen of origenes) {
    const b = await puente({ accion: "buscar", carpeta: origen, de: "rosaint.odoo.com", limite: 500 });
    if (!b.ok) return { error: `buscar en ${origen}: ${b.error}` };
    // (sin nombre también: puede ser un pedido de venta por el asunto)
    const relay = ((b.correos as Rec[]) || []).filter((m) => RELAY_ODOO.test(String(m.de_email || "")) && (String(m.de_nombre || "").trim() || PEDIDO_VENTA.test(String(m.asunto || ""))));
    await nombresOdoo(db, relay, emailsDe);
    const a: Record<string, number[]> = {};
    for (const m of relay) {
      const destino = destinoRelay(m, emailsDe, reglas);
      if (destino && destino !== origen) (a[destino] ||= []).push(Number(m.uid));
    }
    for (const [destino, uids] of Object.entries(a)) {
      if (simular) {
        movidos[`${origen} → ${destino.split(".").pop()}`] = relay.filter((m) => uids.includes(Number(m.uid))).map((m) => `${m.de_nombre}: ${String(m.asunto).slice(0, 60)}`);
        continue;
      }
      const o = await puente({ accion: "mover", carpeta: origen, uids, destino });
      if (!o.ok) return { error: `mover a ${destino}: ${o.error}` };
      movidos[`${origen} → ${destino.split(".").pop()}`] = uids.length;
    }
  }
  return { movidos };
}

// ---------------- Currículums: por el asunto (cada persona escribe una vez, no sirve una regla por dirección)
// Mira solo lo de los últimos días en la Bandeja y en Spam; los relays de Odoo los maneja porNombre.
const ES_CV = /(^|[^a-z])(cv|curr[ií]cul(um|o)?|postulaci[oó]n|presentaci[oó]n espont[aá]nea)([^a-z]|$)/i;
export const CARPETA_CV = "INBOX.CV";

export async function porAsunto(puente: Puente, origenes = ["INBOX", "INBOX.spam"], dias = 3, simular = false): Promise<Rec> {
  const movidos: Rec = {};
  const desde = new Date(Date.now() - dias * 864e5).toISOString().slice(0, 10);
  for (const origen of origenes) {
    const b = await puente({ accion: "buscar", carpeta: origen, desde, limite: 500 });
    if (!b.ok) return { error: `buscar en ${origen}: ${b.error}` };
    const cv = ((b.correos as Rec[]) || []).filter((m) => !RELAY_ODOO.test(String(m.de_email || "")) && ES_CV.test(String(m.asunto || "").replace(/\*+SPAM\*+/g, "")));
    if (!cv.length) continue;
    if (simular) { movidos[`${origen} → CV`] = cv.map((m) => `${m.de_email}: ${m.asunto}`); continue; }
    const o = await puente({ accion: "mover", carpeta: origen, uids: cv.map((m) => Number(m.uid)), destino: CARPETA_CV });
    if (!o.ok) return { error: `mover a CV: ${o.error}` };
    movidos[`${origen} → CV`] = cv.length;
  }
  return { movidos };
}

// ---------------- Ordenar AL LEER (Diego 15/12: «cuando es nuevo que entre a la bandeja general y cuando lo
// leo ahí recién que se mueva; entre tantas carpetas se me puede pasar alguno»)
// Reemplaza en el cron a las reglas del puente + porNombre + porAsunto: trae la Bandeja y Spam una sola vez
// y decide cada correo con lo mismo de siempre (reenvío de Odoo → porNombre; si no, reglas y lista blanca en
// orden; si no, CV por el asunto). Lo que todavía NO se leyó se queda en la Bandeja (y si está en Spam, se
// rescata a la Bandeja); se mueve a su carpeta en la primera pasada después de leerlo (≤10 min).
// Excepción: lo que va a AL_TOQUE (Papelera, Promociones, Avisos ≈12 por día de ML/TN/HubSpot) se mueve enseguida.
export const AL_TOQUE = new Set(["INBOX.Trash", CARPETA_PROMOS, "INBOX.Avisos"]);

async function todosLosCorreos(puente: Puente, carpeta: string): Promise<Rec[]> {
  const out: Rec[] = [];
  for (let pagina = 1; pagina <= 20; pagina++) {
    const b = await puente({ accion: "buscar", carpeta, limite: 500, pagina });
    if (!b.ok) throw new Error(`buscar en ${carpeta}: ${b.error}`);
    const c = (b.correos as Rec[]) || [];
    out.push(...c);
    if (!c.length || out.length >= Number(b.encontrados)) break;
  }
  return out;
}

// reglas: ya ordenadas (dirección puntual, después dominio, al final la lista blanca → INBOX)
export async function ordenarAlLeer(puente: Puente, db: Db, reglas: Rec[], simular = false): Promise<Rec> {
  const reglasRelay = reglas.filter((r) => !NO_DESTINO.has(String(r.carpeta)));
  const emailsDe = new Map<string, string[]>();
  const porPatron: Record<string, Rec> = {};
  const detalle: Record<string, unknown> = {};
  let movidos = 0, esperan = 0;
  for (const origen of ["INBOX", "INBOX.spam"]) {
    const correos = await todosLosCorreos(puente, origen);
    await nombresOdoo(db, correos.filter((m) => RELAY_ODOO.test(String(m.de_email || ""))), emailsDe);
    const a: Record<string, Rec[]> = {};
    for (const m of correos) {
      const email = String(m.de_email || "").toLowerCase().trim();
      let destino: string | null = null, patron = "", directo = false;
      if (RELAY_ODOO.test(email)) {
        destino = destinoRelay(m, emailsDe, reglasRelay);
        patron = `(Odoo) ${String(m.de_nombre || "").trim()}`;
      } else {
        const r = reglas.find((x) => coincide(email, String(x.patron)));
        if (r) { destino = String(r.carpeta); patron = String(r.patron); directo = !!r.directo; }
        else if (ES_CV.test(String(m.asunto || "").replace(/\*+SPAM\*+/g, ""))) { destino = CARPETA_CV; patron = "(CV por el asunto)"; }
      }
      if (!destino) continue;
      // nuevo y sin leer → espera en la Bandeja (salvo AL_TOQUE o una regla marcada «directo»:
      // notificaciones automáticas como el panel de ADT o «Pago aprobado» de MP)
      const final = !m.leido && !AL_TOQUE.has(destino) && !directo ? "INBOX" : destino;
      if (final === origen) { if (origen === "INBOX" && destino !== "INBOX") esperan++; continue; }
      (a[final] ||= []).push({ uid: Number(m.uid), patron, carpeta: destino, linea: `${email}: ${String(m.asunto || "").slice(0, 60)}` });
    }
    for (const [destino, lista] of Object.entries(a)) {
      const clave = `${origen.replace("INBOX.", "")} → ${destino.replace("INBOX.", "")}`;
      if (simular) { detalle[clave] = lista.map((x) => x.linea); continue; }
      const o = await puente({ accion: "mover", carpeta: origen, uids: lista.map((x) => x.uid), destino });
      if (!o.ok) return { ok: false, error: `mover a ${destino}: ${o.error}`, movidos, reglas: Object.values(porPatron) };
      detalle[clave] = lista.length;
      movidos += lista.length;
      for (const x of lista) {
        const k = `${x.patron}|${destino}`;
        porPatron[k] ||= { patron: x.patron, carpeta: destino, movidos: 0 };
        (porPatron[k].movidos as number)++;
      }
    }
  }
  return { ok: true, simulado: simular, movidos, esperan_en_bandeja: esperan, detalle, reglas: Object.values(porPatron) };
}

// ---------------- Impuestos: Velázquez o RST Cosmetics
const ES_RST = /RST\s*COSMETICS|30-?71820815-?3/i;
const ES_VELAZQUEZ = /VEL[AÁ]ZQUEZ\s*,?\s*DIEGO|DIEGO\s+MART[IÍ]N\s+VEL[AÁ]ZQUEZ|20-?31092413-?0/i;
const SOLO_RST = /@(dgrcorrientes\.gov\.ar|agencia\.rionegro\.gov\.ar)$/i;   // Diego: las intimaciones de Corrientes y Río Negro son de RST

export async function separarImpuestos(puente: Puente, db: Db, maxLeer = 30): Promise<Rec> {
  const clave = "impuestos:ultimo";
  const e = await estado(db, clave);
  const b = await puente({ accion: "buscar", carpeta: CARPETA_IMPUESTOS, desde_uid: e ? Number(e.ultimo) + 1 : undefined, limite: 500 });
  if (!b.ok) return { error: String(b.error) };
  const validez = Number(b.uid_validez);
  const desde = e && Number(e.validez) === validez ? Number(e.ultimo) : 0;
  const correos = ((b.correos as Rec[]) || []).filter((m) => Number(m.uid) > desde).sort((x, y) => Number(x.uid) - Number(y.uid));
  const a: Record<string, number[]> = { [IMP_RST]: [], [IMP_VELAZQUEZ]: [] };
  let ultimo = desde, leidos = 0, quedan = 0;
  for (const m of correos) {
    if (leidos >= maxLeer) { quedan++; continue; }
    const de = String(m.de_email || "");
    let destino: string | null = null;
    const asunto = String(m.asunto || "");
    if (ES_RST.test(asunto)) destino = IMP_RST;
    else if (ES_VELAZQUEZ.test(asunto)) destino = IMP_VELAZQUEZ;
    else {
      leidos++;
      const l = await puente({ accion: "leer", carpeta: CARPETA_IMPUESTOS, uid: m.uid });
      const t = `${asunto}\n${l.para || ""}\n${String(l.texto || "").slice(0, 30000)}`;
      const rst = t.search(ES_RST), vel = t.search(ES_VELAZQUEZ);
      if (rst >= 0 && (vel < 0 || rst < vel)) destino = IMP_RST;
      else if (vel >= 0) destino = IMP_VELAZQUEZ;
      else if (SOLO_RST.test(de)) destino = IMP_RST;
    }
    if (destino) a[destino].push(Number(m.uid));
    ultimo = Math.max(ultimo, Number(m.uid));
  }
  const movidos: Rec = {};
  for (const [destino, uids] of Object.entries(a)) {
    if (!uids.length) continue;
    const r = await puente({ accion: "mover", carpeta: CARPETA_IMPUESTOS, uids, destino });
    if (!r.ok) return { error: `mover a ${destino}: ${r.error}` };
    movidos[destino.split(".").pop()!] = uids.length;
  }
  await guardarEstado(db, clave, { validez, ultimo });
  return { revisados: correos.length - quedan, leidos, movidos, quedan };
}
