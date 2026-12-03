import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { BrandMark, Glyph } from '../../src/studio/Controls';
import { ThemeSelect } from '../../src/studio/Theme';
import { ComponentBoard } from '../../src/studio/ComponentBoard';
import { ShellHeader, ShellLocation, ShellNavbar, ShellNavGroup, ShellSidebar, useNarrow, useResizeFocus } from '../../src/workspace/Navigation';
import { Modal, isAvailableFocusTarget } from '../../src/workspace/Overlays';
import { WebPageRenderer } from '../../src/web-page/WebPageRenderer';
import type { EditableWebPage } from '../../src/web-page/component-page';
import type { WebPageDocumentSummary as Doc } from '../../src/projects/web-page-repository.dto';
import { dispatch, openPage, parseLocator, readPage, type Confirmed, type Locator } from './client';
import type { SiteView } from './SiteStudio';

const nav = [
  [['Главная','home']],
  [['Все проекты','grid'],['Мои проекты','folder'],['Доступные мне','panel'],['Избранное','spark'],['Недавние','history']],
  [['Дизайн-системы','layers'],['Медиатека','window'],['Репозитории','folder'],['Figma','controls'],['Skills','ruler']],
  [['Корзина','list'],['Настройки','controls']],
] as const;
const concepts: Record<string,string> = {
  'Доступные мне':'Здесь появятся проекты, к которым вас пригласили. Выдача прав доступа запланирована.',
  'Медиатека':'Библиотека изображений и других ресурсов проекта запланирована.',
  'Репозитории':'Здесь можно будет подключить репозиторий и выбрать источник проекта.',
  'Figma':'Импорт из Figma и обновление связанных макетов запланированы.',
  'Skills':'Здесь будут доступны навыки для конкретного проекта. Сейчас Skills используются командой разработки.',
  'Корзина':'Удаление и восстановление проектов появятся после поддержки этих операций в хранилище.',
};
const creationPlans=['Создать с ИИ','Пустой проект','Импорт из Figma','Подключение GitHub','Импорт сайта','Создание из шаблона'];
const date=(n?:number)=>n?new Intl.DateTimeFormat('ru',{day:'numeric',month:'short',year:'numeric'}).format(n):'Дата неизвестна';
const pagesLabel=(n:number)=>n+' '+(n%10===1 && n%100!==11?'страница':n%10>=2&&n%10<=4&&!(n%100>=12&&n%100<=14)?'страницы':'страниц');
type Prefs={names:Record<string,string>;anchors:Record<string,string>;stars:string[]; seen:Record<string,number>; modified:Record<string,{date:number;revision:string}>; view:'grid'|'list'};
const blank:Prefs={names:{},anchors:{},stars:[],seen:{},modified:{},view:'grid'};
export type StudioTarget = { locator:Locator; doc?:Doc; view:SiteView; title:string };
export type StudioActivity = { dirty:boolean; protectedWork:boolean; busy:boolean };
export type LibraryReceipt = { revision:Confirmed['revision']; firstDocument?:string; date:number };
type Props = {
  createTitle: string;
  onCreateTitleChange: (title: string) => void;
  requiresReauth: boolean;
  restoreCreate: boolean;
  onCancelCreate: () => void;
  token:string; documents:readonly Doc[]; listState:'idle'|'loading'|'ready'|'error'; truncated:boolean;
  busy:boolean; createBlocked:boolean; refresh:()=>void; feedback:ReactNode; create:(name:string)=>boolean; signOut:()=>void;
  receipt?:LibraryReceipt;
  studio:(target:StudioTarget,visible:boolean,projectName:string,back:()=>void,close:()=>void,
    report:(id:string,activity:StudioActivity)=>void,acknowledge:(receipt:LibraryReceipt)=>void)=>ReactNode;
};

