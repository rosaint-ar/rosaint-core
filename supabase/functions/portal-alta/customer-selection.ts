// A selection chooses a matching customer; it never merges or deletes contacts.
const phone=(v:any)=>{let n=String(v||'').replace(/\D/g,'');if(n.startsWith('54')&&n.length>=12)n=n.slice(2);if(n.length===11&&n[0]==='9')n=n.slice(1);return n;};
export function selectCustomer(o:any, partnerId?:number) {
  if (!partnerId) return o;
  const p=o.fichas.find((p:any)=>p.id===partnerId);
  if(!p)throw Error('La ficha elegida ya no coincide con esta solicitud. Actualizá los datos.');
  const users=o.usuarios.filter((u:any)=>u.partner_id?.[0]===p.id || String(u.login).toLowerCase()===String(o.email||'').toLowerCase()).map((u:any)=>{
    if(u.partner_id?.[0]===p.id)return u;
    const old=o.fichas.find((x:any)=>x.id===u.partner_id?.[0]);
    // Only recover a dormant duplicate with matching contact data, after the
    // approver explicitly chooses the current document-matching customer.
    if(u.share&&!u.active&&old&&!old.active&&p.active&&p.documento_coincide&&
       (!old.company_id||old.company_id[0]===2)&&
       (!old.vat||String(old.vat).replace(/\D/g,'')===String(p.vat).replace(/\D/g,''))&&
       phone(old.phone).length>=10&&phone(old.phone)===phone(p.phone)){
      return {...u,partner_id:[p.id,p.name],recuperar_desde:old.id,recuperar_nombre:old.name};
    }
    return u;
  });
  return {...o,fichas:[p],usuarios:users};
}
