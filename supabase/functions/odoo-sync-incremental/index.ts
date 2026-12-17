import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// ====== odoo-sync-incremental (v2 — PEDIDOS) ======
// Basado en PEDIDOS CONFIRMADOS (sale.order state in sale/done), no facturas.
// Compra = pedido confirmado. Fecha = date_order. Monto = amount_untaxed. Productos = sale.order.line.
// 1) marca ultima_sync 2) Odoo: pedidos confirmados con write_date>=marca -> partner_ids
// 3) recalcula esos 4) recalcular_segmentos() en base 5) actualiza marca.

const ODOO_URL=Deno.env.get("ODOO_URL")!,ODOO_DB=Deno.env.get("ODOO_DB")!,ODOO_LOGIN=Deno.env.get("ODOO_LOGIN")!,ODOO_KEY=Deno.env.get("ODOO_KEY")!;
const SUPABASE_URL=Deno.env.get("SUPABASE_URL")!,SERVICE_KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RST=1,VEL=2;// Solo VELAZQUEZ: desde el 27-sep el usuario de Odoo ya no tiene acceso a RST (company 1) y pedirla rompe toda la función
const CTX_BOTH={allowed_company_ids:[VEL]};const HOY=new Date();const ESTADOS=["sale","done"];
const SRC_ML=15,SRC_TN=16;// utm.source del pedido: 15 Mercado Libre, 16 Tienda Nube, cualquier otro = venta directa
function escapeXml(s){return s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");}
function unescapeXml(s){return s.replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,"&");}
function xmlValue(v){if(typeof v==="number")return Number.isInteger(v)?`<value><int>${v}</int></value>`:`<value><double>${v}</double></value>`;if(typeof v==="boolean")return `<value><boolean>${v?1:0}</boolean></value>`;if(typeof v==="string")return `<value><string>${escapeXml(v)}</string></value>`;if(Array.isArray(v))return `<value><array><data>${v.map(xmlValue).join("")}</data></array></value>`;if(v&&typeof v==="object"){const m=Object.entries(v).map(([k,val])=>`<member><name>${escapeXml(k)}</name>${xmlValue(val)}</member>`).join("");return `<value><struct>${m}</struct></value>`;}return `<value><boolean>0</boolean></value>`;}
function buildRequest(method,params){return `<?xml version="1.0"?><methodCall><methodName>${method}</methodName><params>${params.map(p=>`<param>${xmlValue(p)}</param>`).join("")}</params></methodCall>`;}
class Cur{constructor(s){this.s=s;this.i=0;}nextTag(){const lt=this.s.indexOf("<",this.i);if(lt===-1)return null;const gt=this.s.indexOf(">",lt);if(gt===-1)return null;let raw=this.s.slice(lt+1,gt).trim();this.i=gt+1;if(raw.startsWith("?"))return this.nextTag();const closing=raw.startsWith("/");if(closing)raw=raw.slice(1).trim();const selfClose=raw.endsWith("/");if(selfClose)raw=raw.slice(0,-1).trim();return{tag:raw.split(/\s/)[0].toLowerCase(),closing,selfClose};}readTextUntilClose(tag){const close=`</${tag}>`;const idx=this.s.indexOf(close,this.i);const end=idx===-1?this.s.length:idx;const t=this.s.slice(this.i,end);this.i=(idx===-1?this.s.length:idx+close.length);return t;}}
function peekTag(c){const s=c.i;const t=c.nextTag();c.i=s;return t;}function seekOpen(c,tag){for(;;){const t=c.nextTag();if(!t)return;if(!t.closing&&t.tag===tag)return;}}function consumeClose(c,tag){const cl=`</${tag}>`;const idx=c.s.indexOf(cl,c.i);if(idx!==-1)c.i=idx+cl.length;}
function parseValueBody(c){const save=c.i;const t=c.nextTag();if(!t)return "";if(t.closing&&t.tag==="value")return "";switch(t.tag){case "int":case "i4":{const x=c.readTextUntilClose(t.tag);consumeClose(c,"value");return parseInt(x.trim()||"0",10);}case "double":{const x=c.readTextUntilClose("double");consumeClose(c,"value");return parseFloat(x.trim()||"0");}case "boolean":{const x=c.readTextUntilClose("boolean");consumeClose(c,"value");return x.trim()==="1";}case "string":{const x=c.readTextUntilClose("string");consumeClose(c,"value");return unescapeXml(x);}case "nil":{if(!t.selfClose)consumeClose(c,"nil");consumeClose(c,"value");return null;}case "array":{const arr=[];seekOpen(c,"data");for(;;){const p=peekTag(c);if(!p)break;if(p.closing&&p.tag==="data"){c.nextTag();break;}if(p.tag==="value"&&!p.closing){c.nextTag();arr.push(parseValueBody(c));}else c.nextTag();}consumeClose(c,"array");consumeClose(c,"value");return arr;}case "struct":{const obj={};for(;;){const p=peekTag(c);if(!p)break;if(p.closing&&p.tag==="struct"){c.nextTag();break;}if(p.tag==="member"&&!p.closing){c.nextTag();seekOpen(c,"name");const n=c.readTextUntilClose("name").trim();seekOpen(c,"value");obj[n]=parseValueBody(c);consumeClose(c,"member");}else c.nextTag();}consumeClose(c,"value");return obj;}default:{c.i=save;const x=c.readTextUntilClose("value");return unescapeXml(x.trim());}}}
function parseResponse(xml){if(/<fault>/i.test(xml)){const c=new Cur(xml);seekOpen(c,"value");throw new Error("Odoo fault: "+JSON.stringify(parseValueBody(c)));}const c=new Cur(xml);seekOpen(c,"value");return parseValueBody(c);}
async function rpc(endpoint,method,params){const r=await fetch(`${ODOO_URL}${endpoint}`,{method:"POST",headers:{"Content-Type":"text/xml"},body:buildRequest(method,params)});return parseResponse(await r.text());}
async function authO(){const uid=await rpc("/xmlrpc/2/common","authenticate",[ODOO_DB,ODOO_LOGIN,ODOO_KEY,{}]);if(!uid)throw new Error("Auth fallida");return uid;}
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