export function Library({createTitle,onCreateTitleChange,requiresReauth,restoreCreate,onCancelCreate,token,documents,listState,truncated,busy,createBlocked,refresh,feedback,create,signOut,receipt,studio}:Props){
 const [section,S]=useState('Главная'),[drawer,D]=useState(false),[dialog,M]=useState(''),[menu,K]=useState(''),[name,N]=useState('');
 const [query,Q]=useState(''),[sort,T]=useState('name'),[filter,F]=useState('all'),[prefs,P]=useState(blank);
 const [brief,B]=useState(''),[sent,U]=useState<string[]>([]),[active,A]=useState(''),[tabs,H]=useState<Record<string,StudioTarget>>({});
 const [activity,setActivity]=useState<Record<string,StudioActivity>>({});
 const [notice,J]=useState(''),[covers,C]=useState<Record<string,EditableWebPage>>({});
 const [locatorText,setLocatorText]=useState(''),[locatorError,setLocatorError]=useState('');
 const [createError,setCreateError]=useState(false);
 const narrow = useNarrow();
 const createStatusId = useId();
 const createInput = useRef<HTMLInputElement>(null);
 const createButton = useRef<HTMLButtonElement>(null);
 const createInvoker = useRef<HTMLButtonElement>(null);
 const createReturnFocus = useRef<HTMLElement>(null);
 const openStudiosTitle=useId();
 const dirty=(id:string)=>activity[id]?.dirty??false;
 const focusHeading=useRef<HTMLHeadingElement>(null), menuTrigger=useRef<HTMLButtonElement|null>(null);
 const drawerTrigger = useRef<HTMLButtonElement>(null);
 const attachDesktopRail = useResizeFocus(narrow, drawerTrigger);
 const attachDrawerTrigger = useResizeFocus(!narrow, focusHeading, drawerTrigger);
 useEffect(() => { if (!narrow) D(false); }, [narrow]);
 const coverKeysSeen=useRef(new Set<string>()), coverAbort=useRef<AbortController>(null);
 const opener=useRef<{projectId:string; buttonId:string}>(null);
 const libraryFrame = useRef<HTMLDivElement>(null);
 const navigationFocusFrame = useRef<number | null>(null);
 const cancelNavigationFocus = useCallback(() => {
   if (navigationFocusFrame.current === null) return;
   cancelAnimationFrame(navigationFocusFrame.current);
   navigationFocusFrame.current = null;
 }, []);
 useEffect(() => cancelNavigationFocus, [cancelNavigationFocus]);

 function scheduleNavigationFocus(area: () => HTMLElement | null, resolve: (host: HTMLElement) => HTMLElement | null | undefined, previous?: Element | null) {
   cancelNavigationFocus();
   const frame = requestAnimationFrame(() => {
     if (navigationFocusFrame.current !== frame) return;
     navigationFocusFrame.current = null;
     const host = area();
     if (!isAvailableFocusTarget(host)) return;
     const focused = host.ownerDocument.activeElement;
     if (isAvailableFocusTarget(focused) && focused !== previous) return;
     const target = resolve(host);
     if (isAvailableFocusTarget(target) && host.contains(target)) target.focus();
   });
   navigationFocusFrame.current = frame;
 }
 const projects=useMemo(()=>{const groups=new Map<string,Doc[]>();for(const d of documents){const id=d.revision.projectId;if(!groups.has(id))groups.set(id,[]);groups.get(id)!.push(d)}
 return [...groups].map(([id,docs])=>{const doc=docs.find(d=>d.documentId===prefs.anchors[id])??docs[0];return {id,doc,docs,title:prefs.names[id]??doc.title}});},[documents,prefs.anchors,prefs.names]);
 useEffect(()=>{const unseen=projects.filter(p=>!prefs.anchors[p.id]);if(unseen.length)P(old=>({...old,anchors:{...Object.fromEntries(unseen.map(p=>[p.id,p.doc.documentId])),...old.anchors}}))},[projects]);
 const coverKeys=projects.map(p=>p.doc.revisionId).join('|');
 useEffect(()=>{
   if(active || busy || listState !== 'ready')return;
   const controller=new AbortController();
   coverAbort.current=controller;
   const keys=new Set(projects.map(p=>p.doc.revisionId));
   for (const key of coverKeysSeen.current) if (!keys.has(key)) coverKeysSeen.current.delete(key);
   C(previous=>Object.fromEntries(Object.entries(previous).filter(([key])=>keys.has(key))));
   void (async()=>{
     for (const {doc} of projects) {
       if (controller.signal.aborted) return;
       const key=doc.revisionId;
       if (coverKeysSeen.current.has(key)) continue;
       try {
         const result=await openPage(await dispatch(token,readPage(doc),false,controller.signal),doc);
         if (controller.signal.aborted) return;
         if (result.confirmed.revisionId===key && result.confirmed.sha256===doc.sha256) {
           coverKeysSeen.current.add(key);
           C(previous=>({...previous,[key]:result.page}));
         }
       } catch { /* A failed cover read never prevents opening a project. */ }
     }
   })();
   return ()=>controller.abort();
 },[coverKeys,token,active,busy,listState]);
 const acknowledge=useCallback((event:LibraryReceipt)=>{
   const {projectId,id}=event.revision;
   P(old=>({...old,anchors:event.firstDocument?{...old.anchors,[projectId]:event.firstDocument}:old.anchors,
     modified:{...old.modified,[projectId]:{date:event.date,revision:id}}}));
 },[]);
 useEffect(()=>{if(receipt) acknowledge(receipt)},[receipt,acknowledge]);
 const report=useCallback((id:string,next:StudioActivity)=>{
   setActivity(old=>{
     const previous=old[id];
     return previous?.dirty===next.dirty && previous?.protectedWork===next.protectedWork && previous?.busy===next.busy
       ? old : {...old,[id]:next};
   });
 },[]);
 const protectedWork=busy||createBlocked||Object.values(activity).some(item=>item.protectedWork)||!!brief.trim()||sent.length>0;
 const hasCreateDraft=Boolean(createTitle);
 useEffect(()=>{
   if(!protectedWork&&!hasCreateDraft)return;
   const warn=(e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue=''};
   window.addEventListener('beforeunload',warn);
   return()=>window.removeEventListener('beforeunload',warn);
 },[protectedWork,hasCreateDraft]);
 function go(s:string, moveFocus=true){
   // Closing the native drawer can restore its own trigger before the section receives focus.
   const previous = drawer ? drawerTrigger.current : document.activeElement;
   S(s);Q('');F('all');D(false);K('');J('');
   if (moveFocus) scheduleNavigationFocus(() => libraryFrame.current, () => focusHeading.current, previous);
   else cancelNavigationFocus();
 }
 const cannotOpen=busy || Object.values(activity).some(item=>item.busy);
 function openTarget(target:StudioTarget,buttonId?:string){
   if (cannotOpen) return;
   coverAbort.current?.abort();
   const id=target.locator.revision.projectId;
   opener.current={projectId:id,buttonId:buttonId??'open-'+id};
   H(old=>old[id]?old:{...old,[id]:target});
   P(old=>({...old,seen:{...old.seen,[id]:Date.now()}}));
   A(id);K('');
   scheduleNavigationFocus(
     () => libraryFrame.current?.ownerDocument.getElementById('studio-'+id) ?? null,
     host => host.querySelector<HTMLElement>('h1'),
   );
 }
 function open(doc:Doc){openTarget({locator:doc,doc,view:'editor',title:doc.title})}
 function openHistorical(event:FormEvent){
   event.preventDefault();
   const locator=parseLocator(locatorText);
   if(!locator){setLocatorError('Проверьте ссылку на ревизию.');return}
   if(tabs[locator.revision.projectId]){
     setLocatorError('Закройте открытую Studio этого проекта, прежде чем открыть историческую ревизию.');
     return;
   }
   setLocatorError('');
   openTarget({locator,view:'editor',title:'Историческая ревизия'});
 }
 function back(){
   A('');refresh();
   const source=opener.current;
   scheduleNavigationFocus(() => libraryFrame.current, host => {
     const doc = host.ownerDocument;
     const launchers = source ? [source.buttonId, 'resume-'+source.projectId, 'open-'+source.projectId] : [];
     return launchers.map(id => doc.getElementById(id))
       .find(target => isAvailableFocusTarget(target) && host.contains(target)) ?? focusHeading.current;
   });
 }
 function close(id:string){
   H(old=>Object.fromEntries(Object.entries(old).filter(([key])=>key!==id)));
   setActivity(old=>Object.fromEntries(Object.entries(old).filter(([key])=>key!==id)));
   back();
 }
 function star(id:string){P(p=>({...p,stars:p.stars.includes(id)?p.stars.filter(x=>x!==id):[...p.stars,id]}));K('');menuTrigger.current?.focus()}
 useEffect(()=>{if(!menu)return;const close=(e:PointerEvent)=>{if(!(e.target as Element).closest('.lib-more'))K('')};const key=(e:KeyboardEvent)=>{if(e.key==='Escape'){K('');menuTrigger.current?.focus()}};document.addEventListener('pointerdown',close);document.addEventListener('keydown',key);return()=>{document.removeEventListener('pointerdown',close);document.removeEventListener('keydown',key)}},[menu]);
 const navItems=<>{nav.map((group,i)=><ShellNavGroup key={i}>{group.map(([label,icon])=><button key={label} aria-current={section===label?'page':undefined} onClick={()=>go(label)}>
 <Glyph name={icon}/><span>{label}</span>{concepts[label]&&<small aria-label="Запланировано">план</small>}</button>)}</ShellNavGroup>)}</>;
 useEffect(()=>{if(truncated&&sort==='pages')T('name')},[truncated,sort]);
 const when=(p:typeof projects[number])=>prefs.modified[p.id]?.revision===p.doc.revision.id?prefs.modified[p.id].date:0;
 const filtered=projects.filter(p=>(section!=='Избранное'||prefs.stars.includes(p.id))&&(section!=='Недавние'||prefs.seen[p.id])&&
   (filter==='all'||(filter==='draft'?dirty(p.id):!dirty(p.id)))&&[p.title,...p.docs.map(d=>d.title)].some(s=>s.toLocaleLowerCase('ru').includes(query.trim().toLocaleLowerCase('ru'))))
 .sort((a,b)=>(section==='Недавние'?(prefs.seen[b.id]||0)-(prefs.seen[a.id]||0):sort==='modified'?when(b)-when(a):sort==='pages'&&!truncated?b.docs.length-a.docs.length:0)||a.title.localeCompare(b.title,'ru'));
 const cards=(items:typeof projects)=><div className={'lib-projects '+(section==='Главная'?'grid':prefs.view)}>{items.map(({id,doc,docs,title})=>{
 const idx=[...id].reduce((v,c)=>v+c.charCodeAt(0),0),cover=covers[doc.revisionId],fav=prefs.stars.includes(id);
 return <article key={id} className="lib-card">
 <div className={'lib-cover tone-'+idx%3} aria-hidden="true"><div className="lib-paper">{cover?<div className="lib-mini" inert><WebPageRenderer page={cover}/></div>:<span className="lib-placeholder"><Glyph name="window"/></span>}</div></div>
 <button id={'open-'+id} className="lib-project-open" onClick={()=>open(doc)} aria-label={'Открыть проект '+title}>
 <span className="lib-card-data"><span className="lib-kind">Сайт</span><strong>{title}</strong><span className="lib-meta">{truncated?'Неполная выдача':pagesLabel(docs.length)}<i/> {dirty(id)?'Есть правки во вкладке':activity[id]?.protectedWork?'Требуется сверка сохранения':tabs[id]?'Открыт в Studio':'В хранилище'}</span>
 <span className="lib-date">{prefs.modified[id]?.revision===doc.revision.id?'Запись подтверждена в этой вкладке · '+date(prefs.modified[id].date):'Дата изменения неизвестна'}</span></span></button>
 <div className="lib-more"><button className="lib-dots" aria-label={'Действия проекта '+title} aria-expanded={menu===id} onClick={e=>{menuTrigger.current=e.currentTarget;K(menu===id?'':id)}}>···</button>
 {menu===id&&<div className="lib-pop"><button onClick={()=>open(doc)}>Открыть в Studio</button><button onClick={()=>{N(title);M('rename:'+id);K('')}}>Назвать в библиотеке</button><button onClick={()=>star(id)}>{fav?'Убрать из избранного':'В избранное'}</button></div>}</div></article>})}</div>;
 function openCreate(button: HTMLButtonElement) {
   createInvoker.current = button;
   createReturnFocus.current = button;
   setCreateError(false);
   M('create');
 }
 function cancelCreate() {
   const origin = createInvoker.current;
   createReturnFocus.current = origin?.isConnected && origin.getClientRects().length ? origin : createButton.current;
   onCancelCreate();
   M('');
 }
 const canCreate = !busy && !createBlocked;
 function submitCreate(event: FormEvent<HTMLFormElement>) {
   event.preventDefault();
   const heading = createTitle.trim();
   if (!canCreate || !heading) return;
   coverAbort.current?.abort();
   if (!create(heading)) { setCreateError(true); return; }
   createReturnFocus.current = focusHeading.current;
   M('');
   go('Мои проекты', false);
 }
 const isHome=section==='Главная', isLibrary=['Все проекты','Мои проекты','Избранное','Недавние'].includes(section);
 return <><div ref={libraryFrame} className="lib-frame" hidden={!!active}>
 {!narrow && <ShellSidebar ref={attachDesktopRail} label="Разделы Workspace">
   <div className="zs-shell-rail-heading lib-brand"><BrandMark />ЗАРЯ</div>
   <ShellNavbar label="Рабочее пространство">{navItems}</ShellNavbar>
 </ShellSidebar>}
 <main className="lib-main">
 <ShellHeader identity={<>
   {narrow && <button ref={attachDrawerTrigger} type="button" className="z-button zs-shell-icon" data-menu-trigger
     aria-label="Открыть навигацию" aria-haspopup="dialog" aria-expanded={drawer} onClick={() => D(true)}><Glyph name="panel" /></button>}
   <ShellLocation section={section} />
 </>} theme={<ThemeSelect />} actions={
   <button className="z-button z-primary" ref={createButton} disabled={!canCreate} onClick={event => openCreate(event.currentTarget)}>
     <Glyph name="plus" />Создать проект
   </button>
 } />
 <div className="lib-body"><h1 ref={focusHeading} tabIndex={-1}>{isHome?'С чего начнём?':section}</h1>
 {feedback}
 {Object.keys(tabs).length>0&&<section className="lib-open-studios" aria-labelledby={openStudiosTitle}>
   <h2 id={openStudiosTitle}>Открытые Studio</h2>
   <ul>{Object.entries(tabs).map(([id,target])=>{
     const title=prefs.names[id]??target.title;
     const status=dirty(id)?'Есть правки во вкладке':activity[id]?.protectedWork?'Требуется сверка сохранения':null;
     return <li key={id}>
       <button id={'resume-'+id} type="button" className="z-button" aria-label={'Продолжить проект '+title}
         aria-describedby={status?'resume-status-'+id:undefined} disabled={cannotOpen}
         onClick={()=>openTarget(target,'resume-'+id)}>
         <Glyph name="window"/><span>{title}</span><Glyph name="forward"/>
       </button>
       {status&&<small id={'resume-status-'+id}>{status}</small>}
     </li>;
   })}</ul>
 </section>}
 {isHome&&<><form className="lib-compose" onSubmit={e=>{e.preventDefault();if(brief.trim()){U(old=>[...old,brief.trim()]);B('')}}}>
 <label className="z-sr" htmlFor="lib-request">Задача для проекта</label><textarea id="lib-request" maxLength={4000} value={brief} onChange={e=>B(e.target.value)} placeholder="Опишите сайт или задачу для проекта…" onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();e.currentTarget.form?.requestSubmit()}}}/>
 <div><small><Glyph name="chat"/>Демо-чат · без подключения к ИИ</small><button type="submit" disabled={!brief.trim()} className="z-button" aria-label="Добавить запрос">↑</button></div></form>
 {sent.map((text,index)=><div key={index} className="lib-brief" role="status"><strong>Задача в этой вкладке</strong><p>{text}</p><button className="z-button" onClick={()=>{B(text);U(old=>old.filter((_,i)=>i!==index))}} disabled={!!brief}>Вернуть в поле</button> <button type="button" className="z-button" onClick={()=>U(old=>old.filter((_,i)=>i!==index))}>Убрать задачу</button></div>)}
 <div className="lib-subhead"><h2>Проекты</h2><button onClick={()=>go('Все проекты')}>Все проекты →</button></div></>}
 {isLibrary&&<div className="lib-tools" role="group" aria-label="Поиск и фильтры"><label className="lib-search"><span aria-hidden="true">⌕</span><input type="search" aria-label="Поиск проектов" value={query} onChange={e=>Q(e.target.value)} placeholder="Название проекта или страницы"/></label>
 <select aria-label="Состояние проекта" value={filter} onChange={e=>F(e.target.value)}><option value="all">Все состояния</option><option value="draft">Есть правки</option><option value="clean">Без локальных правок</option></select>
 <select aria-label="Сортировка" value={sort} onChange={e=>T(e.target.value)}><option value="name">По названию</option><option value="modified">По последней записи</option><option value="pages" disabled={truncated}>По числу страниц</option></select>
 <div className="lib-switch" role="group" aria-label="Вид библиотеки">{(['grid','list'] as const).map(v=><button key={v} aria-label={v==='grid'?'Сетка':'Список'} aria-pressed={prefs.view===v} onClick={()=>P(p=>({...p,view:v}))}><Glyph name={v}/></button>)}</div></div>}
 {(isHome||isLibrary)&&<>{listState==='loading'?<p role="status">Загружаем проекты…</p>:listState==='error'?<div role="alert">Не удалось загрузить библиотеку. <button onClick={refresh}>Повторить</button></div>:filtered.length?cards(isHome?filtered.slice(0,3):filtered):<div className="lib-empty"><Glyph name="folder"/><h2>{query||filter!=='all'?'Совпадений нет':section==='Избранное'?'Пока нет избранных проектов':section==='Недавние'?'Здесь будут открытые вами проекты':'Пока нет проектов'}</h2>
 <p>{query||filter!=='all'?'Измените запрос или сбросьте фильтры.':section==='Избранное'?'Добавьте проект через меню карточки.':section==='Недавние'?'Откройте проект из библиотеки.':'Начните с сайта со стартовой страницей.'}</p>
 <button className="z-button" disabled={!query && filter==='all' && section!=='Избранное' && section!=='Недавние' && !canCreate} onClick={event=>{if(query||filter!=='all'){Q('');F('all')}else if(section==='Избранное'||section==='Недавние')go('Все проекты');else openCreate(event.currentTarget)}}>{query||filter!=='all'?'Сбросить фильтры':section==='Избранное'||section==='Недавние'?'Все проекты':'Создать проект'}</button></div>}
 {truncated&&<p role="status">Показана часть документов. Поиск работает по загруженным страницам.</p>}</>}
 {concepts[section]&&<div className="lib-empty"><Glyph name="layers"/><h2>В планах</h2><p>{concepts[section]}</p><button className="z-button" onClick={()=>go('Все проекты')}>К проектам</button></div>}
 {section==='Дизайн-системы'&&<ComponentBoard/>}
 {section==='Настройки'&&<section className="lib-settings"><h2>Оформление</h2><ThemeSelect/><hr/><h2>Синтетическая сессия</h2><p>Избранное, названия карточек и недавние действуют в этой вкладке. Черновики Studio живут в открытой вкладке.</p><button className="z-button" disabled={protectedWork||busy} onClick={signOut}>Выйти из сессии</button>{protectedWork&&<p>{createBlocked?'Сверьте исходную операцию перед выходом.':'Перед выходом завершите работу в открытых Studio или закройте их через подтверждение. Текст на главной можно очистить.'}</p>}</section>}
 {isLibrary&&<details className="live-reference"><summary>Открыть историческую ревизию</summary><form onSubmit={openHistorical}>
 <label>Ссылка на ревизию<textarea maxLength={1024} value={locatorText} onChange={event=>{setLocatorText(event.target.value);setLocatorError('')}} /></label>
 {locatorError&&<p role="alert">{locatorError}</p>}<button className="z-button" disabled={busy||!locatorText.trim()}>Открыть ревизию</button>
 </form></details>}
 <div role="status">{notice}</div></div></main>
 <Modal open={narrow && drawer} title="Навигация" onClose={()=>D(false)} returnFocusRef={drawerTrigger} returnFocusFallbackRef={focusHeading}><ShellNavbar label="Рабочее пространство">{navItems}</ShellNavbar></Modal>
 <Modal open={dialog.startsWith('rename:')} title="Название в библиотеке" onClose={()=>M('')} returnFocusRef={menuTrigger} returnFocusFallbackRef={focusHeading}><form className="lib-create" onSubmit={e=>{e.preventDefault();if(!name.trim())return;P(p=>({...p,names:{...p.names,[dialog.slice(7)]:name.trim()}}));M('')}}><label>Название проекта<input maxLength={100} required value={name} onChange={e=>N(e.target.value)}/></label><p>Отображается в этой вкладке. Заголовки страниц сохраняются отдельно.</p><button className="z-button z-primary" disabled={!name.trim()}>Применить название</button></form></Modal>
 <Modal open={(dialog==='create'||restoreCreate)&&!requiresReauth} title="Создать проект" dismissLabel="Отмена"
   onClose={cancelCreate} initialFocusRef={createInput} returnFocusRef={createReturnFocus}>
   <div className="z-modal-body">
     <form className="lib-create" onSubmit={submitCreate}>
       <label>Заголовок первой страницы
         <input ref={createInput} autoComplete="off" required maxLength={100} pattern="[^<>]+" value={createTitle}
           aria-describedby={restoreCreate ? createStatusId : undefined}
           onChange={event=>{onCreateTitleChange(event.target.value);setCreateError(false)}} placeholder="Новый сайт"/>
       </label>
       {restoreCreate&&<p id={createStatusId} role="status">Название сохранено. Продолжите создание проекта</p>}
       <p>Сайт начнётся со страницы события с этим заголовком.</p>
       {createError&&<p role="alert">Введите заголовок обычным текстом длиной до 100 символов.</p>}
       <button type="submit" className="z-button z-primary" disabled={!canCreate||!createTitle.trim()}>Создать сайт</button>
     </form>
     <details className="lib-plans"><summary>Способы создания в планах</summary><ul>{creationPlans.map(x=><li key={x}>{x}</li>)}</ul></details>
   </div>
 </Modal>
 </div>{Object.entries(tabs).map(([id,t])=><div key={id} id={'studio-'+id} data-library-session={id} hidden={id!==active} inert={id!==active}>{studio(t,id===active,prefs.names[id]??t.title,back,()=>close(id),report,acknowledge)}</div>)}</>
}
