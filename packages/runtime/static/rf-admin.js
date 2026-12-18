(function () {
'use strict';
var csrf = null, admin = null, books = [], categories = [];
var $ = function (id) { return document.getElementById(id); };
var labels = { draft: 'مسودة', pending_review: 'بانتظار المراجعة', published: 'منشور', archived: 'مؤرشف', owner: 'مالك المشروع', catalog_admin: 'مشرف مكتبة', catalog_editor: 'محرر كتب', active: 'نشط', suspended: 'موقوف' };
function status(id, message, kind) { var n=$(id); if(!n)return; n.textContent=message||''; n.className='status'+(kind?' '+kind:''); }
function node(tag, cls, text) { var n=document.createElement(tag); if(cls)n.className=cls; if(text!==undefined)n.textContent=text; return n; }
function api(path, options) {
  options=options||{}; options.credentials='same-origin';
  options.headers=Object.assign({},options.headers||{});
  if(csrf && options.csrf!==false) options.headers['X-CSRF-Token']=csrf;
  if(options.json!==undefined){ options.headers['Content-Type']='application/json'; options.body=JSON.stringify(options.json); delete options.json; }
  return fetch(path,options).then(function(r){return r.json().catch(function(){return {};}).then(function(data){if(!r.ok){var e=new Error(data.error||('HTTP '+r.status));e.status=r.status;throw e;}return data;});});
}
function showApp(data) {
  admin=data.admin; csrf=data.csrf||csrf;
  $('who').textContent=admin.username; $('role-label').textContent=labels[admin.role]||admin.role;
  $('login-view').classList.add('hidden'); $('redeem-view').classList.add('hidden'); $('app-view').classList.remove('hidden');
  document.querySelectorAll('.owner-only').forEach(function(n){n.classList.toggle('hidden',admin.role!=='owner');});
  document.querySelectorAll('.manager-only').forEach(function(n){n.classList.toggle('hidden',admin.role==='catalog_editor');});
  loadBooks(); loadCategories();
}
function login(username,password) {
  return api('/api/rf/admin/login',{method:'POST',csrf:false,json:{username:username,password:password}}).then(function(d){showApp(d);});
}
function loadSession() {
  return api('/api/rf/admin/session',{method:'GET',csrf:false}).then(function(d){
    if(d.authenticated){showApp(d);} else {$('login-view').classList.remove('hidden');}
  }).catch(function(){$('login-view').classList.remove('hidden');});
}
function switchTab(tab) {
  ['books','new','categories','admins'].forEach(function(k){$('panel-'+k).classList.toggle('hidden',k!==tab);});
  document.querySelectorAll('[data-tab]').forEach(function(b){b.classList.toggle('active',b.dataset.tab===tab);});
  if(tab==='books')loadBooks(); if(tab==='categories'&&admin.role!=='catalog_editor')loadCategories(); if(tab==='admins'&&admin.role==='owner')loadAdmins();
}
function resetEditor() {
  $('book-form').reset(); $('book-id').value=''; $('book-language').value='ar'; $('book-category').value=''; $('editor-title').textContent='إضافة كتاب جديد'; $('save-book').textContent='حفظ المسودة';
}
function bookPayload() {
  var authors=$('book-authors').value.split(',').map(function(s){return s.trim();}).filter(Boolean);
  var v={title:$('book-title').value.trim(),slug:$('book-slug').value.trim(),authors:authors,language:$('book-language').value.trim()||'ar',description:$('book-description').value.trim(),categoryId:$('book-category').value||null,isbn:$('book-isbn').value.trim()||null,publisher:$('book-publisher').value.trim()||null};
  if($('book-year').value)v.publicationYear=Number($('book-year').value);
  if($('book-pages').value)v.pageCount=Number($('book-pages').value);
  return v;
}
function uploadFile(bookId,kind,file) {
  if(!file)return Promise.resolve();
  return fetch('/api/rf/admin/books/'+encodeURIComponent(bookId)+'/files/'+kind,{method:'PUT',credentials:'same-origin',headers:{'X-CSRF-Token':csrf,'Content-Type':file.type},body:file})
    .then(function(r){return r.json().catch(function(){return {};}).then(function(d){if(!r.ok)throw new Error(d.error||('تعذر رفع '+kind));return d;});});
}
function saveBook(ev) {
  ev.preventDefault(); var button=$('save-book'); button.disabled=true; status('app-status','جارٍ حفظ بيانات الكتاب…');
  var id=$('book-id').value, method=id?'PATCH':'POST', path=id?'/api/rf/admin/books/'+encodeURIComponent(id):'/api/rf/admin/books';
  var metadataSaved=false;
  api(path,{method:method,json:bookPayload()}).then(function(d){
    metadataSaved=true;
    var bookId=id||d.book.id;
    return Promise.all([uploadFile(bookId,'cover',$('cover-file').files[0]),uploadFile(bookId,'pdf',$('pdf-file').files[0])]).then(function(){
      status('app-status','تم حفظ الكتاب والملفات المرفقة.','good'); resetEditor(); switchTab('books');
    });
  }).catch(function(e){
    if(metadataSaved){
      status('app-status','تم حفظ بيانات الكتاب، لكن تعذر رفع أحد الملفات: '+e.message+'؛ لا تُنشئ الكتاب مرة أخرى. يمكنك تعديل المسودة وإعادة رفع الملف بعد التحقق من إعداد مخزن Backblaze B2.','error');
    } else {
      status('app-status','تعذر حفظ بيانات الكتاب: '+e.message,'error');
    }
  }).finally(function(){button.disabled=false;});
}
function editBook(b) {
  $('book-id').value=b.id; $('book-title').value=b.title||''; $('book-slug').value=b.slug||'';
  $('book-authors').value=Array.isArray(b.authors)?b.authors.join(', '):'';
  $('book-language').value=b.language||'ar'; $('book-category').value=b.categoryId||''; $('book-isbn').value=b.isbn||''; $('book-publisher').value=b.publisher||'';
  $('book-year').value=b.publicationYear||''; $('book-pages').value=b.pageCount||''; $('book-description').value=b.description||'';
  $('cover-file').value=''; $('pdf-file').value=''; $('editor-title').textContent='تعديل بيانات الكتاب'; $('save-book').textContent='حفظ التعديلات'; switchTab('new');
}
function actionButton(parent,text,fn,cls) { var b=node('button',cls||'secondary',text); b.type='button'; b.addEventListener('click',fn); parent.appendChild(b); return b; }
function loadBooks() {
  var filter=$('status-filter').value, path='/api/rf/admin/books'+(filter?'?status='+encodeURIComponent(filter):'');
  api(path,{method:'GET'}).then(function(d){
    books=d.books||[]; var list=$('books-list'); list.replaceChildren();
    if(!books.length){list.appendChild(node('div','book muted','لا توجد كتب في هذه القائمة بعد.'));return;}
    books.forEach(function(b){
      var card=node('article','book'), head=node('div','row between');
      head.appendChild(node('h3','',b.title||'بدون عنوان')); head.appendChild(node('span','pill',labels[b.status]||b.status)); card.appendChild(head);
      card.appendChild(node('p','meta',(Array.isArray(b.authors)?b.authors.join('، '):'')+' · '+(b.slug||'')));
      var files=node('p','meta',(b.coverUrl?'غلاف مرفوع':'لا يوجد غلاف')+' · '+(b.pdfUrl?'ملف PDF مرفوع':'لا يوجد PDF')); card.appendChild(files);
      var actions=node('div','actions');
      actionButton(actions,'تعديل',function(){editBook(b);});
      if(b.status==='draft')actionButton(actions,'إرسال للمراجعة',function(){api('/api/rf/admin/books/'+encodeURIComponent(b.id)+'/submit',{method:'POST'}).then(loadBooks).catch(function(e){status('app-status',e.message,'error');});});
      if(admin.role!=='catalog_editor'&&(b.status==='draft'||b.status==='pending_review'))actionButton(actions,'نشر',function(){if(confirm('نشر هذا الكتاب في المكتبة العامة؟'))api('/api/rf/admin/books/'+encodeURIComponent(b.id)+'/publish',{method:'POST'}).then(loadBooks).catch(function(e){status('app-status',e.message,'error');});});
      if(admin.role!=='catalog_editor'&&b.status!=='archived')actionButton(actions,'أرشفة',function(){if(confirm('أرشفة هذا الكتاب؟'))api('/api/rf/admin/books/'+encodeURIComponent(b.id)+'/archive',{method:'POST'}).then(loadBooks).catch(function(e){status('app-status',e.message,'error');});},'danger');
      card.appendChild(actions); list.appendChild(card);
    });
  }).catch(function(e){status('app-status','تعذر تحميل الكتب: '+e.message,'error');});
}
function loadCategories() {
  return api('/api/rf/admin/categories',{method:'GET'}).then(function(d){
    categories=d.categories||[];
    var select=$('book-category'), selected=select.value;
    select.replaceChildren(node('option','','بدون تصنيف')); select.firstChild.value='';
    categories.forEach(function(c){if(c.active){var o=node('option','',c.name);o.value=c.id;select.appendChild(o);}});
    if(selected&&!Array.prototype.some.call(select.options,function(o){return o.value===selected;})){
      var inactive=categories.find(function(c){return c.id===selected;});
      if(inactive){var opt=node('option','',inactive.name+' (غير نشط)');opt.value=inactive.id;select.appendChild(opt);}
    }
    var list=$('categories-list'); if(!list)return; list.replaceChildren();
    if(!categories.length){list.appendChild(node('div','book muted','لا توجد تصنيفات بعد.'));return;}
    categories.forEach(function(cat){
      var card=node('article','book'), head=node('div','row between');
      head.appendChild(node('strong','',cat.name)); head.appendChild(node('span','pill',cat.active?'نشط':'متوقف'));
      card.appendChild(head); card.appendChild(node('p','meta',cat.slug+' · ترتيب '+cat.sortOrder));
      var actions=node('div','actions');
      actionButton(actions,'تعديل',function(){
        $('category-id').value=cat.id; $('category-name').value=cat.name; $('category-slug').value=cat.slug;
        $('category-order').value=cat.sortOrder; $('category-editor-title').textContent='تعديل التصنيف';
        $('save-category').textContent='حفظ التعديلات'; $('category-name').focus();
        $('panel-categories').scrollIntoView({behavior:'smooth',block:'start'});
      });
      actionButton(actions,cat.active?'إيقاف':'تفعيل',function(){
        api('/api/rf/admin/categories/'+encodeURIComponent(cat.id),{method:'PATCH',json:{active:!cat.active}})
          .then(loadCategories).catch(function(e){status('category-status','تعذر تحديث التصنيف: '+e.message,'error');});
      },cat.active?'danger':'secondary');
      card.appendChild(actions); list.appendChild(card);
    });
  }).catch(function(e){status('category-status','تعذر تحميل التصنيفات: '+e.message,'error');});
}
function resetCategoryEditor() {
  $('category-form').reset(); $('category-id').value=''; $('category-order').value='0';
  $('category-editor-title').textContent='إضافة تصنيف'; $('save-category').textContent='حفظ التصنيف';
}
function saveCategory(ev) {
  ev.preventDefault();
  var id=$('category-id').value, payload={name:$('category-name').value.trim(),slug:$('category-slug').value.trim(),sortOrder:Number($('category-order').value||0),active:true};
  var path='/api/rf/admin/categories'+(id?'/'+encodeURIComponent(id):'');
  api(path,{method:id?'PATCH':'POST',json:payload}).then(function(){
    status('category-status','تم حفظ التصنيف.','good'); resetCategoryEditor(); return loadCategories();
  }).catch(function(e){status('category-status','تعذر حفظ التصنيف: '+e.message,'error');});
}
function loadAdmins() {
  api('/api/rf/admin/admins',{method:'GET'}).then(function(d){
    var list=$('admins-list'); list.replaceChildren();
    (d.admins||[]).forEach(function(a){
      var card=node('article','admin'), top=node('div','row between');
      top.appendChild(node('strong','',a.username)); top.appendChild(node('span','pill',labels[a.role]+' · '+labels[a.status])); card.appendChild(top);
      if(a.role!=='owner'){
        var row=node('div','actions');
        var role=node('select'); [['catalog_editor','محرر كتب'],['catalog_admin','مشرف مكتبة']].forEach(function(v){var o=node('option','',v[1]);o.value=v[0];role.appendChild(o);});role.value=a.role;row.appendChild(role);
        actionButton(row,'حفظ الصلاحية',function(){api('/api/rf/admin/admins/'+encodeURIComponent(a.admin_id),{method:'PATCH',json:{role:role.value}}).then(loadAdmins).catch(function(e){status('app-status',e.message,'error');});});
        actionButton(row,a.status==='active'?'إيقاف':'إعادة تفعيل',function(){api('/api/rf/admin/admins/'+encodeURIComponent(a.admin_id),{method:'PATCH',json:{status:a.status==='active'?'suspended':'active'}}).then(loadAdmins).catch(function(e){status('app-status',e.message,'error');});},a.status==='active'?'danger':'secondary');
        card.appendChild(row);
      } list.appendChild(card);
    });
  }).catch(function(e){status('app-status','تعذر تحميل المشرفين: '+e.message,'error');});
}
$('login-form').addEventListener('submit',function(e){e.preventDefault();status('login-status','جارٍ التحقق…');login($('username').value,$('password').value).catch(function(err){status('login-status','تعذر الدخول: '+err.message,'error');});});
$('redeem-form').addEventListener('submit',function(e){e.preventDefault();api('/api/rf/admin/invites/redeem',{method:'POST',csrf:false,json:{invite:new URLSearchParams(location.search).get('invite'),username:$('new-username').value,password:$('new-password').value}}).then(function(){history.replaceState(null,'',location.pathname);$('redeem-view').classList.add('hidden');$('login-view').classList.remove('hidden');status('login-status','تم إنشاء الحساب. يمكنك تسجيل الدخول الآن.','good');}).catch(function(err){status('redeem-status','تعذر تفعيل الدعوة: '+err.message,'error');});});
$('book-form').addEventListener('submit',saveBook); $('cancel-edit').addEventListener('click',resetEditor);
$('status-filter').addEventListener('change',loadBooks);
document.querySelectorAll('[data-tab]').forEach(function(b){b.addEventListener('click',function(){switchTab(b.dataset.tab);});});
$('logout').addEventListener('click',function(){api('/api/rf/admin/logout',{method:'POST'}).finally(function(){csrf=null;admin=null;$('app-view').classList.add('hidden');$('login-view').classList.remove('hidden');});});
$('create-invite').addEventListener('click',function(){api('/api/rf/admin/invites',{method:'POST',json:{role:$('invite-role').value}}).then(function(d){var link=location.origin+location.pathname+'?invite='+encodeURIComponent(d.invite);$('invite-result').textContent='رابط الدعوة (صالح 48 ساعة): '+link;}).catch(function(e){status('invite-result','تعذر إنشاء الدعوة: '+e.message,'error');});});
$('refresh-admins').addEventListener('click',loadAdmins);
$('category-form').addEventListener('submit',saveCategory);
$('cancel-category').addEventListener('click',resetCategoryEditor);
$('refresh-categories').addEventListener('click',loadCategories);
var invite=new URLSearchParams(location.search).get('invite');
if(invite){$('login-view').classList.add('hidden');$('redeem-view').classList.remove('hidden');}else{loadSession();}
})();