async function execKw(uid,model,method,args,kwargs={}){return await rpc("/xmlrpc/2/object","execute_kw",[ODOO_DB,uid,ODOO_KEY,model,method,args,kwargs]);}
function pidf(v){return Array.isArray(v)?v[0]:null;}function pname(v){return Array.isArray(v)?v[1]:null;}
function esDescuento(n){if(!n)return false;const x=n.toLowerCase();return x.includes("desc.")||x.includes("descuento")||x.includes("bonif");}
function median(arr){if(!arr.length)return null;const s=[...arr].sort((a,b)=>a-b);const m=Math.floor(s.length/2);return s.length%2?s[m]:(s[m-1]+s[m])/2;}
function daysBetween(a,b){return Math.round((a.getTime()-b.getTime())/86400000);}
function soloFecha(dt){return dt?(""+dt).slice(0,10):null;}
function normWa(tel){if(!tel)return null;let d=(""+tel).replace(/[^0-9]/g,"");if(!d)return null;if(d.startsWith("54"))d=d.slice(2);if(d.startsWith("0"))d=d.slice(1);if(d.length<10)return null;let local=d;if(local.startsWith("9"))local=local.slice(1);local=local.replace(/^(\d{2,4})15(\d{6,8})$/,"$1$2");if(local.length<10)return null;return "549"+local;}
function segmentar(dias,intervalo,nF){if(nF===0||dias==null)return "nunca_compro";let ref=(intervalo&&intervalo>0)?intervalo:null;if(ref){const r=dias/ref;if(r<1)return "activo";if(r<2)return "enfriandose";if(r<4)return "a_reactivar";return "dormido";}else{if(dias<60)return "activo";if(dias<120)return "enfriandose";if(dias<240)return "a_reactivar";return "dormido";}}


async function presupuestoAbierto(uid,pid){
  const desde=new Date(Date.now()-45*86400000).toISOString().slice(0,10)+" 00:00:00";
  const r=await execKw(uid,"sale.order","search_read",[[["state","in",["draft","sent"]],["partner_id","=",pid],["date_order",">=",desde]]],{fields:["name","date_order"],order:"date_order desc",limit:1,context:CTX_BOTH});
  const o=(r||[])[0];
  return o?{presupuesto_id:o.id,presupuesto_name:o.name,presupuesto_fecha:soloFecha(o.date_order)}:{presupuesto_id:null,presupuesto_name:null,presupuesto_fecha:null};
}

