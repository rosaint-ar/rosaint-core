(() => {
  'use strict';
  const $=s=>document.querySelector(s),esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let state=null,busy=false;
  const notice=(text,error=false)=>{const n=$('#access-notice');n.textContent=text;n.className=text?'altas-note'+(error?' error':''):'';};
  async function api(accion,body={}){
    const {data:{session}}=await sb.auth.getSession();
    if(!session)throw Error('Iniciá sesión en Core.');
    const r=await fetch(SUPABASE_URL+'/functions/v1/portal-alta',{method:'POST',headers:{'Content-Type':'application/json',apikey:SUPABASE_KEY,Authorization:'Bearer '+session.access_token},body:JSON.stringify({accion,...body})});
    const j=await r.json();if(!r.ok||!j.ok)throw Error(j.error||'No se pudo completar la operación.');return j;
  }
  async function task(fn){if(busy)return;busy=true;$('#clientes-panel').setAttribute('aria-busy','true');const enabled=[...$('#clientes-panel').querySelectorAll('button:not(:disabled)')];enabled.forEach(b=>b.disabled=true);try{await fn();}catch(e){notice(e.message,true);}finally{busy=false;$('#clientes-panel').removeAttribute('aria-busy');enabled.forEach(b=>b.disabled=false);}}
  function tab(clients){$('#solicitudes-panel').hidden=clients;$('#clientes-panel').hidden=!clients;for(const [key,on] of [['clientes',clients],['solicitudes',!clients]]){const b=$('#tab-'+key);b.classList.toggle('btn-primary',on);b.setAttribute('aria-pressed',String(on));}$('#recargar').hidden=clients;if(clients)$('#access-query').focus();}
  $('#tab-clientes').onclick=()=>tab(true);$('#tab-solicitudes').onclick=()=>tab(false);
  function render(userId){
    const p=state.cliente,users=state.accesos,u=users.find(u=>u.id===userId)||(users.length===1?users[0]:null),active=u?.active&&u.company_ids?.includes(2)&&u.company_id?.[0]===2;
    $('#access-detail').innerHTML=`<article class="alta-panel alta-simple"><p class="eyebrow">${p.active?'CLIENTE':'FICHA ARCHIVADA'}</p><h2>${esc(p.name)}</h2><p class="alta-preserve">${esc(p.vat||'Sin documento')} · Ficha ${p.id}</p>
${users.length>1?`<label>Acceso a gestionar<select id="access-user"><option value="">Elegí el correo</option>${users.map(x=>`<option value="${x.id}" ${x.id===u?.id?'selected':''}>${esc(x.login)}${x.active?'':' · archivado'}</option>`).join('')}</select></label>`:''}
<div class="alta-match"><span aria-hidden="true">${active?'✓':'→'}</span><div><strong>${active?'Puede ingresar al portal':u?'Acceso por habilitar':'Todavía no tiene acceso'}</strong><p>${active?'Usa su contraseña actual. Si no la recuerda, generá un enlace abajo.':'Habilitalo con el correo del cliente y después compartile el enlace de contraseña.'}</p></div></div>
<form id="access-edit"><label for="access-email">Correo para ingresar<input id="access-email" type="email" maxlength="254" autocomplete="off" required value="${esc(u?.login||p.email||'')}"></label><p class="alta-preserve">Al guardar se actualiza el correo de esta misma ficha. Se conservan pedidos, datos fiscales y contraseña actual.</p><button class="btn btn-primary" ${!p.active?'disabled':''}>${active?'Guardar correo':'Guardar y habilitar acceso'}</button></form>
${active?'<section class="alta-access-link"><h3>Crear o renovar contraseña</h3><p>El cliente abre el enlace y elige su contraseña. Sin solicitar ni esperar un correo.</p><button class="btn" data-access="link">Generar enlace para WhatsApp</button><div id="access-link-result"></div></section>':''}
${!p.active?'<p class="altas-note">Esta ficha está archivada. Buscá la ficha vigente del cliente; no hace falta borrar su historial.</p>':''}</article>`;
    if($('#access-user'))$('#access-user').onchange=()=>render(Number($('#access-user').value));
    $('#access-edit').onsubmit=ev=>{ev.preventDefault();task(async()=>{
      if(users.length>1&&!u)throw Error('Elegí el acceso a gestionar.');
      notice('Guardando el acceso…');
      state=await api('acceso_guardar',{partner_id:p.id,user_id:u?.id,revision:state.revision,email:$('#access-email').value,habilitar:!active});
      render(state.usuario_id);notice('Listo. El acceso está actualizado. Podés copiar el enlace de contraseña si lo necesitás.');
    });};
    const linkButton=$('[data-access="link"]');if(linkButton)linkButton.onclick=()=>task(async()=>{
      notice('Generando el enlace…');const r=await api('acceso_enlace',{partner_id:p.id,user_id:u.id,revision:state.revision});
      $('#access-link-result').innerHTML=`<label for="managed-link">Enlace para ${esc(r.email)}</label><div class="alta-link-copy"><input id="managed-link" readonly autocomplete="off" value="${esc(r.url)}"><button class="btn btn-primary" id="copy-managed-link">Copiar enlace</button></div><p class="alta-link-note">Válido durante ${esc(r.horas)} horas. Compartilo sólo con este cliente. No se envió ningún correo.</p>`;
      $('#copy-managed-link').onclick=async()=>{try{await navigator.clipboard.writeText($('#managed-link').value);notice('Enlace copiado. Pegalo en el WhatsApp del cliente.');}catch{$('#managed-link').focus();$('#managed-link').select();notice('Enlace seleccionado para copiar.');}};notice('Enlace listo. La contraseña actual no cambió.');
    });
  }
  async function open(partnerId){notice('Abriendo el acceso…');$('#access-detail').innerHTML='';state=await api('acceso_detalle',{partner_id:partnerId});render();notice('');}
  $('#access-search').onsubmit=ev=>{ev.preventDefault();task(async()=>{notice('Buscando en Odoo…');state=null;$('#access-detail').innerHTML='';const r=await api('accesos_buscar',{busqueda:$('#access-query').value});$('#access-results').innerHTML=r.clientes.map(p=>`<button class="alta-card" data-partner="${p.id}"><strong>${esc(p.name)}</strong><span>${esc(p.email||'Sin correo')}</span><span>${esc(p.vat||'Sin documento')} · ${p.active?'Ficha vigente':'Archivada'}</span></button>`).join('')||'<div class="altas-empty">No encontramos clientes con esa búsqueda.</div>';notice('');if(r.clientes.length===1)await open(r.clientes[0].id);});};
  $('#access-results').onclick=ev=>{const b=ev.target.closest('[data-partner]');if(b)task(()=>open(Number(b.dataset.partner)));};
  document.addEventListener('portal-open-access',ev=>{tab(true);task(()=>open(ev.detail));});
})();
