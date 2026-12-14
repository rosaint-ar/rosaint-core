import {kw,lookupLogin,COMPANY} from './odoo.ts';
import {accessLink} from './access-link.ts';
export class AccessError extends Error {}
type Call=typeof kw;
const ctx={active_test:false};
const fields=['id','name','email','phone','vat','active','company_id','write_date'];
const userFields=['id','name','login','partner_id','active','share','groups_id','company_ids','company_id','write_date'];
const email=(s:any)=>String(s||'').trim().toLowerCase();
const id=(n:any)=>{if(!Number.isSafeInteger(n)||n<1)throw new AccessError('Elegí un cliente.');return n;};
const escape=(s:string)=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));

export async function searchAccess(term:string,call:Call=kw){
  const q=String(term||'').trim();
  if(q.length<3||q.length>100)throw new AccessError('Escribí al menos 3 caracteres del nombre, correo o documento.');
  const partners=await call('res.partner','search_read',[[['parent_id','=',false],'|','|',['name','ilike',q],['email','ilike',q],['vat','ilike',q]]],{fields,context:ctx,limit:30,order:'active desc,name'});
  return {clientes:partners.filter((p:any)=>!p.company_id||p.company_id[0]===COMPANY)};
}

export async function accessDetail(partnerId:number,call:Call=kw){
  const [p]=await call('res.partner','read',[[id(partnerId)]],{fields,context:ctx});
  if(!p||p.company_id&&p.company_id[0]!==COMPANY)throw new AccessError('Este cliente no pertenece al portal Rosaint.');
  const users=await call('res.users','search_read',[[['partner_id','=',p.id]]],{fields:userFields,context:ctx,limit:20});
  if(users.some((u:any)=>!u.share))throw new AccessError('Esta ficha tiene una cuenta interna. Sus permisos se administran en Odoo.');
  const version=JSON.stringify([p.write_date,users.map((u:any)=>[u.id,u.write_date,u.login,u.active]).sort((a:any,b:any)=>a[0]-b[0])]);
  return {cliente:p,accesos:users,revision:version};
}

// Only named portal operations. No arbitrary Odoo models, fields or passwords.
export async function manageAccess(b:any,actor:string,call:Call=kw,findLogin=lookupLogin){
  const state=await accessDetail(id(b.partner_id),call),p=state.cliente;
  if(b.revision!==state.revision)throw new AccessError('Los datos cambiaron. Volvé a abrir el cliente para ver la información actual.');
  const [group]=await call('ir.model.data','search_read',[[['module','=','base'],['name','=','group_portal']]],{fields:['res_id'],limit:1});
  if(!group?.res_id)throw new AccessError('No se encontró el perfil de portal en Odoo.');
  const existing=b.user_id?state.accesos.find((u:any)=>u.id===id(b.user_id)):state.accesos.length===1?state.accesos[0]:null;
  if(b.user_id&&!existing)throw new AccessError('El acceso elegido no pertenece al cliente.');
  if(state.accesos.length>1&&!existing)throw new AccessError('Elegí qué correo de acceso querés gestionar.');
  if(existing&&!existing.groups_id?.includes(group.res_id))throw new AccessError('Esta cuenta no tiene el perfil de portal. Revisá sus permisos en Odoo.');
  if(b.accion==='acceso_enlace'){
    if(!existing)throw new AccessError('Primero habilitá el acceso.');
    if(b.ensayo)return {ensayo:true,usuario_id:existing.id};
    const link=await accessLink({estado:'aprobada',email:existing.login,resultado:{partner_id:p.id,user_id:existing.id}},false,call);
    return {...link,email:existing.login};
  }
  if(b.accion!=='acceso_guardar')throw new AccessError('Acción no válida.');
  const next=email(b.email);
  if(next.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next))throw new AccessError('Ingresá un correo válido.');
  const collisions=await findLogin(next);
  if(collisions.some((u:any)=>u.id!==existing?.id))throw new AccessError('Ese correo ya tiene otro acceso. Buscalo para gestionar su cuenta, sin crear un duplicado.');
  if(!p.active)throw new AccessError('La ficha de cliente está archivada. Elegí su ficha vigente; no reactivaremos historial por error.');
  const activating=b.habilitar===true;
  if(!existing&&!activating)throw new AccessError('Elegí habilitar acceso para este cliente.');
  const values:any={login:next,email:next};
  if(activating){values.active=true;values.company_id=COMPANY;values.company_ids=[[4,COMPANY]];}
  if(b.ensayo)return {ensayo:true,cliente:p.name,email:next,habilitar:activating,usuario_id:existing?.id||null};
  // Log before mutation: failures still leave an attributable attempt, with no secret.
  await call('res.partner','message_post',[[p.id]],{body:`Gestión de acceso al portal por ${escape(actor)}: ${escape(existing?.login||'sin acceso')} → ${escape(next)}${activating?' · habilitar acceso':''}.`,message_type:'comment',subtype_xmlid:'mail.mt_note'});
  let uid=existing?.id;
  if(uid)await call('res.users','write',[[uid],values],{context:{no_reset_password:true}});
  else uid=await call('res.users','create',[{partner_id:p.id,login:next,email:next,active:true,groups_id:[[6,0,[group.res_id]]],company_id:COMPANY,company_ids:[[6,0,[COMPANY]]]}],{context:{no_reset_password:true,mail_create_nosubscribe:true}});
  return {...await accessDetail(p.id,call),usuario_id:uid};
}