async function recalcCliente(db,uid,pid,nombre,rst,prev){
  // Contacto de RST (company 1): Odoo no deja leerlo. Se conserva el teléfono guardado.
  // Odoo 19 eliminó `mobile`: el teléfono quedó todo en `phone` (ver odoo-19-renombres-api)
  let cont=null;try{cont=await execKw(uid,"res.partner","read",[[pid]],{fields:["name","phone"],context:CTX_BOTH});}catch(_){cont=null;}
  const tel=cont?(cont[0]?.phone||null):undefined; const nom=nombre||cont?.[0]?.name||('Contacto '+pid);
  // PEDIDOS CONFIRMADOS del cliente
  const ords=await execKw(uid,"sale.order","search_read",[[["state","in",ESTADOS],["partner_id","=",pid]]],{fields:["name","date_order","company_id","amount_untaxed","source_id"],order:"date_order asc",context:CTX_BOTH});
  let fR=0,fV=0,total=0;const fechas=[];let ultId=null,ultName=null,ultFecha=null;
  let cML=0,cTN=0,cDir=0;
  for(const o of ords){const ci=pidf(o.company_id);if(ci===RST)fR++;else if(ci===VEL)fV++;const so=pidf(o.source_id);if(so===SRC_ML)cML++;else if(so===SRC_TN)cTN++;else cDir++;total+=(o.amount_untaxed||0);const f=soloFecha(o.date_order);if(f){fechas.push(f);if(!ultFecha||f>=ultFecha){ultFecha=f;ultId=o.id;ultName=o.name;}}}
  const nF=ords.length;let primera=null,ultima=null,dias=null,inter=null;
  if(fechas.length){const fo=[...fechas].sort();primera=fo[0];ultima=fo[fo.length-1];dias=daysBetween(HOY,new Date(ultima));if(fo.length>1){const gaps=[];for(let i=1;i<fo.length;i++)gaps.push(daysBetween(new Date(fo[i]),new Date(fo[i-1])));inter=median(gaps);}}
  const ticket=nF?total/nF:0;const seg=(nF===0&&rst)?"ex_rst":segmentar(dias,inter,nF);const wa=normWa(tel);
  const presu=await presupuestoAbierto(uid,pid);
  // ¿Cambió algo de verdad en Odoo? (pedido nuevo o presupuesto nuevo/cerrado). Solo ahí vale re-leer su chat.
  const cambio=!!prev&&((prev.ultimo_pedido_id??-1)!==(ultId||-1)||(prev.presupuesto_id??null)!==(presu.presupuesto_id??null));
  await db.from("cliente_metricas").update({nombre:nom,...(tel===undefined?{}:{telefono:tel,telefono_wa:wa}),...presu,primera_compra:primera,ultima_compra:ultima,dias_desde_ultima:dias,total_facturas:nF,facturas_rst:fR,facturas_vel:fV,compras_ml:cML,compras_tn:cTN,compras_directa:cDir,total_gastado:total,ticket_promedio:ticket,intervalo_tipico_dias:inter,score_reactivacion:(inter&&dias!=null)?dias/inter:null,segmento:seg,ultimo_pedido_id:(ultId||-1),ultimo_pedido_name:ultName,sincronizado_at:new Date().toISOString()}).eq("partner_id",pid);
  // PRODUCTOS desde lineas de pedido confirmado
  if(nF>0){
    const dom=[["order_id.state","in",ESTADOS],["order_partner_id","=",pid],["product_id","!=",false]];
    const grupos=await agrupar((m,me,a,k)=>execKw(uid,m,me,a,k),"sale.order.line",dom,["product_uom_qty:sum","price_subtotal:sum"],["product_id"],{context:CTX_BOTH});
    const filas=[];const ids=[];
    for(const g of grupos){const pp=pidf(g.product_id);const pn=pname(g.product_id);if(!pp||esDescuento(pn))continue;ids.push(pp);filas.push({partner_id:pid,product_id:pp,product_name:pn,veces_comprado:g.__count||0,cantidad_total:g.product_uom_qty||0,monto_total:g.price_subtotal||0,ultima_compra:null,es_servicio:/^(\[[^\]]*\]\s*)?(env[ií]o|cup[oó]n|retiro|recargo|flete)/i.test(pn||"")});}
    if(filas.length){await db.from("cliente_producto").upsert(filas,{onConflict:"partner_id,product_id"});await db.from("cliente_producto").delete().eq("partner_id",pid).not("product_id","in",`(${ids.join(",")})`);}
    else { await db.from("cliente_producto").delete().eq("partner_id",pid); }
  }
  return cambio ? (wa || (prev && prev.telefono_wa) || null) : null;   // teléfono de WhatsApp si hay que re-leer su chat
}


