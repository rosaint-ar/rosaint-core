import assert from 'node:assert/strict';
globalThis.Deno={env:{get:k=>({ODOO_URL:'https://odoo.test',ODOO_DB:'test',ODOO_LOGIN:'test',ODOO_KEY:'test',SUPABASE_URL:'https://sb.test',SUPABASE_SERVICE_ROLE_KEY:'service'}[k])}};
const {accessDetail,manageAccess,searchAccess}=await import('../supabase/functions/portal-alta/access-management.ts');
const {selectCustomer}=await import('../supabase/functions/portal-alta/customer-selection.ts');
let p,users,calls,collisions;
const reset=()=>{p={id:100,name:'Cliente',email:'old@example.com',active:true,company_id:false,write_date:'v1',vat:'12345678'};users=[{id:20,login:p.email,partner_id:[100,'Cliente'],active:true,share:true,groups_id:[10],company_ids:[2],company_id:[2,'Rosaint'],write_date:'u1'}];calls=[];collisions=[];};
async function rpc(model,method,args,opts){calls.push({model,method,args,opts});
 if(model==='res.partner'&&method==='read')return [structuredClone(p)];
 if(model==='res.partner'&&method==='search_read')return [structuredClone(p)];
 if(model==='res.users'&&method==='search_read')return structuredClone(users);
 if(model==='ir.model.data')return [{res_id:10}];
 if(method==='message_post')return 9;
 if(model==='res.users'&&method==='write'){Object.assign(users.find(u=>u.id===args[0][0]),args[1],{write_date:'u2'});p.email=args[1].email;return true;}
 if(model==='res.users'&&method==='create'){users.push({id:21,share:true,...args[0],partner_id:[100,'Cliente']});return 21;}
 throw Error('Unexpected '+model+'.'+method);
}
const find=async()=>collisions;
const mutation=()=>calls.filter(c=>['write','create','message_post','signup_prepare'].includes(c.method));
async function request(extra={}){return {accion:'acceso_guardar',partner_id:100,user_id:users[0]?.id,email:'new@example.com',revision:(await accessDetail(100,rpc)).revision,...extra};}
reset();assert.equal((await searchAccess('Cli',rpc)).clientes.length,1);await assert.rejects(()=>searchAccess('a',rpc));
reset();let b=await request({ensayo:true});await manageAccess(b,'admin',rpc,find);assert.equal(mutation().length,0);
reset();b=await request();let r=await manageAccess(b,'admin',rpc,find);assert.equal(users[0].login,'new@example.com');assert.equal(p.vat,'12345678');assert.equal(users.length,1);assert.equal(r.usuario_id,20);assert.deepEqual(Object.keys(calls.find(c=>c.method==='write').args[1]).sort(),['email','login']);
reset();b=await request();p.write_date='v2';await assert.rejects(()=>manageAccess(b,'admin',rpc,find),/cambiaron/);assert.equal(mutation().length,0);
reset();b=await request();collisions=[{id:99}];await assert.rejects(()=>manageAccess(b,'admin',rpc,find),/otro acceso/);assert.equal(mutation().length,0);
reset();users[0].share=false;await assert.rejects(()=>accessDetail(100,rpc),/interna/);assert.equal(mutation().length,0);
reset();p.company_id=[1,'Otra'];await assert.rejects(()=>accessDetail(100,rpc));
reset();b=await request();users[0].groups_id=[];await assert.rejects(()=>manageAccess(b,'admin',rpc,find),/perfil/);assert.equal(mutation().length,0);
reset();b=await request({user_id:999});await assert.rejects(()=>manageAccess(b,'admin',rpc,find),/no pertenece/);
reset();p.active=false;b=await request({habilitar:true});await assert.rejects(()=>manageAccess(b,'admin',rpc,find),/archivada/);assert.equal(mutation().length,0);
reset();users=[];b=await request({habilitar:true});r=await manageAccess(b,'admin',rpc,find);const created=calls.find(c=>c.method==='create').args[0];assert.deepEqual(created.groups_id,[[6,0,[10]]]);assert.equal(created.company_id,2);assert.equal('password' in created,false);assert.equal(calls.some(c=>c.method==='action_reset_password'),false);
reset();users[0].active=false;b=await request({habilitar:true});await manageAccess(b,'admin',rpc,find);assert.equal(users[0].active,true);assert.deepEqual(users[0].company_ids,[[4,2]]);
reset();users.push({...users[0],id:21,login:'second@example.com'});b=await request({user_id:null});await assert.rejects(()=>manageAccess(b,'admin',rpc,find),/Elegí/);assert.equal(mutation().length,0);
const o={email:'client@example.com',fichas:[{id:1,name:'Actual',active:true,documento_coincide:true,vat:'123',phone:'+54 341 5550000'},{id:2,name:'Anterior',active:false,vat:false,phone:'3415550000',company_id:false}],usuarios:[{id:9,login:'client@example.com',share:true,active:false,partner_id:[2,'Anterior']}]};
assert.equal(selectCustomer(o,1).usuarios[0].recuperar_desde,2);assert.equal(o.usuarios[0].partner_id[0],2);
for(const change of [{active:true},{share:false}]){const copy=structuredClone(o);Object.assign(copy.usuarios[0],change);assert.equal(selectCustomer(copy,1).usuarios[0].recuperar_desde,undefined);}
for(const change of [{active:true},{phone:'9999999999'},{vat:'987'}]){const copy=structuredClone(o);Object.assign(copy.fichas[1],change);assert.equal(selectCustomer(copy,1).usuarios[0].recuperar_desde,undefined);}
assert.throws(()=>selectCustomer(o,999));
console.log('Gestión de accesos: búsqueda, edición, activación, duplicados, concurrencia, permisos y recuperación archivada verificados.');
