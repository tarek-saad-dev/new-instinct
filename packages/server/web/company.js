// Owner dashboard. The server owns recipients, versions and workflow transitions.
export function companyView(root,{h,api,toast,projects,current}){
  if(root.dataset.view==="company"&&root.childElementCount)return;
  root.dataset.view="company";
  if(!projects.length){root.replaceChildren(h("p",{},"أنشئ مشروعًا أولًا"));return;}
  const el=(tag,...kids)=>h(tag,{},...kids);
  const action=(label,fn,main=false)=>h("button",{type:"button",class:main?"main":"",onclick:async e=>{
    const btn=e.currentTarget;btn.disabled=true;
    try{await fn();}catch(err){toast(err.message);}finally{btn.disabled=false;}
  }},label);
  const row=(...k)=>h("div",{class:"tm-row"},...k);
  const status={intake:"طلب عميل",queued:"في الطابور",running:"قيد العمل",blocked:"يحتاج قرار",review:"مراجعة المالك",approved:"معتمد",sending:"جارٍ الإرسال",submitted:"أُرسل للقناة",uncertain:"الإرسال غير مؤكد",closed:"مغلق"};
  const pick=h("select",{"aria-label":"المشروع"},...projects.map(p=>h("option",{value:p.id,selected:p.id===current},p.name)));
  const brief=h("textarea",{rows:3,maxlength:4000,placeholder:"مثال: حضّر حملة حجز لـ CUT بخمس أفكار ونصوص جاهزة للتصوير", "aria-label":"تكليف مدير العمليات"});
  const board=el("div"),config=el("div"),counts=row(),pager=row(),summary=row();
  const wrap=h("div",{class:"tm",dir:"rtl"},
    row(el("h2","فريق العمل"),pick,action("تحديث",()=>refresh(true))),
    summary,
    el("small","اختار المشروع ثم سلّم التكليف لمدير العمليات. الفريق يجهز مسودات ويتبادل الملاحظات. التنفيذ وإرسال الردود يحتاجان اعتمادك."),
    h("div",{class:"tm-box"},brief,row(action("وزّع على الفريق",async()=>{
      const text=brief.value;if(!text.trim())return;
      await post({op:"new",text});brief.value="";
    },true),el("small","حتى 4 متخصصين لكل طلب · مراجعة جودة · موجز للفريق"))),
    config,counts,board,pager);
  root.replaceChildren(wrap);
  let offset=0,seq=0,prev="",timer;
  const open=()=>root.contains(wrap)&&root.isConnected;
  pick.onchange=()=>{offset=0;prev="";brief.value="";board.replaceChildren();config.replaceChildren();refresh(true);};
  async function post(body){
    const project=pick.value;
    await api("company",{...body,project});
    if(open()&&pick.value===project)await refresh(true);
  }
  function settings(d){
    const details=el("details",el("summary","الموظفون والموديلات · "+Object.keys(d.roles).length+" أدوار"));
    for(const [key,[name,job]] of Object.entries(d.roles)){
      const sel=h("select",{"aria-label":name,onchange:e=>post({op:"route",role:key,spec:e.target.value}).catch(err=>toast(err.message))},
        h("option",{value:""},"موديل Instinct الحالي"),...d.models.map(m=>h("option",{value:m,selected:m===d.routes[key]},m)));
      details.append(row(h("b",{title:job},name),sel));
    }
    details.append(el("small","اختيارات المشروع تنطبق على الطلبات الجديدة والمستأنفة. ظهور موديل في القائمة لا يؤكد اتصال حساب بعينه."));
    const clients=el("details",el("summary","عملاء واتساب · "+(d.whatsapp?"القناة مهيأة":"القناة غير مهيأة")));
    if(d.whatsapp){
      const number=h("input",{type:"tel",dir:"ltr",placeholder:"+20…","aria-label":"رقم العميل"});
      clients.append(el("small","رسائل الأرقام المرتبطة تتحول لصندوق الطلبات وتنتظر قبولك. لا تربط رقم المالك. الردود نصية فقط."),
        row(number,action("ربط بالمشروع",()=>post({op:"bind",phone:number.value}))),
        ...d.contacts.map(phone=>row(el("bdi",phone),action("فصل",()=>post({op:"unbind",phone})))));
    }
    config.replaceChildren(details,clients);
  }
  function card(o,d){
    const name=key=>d.roles[key]?.[0]||({client:"العميل",owner:"المالك"})[key]||key;
    const send=(op,text)=>post({op,id:o.id,version:o.version,text});
    const ask=(op,msg)=>{const value=prompt(msg);if(value?.trim())return send(op,value);};
    const bar=row();
    const card=h("article",{class:"tm-box"},
      row(h("b",{class:"tm-pill"},status[o.state]),el("bdi",o.client||"طلب داخلي"),el("small","جولة "+o.round+" · "+o.id.slice(0,6))),
      el("strong",o.brief),
      o.todo.length&&["running","queued","blocked"].includes(o.state)?el("small","الدور التالي · "+o.todo.map(name).join(" ← ")):null,
      o.reason?el("p",o.reason):null,
      ...Object.entries(o.plan).map(([k,t])=>row(el("b",name(k)),el("span",t))),
      o.task?el("p","Instinct · "+o.task+" · "+(o.taskState||"راجع المهام")):null);
    const log=el("details",el("summary","المراسلات والتسليمات ("+o.notes.length+")"));
    for(const n of o.notes){
      let text=n.text;
      try{const parsed=JSON.parse(text);text=parsed.notes|| (parsed.plan?Object.values(parsed.plan).join("\n"):text);}catch{}
      log.append(el("b",name(n.by)),el("small"," · "+new Date(n.at).toLocaleTimeString("en-GB")+" "+(n.model||"")),el("p",text));
    }
    card.append(log);
    if(o.draft)card.append(el("b","نص التسليم"),el("p",o.draft));
    if(o.state==="intake"||o.state==="blocked")bar.append(action(o.state==="blocked"?"استئناف":"قبول وتوزيع",()=>send("start"),true));
    if(["review","approved","submitted"].includes(o.state))bar.append(action("طلب تعديل",()=>ask("revise","اكتب التعديلات للفريق")));
    if(["blocked","review","approved"].includes(o.state)&&!o.task)bar.append(action("إرفاق نتيجة خارجية",()=>ask("handoff","أضف نتيجة أو رابط عمل من Muse أو ElevenLabs أو أدوات التطوير للمراجعة")));
    if(o.state==="review"){
      const draft=h("textarea",{value:o.draft,rows:5,maxlength:4000,"aria-label":"مسودة التسليم"});
      const files=h("select",{"aria-label":"ملف معتمد من المشروع"},el("option","بدون مرفق"),
        ...d.files.map(f=>h("option",{value:f.revision},f.label)));
      card.append(draft);
      if(o.client)card.append(el("small","ملف معتمد حتى 16 MB · مع الملف اختصر النص إلى 1000 حرف"),files);
      bar.append(action("اعتماد التسليم",()=>post({op:"approve",id:o.id,version:o.version,text:draft.value,
        revisionId:files.selectedIndex>0?files.value:undefined}),true));
    }
    if(o.file)card.append(el("p","المرفق · "+o.file.label));
    if(o.state==="approved"&&o.client)bar.append(action("إرسال على واتساب",()=>confirm("إرسال إلى "+o.client+"؟\n"+(o.file?.label||"بدون مرفق")+"\n"+o.draft)&&send("send",o.draft),true));
    if(o.state==="approved"&&!o.client&&!o.task)bar.append(action("تكليف Instinct بالتنفيذ",()=>ask("dispatch","اكتب أمر التنفيذ المعتمد بنفسك. ستجده في تبويب المهام."),true));
    if(o.state==="uncertain")bar.append(action("توثيق نتيجة الفحص",()=>ask("reconcile","تحقق من المحادثة وسجّل النتيجة لإغلاق الطلب")));
    if(!["closed","sending","uncertain"].includes(o.state))bar.append(action("إغلاق",()=>confirm("إغلاق الطلب؟ أي مهمة Instinct منفصلة تظل في تبويب المهام.")&&send("close")));
    card.append(bar);return card;
  }
  async function refresh(force=false){
    const id=++seq;clearTimeout(timer);
    try{
      const [d,all]=await Promise.all([api("company?project="+encodeURIComponent(pick.value)+"&offset="+offset),api("company/overview")]);
      if(!open()||seq!==id)return;
      summary.replaceChildren(...all.projects.filter(x=>projects.some(p=>p.id===x.project)).map(x=>
        action(projects.find(p=>p.id===x.project).name+" · "+x.active+" نشط · "+x.waiting+" بانتظارك",()=>{
          if(pick.value!==x.project){pick.value=x.project;pick.onchange();}
        },pick.value===x.project)));
      if(force||!config.firstChild)settings(d);
      const key=JSON.stringify([d.files,d.orders.map(o=>[o.id,o.version,o.taskState])]);
      if(key!==prev){
        const old=new Map([...board.children].map(c=>[c.dataset.key,c]));
        const cards=d.orders.map(o=>{
          const k=o.id+":"+o.version+":"+o.taskState;
          const c=old.get(k)||card(o,d);c.dataset.key=k;
          const selector=c.querySelector("select");
          if(selector&&JSON.stringify(d.files)!==selector.dataset.files){
            const selected=selector.selectedIndex>0?selector.value:"";
            selector.replaceChildren(el("option","بدون مرفق"),...d.files.map(f=>h("option",{value:f.revision,selected:f.revision===selected},f.label)));
            selector.dataset.files=JSON.stringify(d.files);
          }
          return c;
        });
        if(!force&&board.contains(document.activeElement))return;
        board.replaceChildren(...(cards.length?cards:[el("p","مفيش طلبات هنا لسه. ابدأ بأول تكليف للفريق.")]));
        counts.replaceChildren(el("b","طلبات المشروع"),el("small","بانتظارك في الصفحة · "+d.orders.filter(o=>["review","blocked","intake","uncertain"].includes(o.state)).length));
        pager.replaceChildren();
        if(offset)pager.append(action("الأحدث",()=>{offset-=20;return refresh();}));
        if(cards.length===20)pager.append(action("الأقدم",()=>{offset+=20;return refresh();}));
        prev=key;
      }
    }catch(e){if(open())toast(e.message);}
    finally{if(open()&&id===seq)timer=setTimeout(()=>{if(open())refresh();},4000);}
  }
  refresh(true);
}