// ===== Control de acceso (auditoría 6-oct-2026) =====
// Entra solo: un usuario con sesión de Core, un proceso automático con la clave interna (header
// x-cron-key = secreto CONTROL_CRON_KEY) o el propio servidor (service role). La clave pública que
// está en las páginas NO alcanza: antes dejaba entrar a cualquiera.
async function _accesoPermitido(req: Request): Promise<boolean> {
  const interna = Deno.env.get("CONTROL_CRON_KEY") || "";
  if (interna && req.headers.get("x-cron-key") === interna) return true;
  // conectores (Claude / MCP) con su clave propia de Tienda Nube o Mercado Libre
  const proxy = req.headers.get("x-proxy-secret") || "";
  if (proxy && [Deno.env.get("TN_PROXY_SECRET"), Deno.env.get("ML_PROXY_SECRET")].some((x) => x && x === proxy)) return true;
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

_servirConGuardia(async(req)=>{
  const cors={"Access-Control-Allow-Origin":"*","Content-Type":"application/json"};
  if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
  const db=createClient(SUPABASE_URL,SERVICE_KEY);
  let body={};try{body=await req.json();}catch{/* */}
  try{
    let desde=body.desde;
    if(!desde){ const {data}=await db.from("odoo_crm_run").select("mensaje").eq("run_tag","sync_incremental").eq("fase","marca").single(); desde=data?.mensaje||"2026-06-01 00:00:00"; }
    const ahora=new Date().toISOString().replace('T',' ').slice(0,19);
    const uid=await authO();
    // El parser de XML-RPC pasaba TODA la respuesta a minúscula en cada etiqueta (O(n²)): con 100+ pedidos
    // excedía el CPU (2 s). Las etiquetas de XML-RPC ya vienen en minúscula: se busca directo.
    // TOPE de clientes por corrida. Del 4-nov al 17-dic-2026 el sync quedó trabado: una corrida falló, la siguiente
    // tuvo que hacer todo lo acumulado, se quedó sin recursos (WORKER_RESOURCE_LIMIT) y nunca avanzó la marca; el
    // módulo Clientes mostró compras de hacía 6 semanas. Ahora, si hay más de TOPE clientes, procesa los primeros
    // (por write_date, id) y guarda la marca "fecha#id" exacta de donde cortó: la próxima corrida sigue desde ahí.
    // También se lee un máximo de pedidos por corrida: el upgrade de Odoo (9-dic) reescribió el write_date de casi
    // todos, y leer ese bloque entero (XML-RPC) agota el CPU de la función aunque después se procesen pocos clientes.
    const TOPE=15, LIM_PEDIDOS=120;
    const parcial=String(desde).includes("#");
    let dom;
    if(parcial){ const [w,id]=String(desde).split("#"); dom=["|",["write_date",">",w],"&",["write_date","=",w],["id",">",Number(id)]]; }
    else { const margen=new Date(new Date(desde+'Z').getTime()-2*3600*1000).toISOString().replace('T',' ').slice(0,19); dom=[["write_date",">=",margen]]; }
    // PEDIDOS confirmados creados/modificados desde la marca
    const todos=await execKw(uid,"sale.order","search_read",[[["state","in",[...ESTADOS,"draft","sent","cancel"]],...dom]],{fields:["name","partner_id","source_id","state","date_order","amount_untaxed","company_id","write_date"],order:"write_date asc, id asc",limit:LIM_PEDIDOS,context:CTX_BOTH});
    let ords=todos||[], marcaNueva=ahora;
    { const vistos=new Set(); let corte=ords.length;
      for(let i=0;i<ords.length;i++){ const p=pidf(ords[i].partner_id); if(p&&!vistos.has(p)){ if(vistos.size>=TOPE){ corte=i; break; } vistos.add(p); } }
      if(corte<ords.length||ords.length>=LIM_PEDIDOS){ ords=ords.slice(0,corte); const u=ords[ords.length-1]; marcaNueva=`${u.write_date}#${u.id}`; } }
    // cliente_pedidos: cada pedido confirmado, para el ritmo de compra por persona (vista cliente_ritmo).
    // Uno cancelado o que volvió a borrador se saca.
    {
      const conf=(ords||[]).filter(o=>ESTADOS.includes(o.state)&&pidf(o.company_id)===VEL&&pidf(o.partner_id));
      if(conf.length) await db.from("cliente_pedidos").upsert(conf.map(o=>({order_id:o.id,partner_id:pidf(o.partner_id),name:o.name,fecha:soloFecha(o.date_order),monto:o.amount_untaxed||0,canal:pidf(o.source_id)===SRC_ML?"ml":pidf(o.source_id)===SRC_TN?"tn":"directa",actualizado:new Date().toISOString()})),{onConflict:"order_id"});
      const fuera=(ords||[]).filter(o=>!ESTADOS.includes(o.state)).map(o=>o.id);
      if(fuera.length) await db.from("cliente_pedidos").delete().in("order_id",fuera);
    }
    const pids=[...new Set((ords||[]).map(m=>pidf(m.partner_id)).filter(x=>x&&x!==15))];
    let recalculados=0;
    if(pids.length){
      // Entran todos los del espejo (profesionales y no profesionales).
      const {data:ya}=await db.from("cliente_metricas").select("partner_id,nombre,rst_ultima_compra,ultimo_pedido_id,presupuesto_id,telefono_wa").in("partner_id",pids);
      const mapa=new Map();(ya||[]).forEach(p=>mapa.set(p.partner_id,p));
      // Alta de NO profesionales que compraron por Tienda Nube o venta directa (los de solo Mercado Libre
      // no dejan teléfono: medido 21-10-2026, 3 de 562). Los profesionales los da de alta odoo-espejo-padron.
      const altas=[...new Set((ords||[]).filter(o=>ESTADOS.includes(o.state)&&pidf(o.source_id)!==SRC_ML).map(o=>pidf(o.partner_id)).filter(p=>p&&p!==15&&p!==7&&!mapa.has(p)))];// 7 = "Consumidor Final" (genérico de Odoo)
      if(altas.length){
        const datos=await execKw(uid,"res.partner","read",[altas],{fields:["name","vat","email"],context:CTX_BOTH});
        const filas=(datos||[]).map(d=>({partner_id:d.id,nombre:d.name||("Contacto "+d.id),vat:d.vat||null,email:d.email||null,es_profesional:false,total_facturas:0,facturas_rst:0,facturas_vel:0,total_gastado:0,segmento:"nunca_compro",verificado_at:new Date().toISOString()}));
        if(filas.length){await db.from("cliente_metricas").upsert(filas,{onConflict:"partner_id",ignoreDuplicates:true});filas.forEach(f=>mapa.set(f.partner_id,f));}
      }
      const tels=[];
      for(const [pid,p] of mapa){ const wa=await recalcCliente(db,uid,pid,p.nombre,p.rst_ultima_compra,p); if(wa)tels.push(wa); recalculados++; }
      // Si esos clientes tienen un chat de WhatsApp esperando respuesta, se re-lee con lo nuevo de Odoo
      // (así el resumen no dice "quiere comprar" algo que ya compró). Si falla, no frena el sync.
      if(tels.length){ try{ await fetch(SUPABASE_URL+"/functions/v1/wsp-webhook",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+SERVICE_KEY},body:JSON.stringify({accion:"reclasificar",telefonos:tels}),signal:AbortSignal.timeout(40000)}); }catch(_){ } }
    }
    {
      // Los chats de WhatsApp que pidieron o pagaron se buscan en los pedidos de Odoo (aunque estén a otro nombre).
      // Solo lectura de Odoo, sin costo de IA. Si falla, no frena el sync.
      try{ await fetch(SUPABASE_URL+"/functions/v1/wsp-webhook",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+SERVICE_KEY},body:JSON.stringify({accion:"cruzar_pedidos"}),signal:AbortSignal.timeout(40000)}); }catch(_){ }
    }
    await db.rpc('recalcular_segmentos');
    await db.rpc('detectar_conversiones',{ventana:21});
    await db.from("odoo_crm_run").update({mensaje:marcaNueva,updated_at:new Date().toISOString()}).eq("run_tag","sync_incremental").eq("fase","marca");
    return new Response(JSON.stringify({ok:true,pedidos_movidos:(ords||[]).length,pendientes:(todos||[]).length-ords.length,clientes_recalculados:recalculados,desde,hasta:marcaNueva}),{headers:cors});
  }catch(e){return new Response(JSON.stringify({ok:false,error:String((e&&e.message)||e)}),{headers:cors});}
});
