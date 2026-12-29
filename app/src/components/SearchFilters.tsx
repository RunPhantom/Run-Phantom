import { useEffect, useId, useRef, useState } from "react";
import type { SearchFilterField } from "../../../src/search-protocol";
import { ChevronDown, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { canonicalSearchQuery, FILTER_FIELDS, FILTER_OPERATORS, STATUS_FILTER_OPTIONS, TEAM_STATUS_FILTER_OPTIONS, numericFilter, readSearchHistory, safeSearchHistory, saveSearchHistory, uiSearchFilter } from "../utils/search-state";

interface Props {
  query: string; onChange: (value:URLSearchParams)=>void; scopeKey: string; team?:boolean;
  /** Bump after the page itself records a search, so the recent list re-reads storage. */
  historyVersion?: number;
  /** Hide the result-type chooser where the page offers its own. */
  showResultType?: boolean;
  suggestions: (field:"model"|"provider"|"tag",prefix:string,signal:AbortSignal)=>Promise<{values:string[]}>;
}
export function SearchFilters({query,onChange,scopeKey,team=false,suggestions,historyVersion=0,showResultType=true}:Props) {
  const [open,setOpen]=useState(false), [field,setField]=useState<SearchFilterField>("model"), [operator,setOperator]=useState<keyof typeof FILTER_OPERATORS>("eq"), [value,setValue]=useState("");
  const [error,setError]=useState(""), [values,setValues]=useState<{key:string;values:string[]}>({key:"",values:[]}), [recent,setRecent]=useState<string[]>([]);
  const [journal,setJournal]=useState<{past:string[];future:string[]}>({past:[],future:[]});
  const [loadedScope,setLoadedScope]=useState("");
  const scopeStamp=JSON.stringify([scopeKey,team]), suggestionStamp=JSON.stringify([scopeKey,team,field,value,open]);
  const ready=!!scopeKey&&loadedScope===scopeStamp;
  const visibleValues=values.key===suggestionStamp?values.values:[];
  const visibleRecent=ready?recent:[];
  const last=useRef(query), skip=useRef<string|null>(null), generation=useRef(0), id=useId();
  const controller=useRef<AbortController|null>(null);
  let filter;try {filter=uiSearchFilter(new URLSearchParams(query).get("filter")??"");}catch {filter=null;}
  const storage=()=>team?sessionStorage:localStorage;
  useEffect(()=>{
    // React may run the updater below after the ref has moved on, so it must not read the ref.
    const before=last.current;
    if(query===before)return;
    if(skip.current===query)skip.current=null;
    else if(safeSearchHistory(before))setJournal(previous=>({past:[...previous.past,before].slice(-20),future:[]}));
    last.current=query;
  },[query]);
  useEffect(()=>{
    setLoadedScope(scopeStamp);setJournal({past:[],future:[]});setValues({key:"",values:[]});setRecent([]);last.current=query;
    if(scopeKey)try{setRecent(readSearchHistory(team?sessionStorage:localStorage,scopeKey));}catch{setError("Recent searches are unavailable in this browser.");}
    // History belongs to one opaque profile/session/project/resource, not this component's route.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[scopeKey,team,scopeStamp]);
  useEffect(()=>{
    if(!historyVersion||!scopeKey)return;
    try{setRecent(readSearchHistory(team?sessionStorage:localStorage,scopeKey));}catch{}
  },[historyVersion,scopeKey,team]);
  useEffect(()=>{
    const denied=()=>{generation.current++;controller.current?.abort();setValues({key:"",values:[]});setRecent([]);setJournal({past:[],future:[]});};
    if(team)window.addEventListener("runphantom:search-denied",denied);
    return ()=>{if(team)window.removeEventListener("runphantom:search-denied",denied);};
  },[team]);
  useEffect(()=>{
    const current=++generation.current, abort=new AbortController();controller.current=abort;setValues({key:"",values:[]});
    if(!open||!scopeKey||!["model","provider","tag"].includes(field))return ()=>abort.abort();
    const timer=window.setTimeout(()=>{
      void suggestions(field as "model"|"provider"|"tag",value,abort.signal).then(result=>{if(current===generation.current&&!abort.signal.aborted)setValues({key:suggestionStamp,values:result.values});},cause=>{if(current===generation.current&&!abort.signal.aborted){setValues({key:"",values:[]});setError(cause instanceof Error?cause.message:"Suggestions unavailable");}});
    },200);
    return ()=>{clearTimeout(timer);abort.abort();};
  },[field,value,open,scopeKey,suggestions,suggestionStamp]);
  const apply=(encoded:string)=>{onChange(new URLSearchParams(encoded));};
  const undo=()=>{const previous=journal.past[journal.past.length-1];if(previous===undefined)return;skip.current=previous;setJournal({past:journal.past.slice(0,-1),future:safeSearchHistory(query)?[query,...journal.future].slice(0,20):journal.future});apply(previous);};
  const redo=()=>{const next=journal.future[0];if(next===undefined)return;skip.current=next;setJournal({past:[...journal.past,query].slice(-20),future:journal.future.slice(1)});apply(next);};
  const add=()=>{
    try{
      if(!filter)throw new Error("Clear the invalid typed filter before adding another.");
      if(numericFilter(field)&&!value.trim())throw new Error("Enter a captured numeric value.");
      const typed=uiSearchFilter(JSON.stringify({version:1,all:[...filter.all,{field,op:operator,value:numericFilter(field)?Number(value):value}]}));
      const next=new URLSearchParams(query);next.set("filter",JSON.stringify(typed));onChange(next);setValue("");setError("");
    }catch(cause){setError(cause instanceof Error?cause.message:"Filter unavailable");}
  };
  const remove=(index:number)=>{if(!filter)return;const next=new URLSearchParams(query),all=filter.all.filter((_,position)=>position!==index);if(all.length)next.set("filter",JSON.stringify({version:1,all}));else next.delete("filter");onChange(next);};
  const save=()=>{if(!scopeKey||!safeSearchHistory(query))return;try{onChange(new URLSearchParams(query));setRecent(saveSearchHistory(storage(),scopeKey,query));setError("");}catch{setError("Recent searches are unavailable in this browser.");}};
  const control="h-9 text-[13px]";
  const linkButton="rp-ease min-h-8 text-left text-xs font-medium text-rp-blue hover:text-rp-blue-hover disabled:cursor-not-allowed disabled:text-rp-ink-faint";
  const resource=new URLSearchParams(query).get("resource")??"runs";
  return <section aria-label="Investigation filters" className="mt-4 min-w-0 border-t border-rp-line-muted pt-4 text-xs text-rp-ink">
    {showResultType&&<label className="grid gap-1.5"><span className="rp-field-label">Results</span><Select aria-label="Search result type" className={control} value={resource} onChange={event=>{const next=new URLSearchParams(query);if(event.target.value==="runs")next.delete("resource");else next.set("resource",event.target.value);onChange(next);}}><option value="runs">Runs</option><option value="span-hits">Matching steps</option></Select></label>}
    <button type="button" aria-expanded={open} onClick={()=>setOpen(!open)} className="rp-ease mt-3 flex min-h-8 w-full items-center justify-between gap-2 text-left text-xs font-medium text-rp-ink hover:text-rp-blue"><span>Advanced filters</span><ChevronDown aria-hidden="true" className={`size-3.5 text-rp-ink-muted transition-transform duration-250 ease-standard motion-reduce:transition-none ${open?"rotate-180":""}`}/></button>
    {open&&<div className="mt-2 grid min-w-0 animate-fade-rise gap-3" onKeyDown={event=>{if(event.key==="Enter"&&event.target instanceof HTMLInputElement){event.preventDefault();add();}}}>
      <div className="flex flex-wrap gap-1.5 empty:hidden" aria-label="Active typed filters">{filter?.all.map((clause,index)=><button type="button" key={JSON.stringify(clause)} onClick={()=>remove(index)} aria-label={`Remove ${FILTER_FIELDS.find(f=>f.value===clause.field)?.label} ${FILTER_OPERATORS[clause.op]} ${clause.value}`} className="rp-ease inline-flex max-w-full items-center gap-1.5 break-words rounded-sm border border-rp-wash-border bg-rp-wash px-2 py-1 text-left text-rp-blue hover:border-rp-blue">{FILTER_FIELDS.find(f=>f.value===clause.field)?.label} {FILTER_OPERATORS[clause.op]} <strong className="font-semibold">{clause.value}</strong><X aria-hidden="true" className="size-3 shrink-0"/></button>)}</div>
      <div className="grid grid-cols-2 gap-2"><label className="grid gap-1.5"><span className="rp-field-label">Field</span><Select aria-label="Filter field" className={control} value={field} onChange={event=>{setField(event.target.value as SearchFilterField);setOperator("eq");setValue("");setError("");}}>{FILTER_FIELDS.map(f=><option key={f.value} value={f.value}>{f.label}</option>)}</Select></label>
        <label className="grid gap-1.5"><span className="rp-field-label">Condition</span><Select aria-label="Filter operator" className={control} value={operator} onChange={event=>setOperator(event.target.value as keyof typeof FILTER_OPERATORS)}>{Object.entries(FILTER_OPERATORS).filter(([op])=>numericFilter(field)||["eq","ne"].includes(op)).map(([op,label])=><option key={op} value={op}>{label}</option>)}</Select></label></div>
      <label className="grid gap-1.5"><span className="rp-field-label">Value</span>{field==="status"?<Select aria-label="Filter value" className={control} value={value} onChange={event=>setValue(event.target.value)}><option value="">Choose status</option>{(team?TEAM_STATUS_FILTER_OPTIONS:STATUS_FILTER_OPTIONS).map(option=><option key={option.value} value={option.value}>{option.label}</option>)}</Select>:<Input aria-label="Filter value" list={id} className={control} value={value} maxLength={256} inputMode={numericFilter(field)?"decimal":"text"} onChange={event=>setValue(event.target.value)} placeholder={numericFilter(field)?"Captured value, including zero":"Exact captured value"}/>}</label>
      <datalist id={id}>{visibleValues.map(item=><option key={item} value={item}/>)}</datalist>
      <Button type="button" variant="outline" size="sm" onClick={add} disabled={!value||!filter||filter.all.length>=12}>Add filter</Button>
      <p className="rp-field-hint">All span conditions match one captured step. Unavailable cost, duration or tags never prove zero or absence.</p>
      <div className="flex flex-wrap gap-x-4 gap-y-1"><button type="button" disabled={!ready||!journal.past.length} onClick={undo} className={linkButton}>Undo filters</button><button type="button" disabled={!ready||!journal.future.length} onClick={redo} className={linkButton}>Redo filters</button><button type="button" onClick={save} disabled={!ready||!safeSearchHistory(query)} className={linkButton}>Save search</button></div>
      {!safeSearchHistory(query)&&<p className="rp-field-hint">Queries containing credentials are excluded from recent searches.</p>}
    </div>}
    {!!visibleRecent.length&&<div className="mt-4 border-t border-rp-line-muted pt-3">
      <div className="flex items-center justify-between gap-2"><p className="rp-eyebrow">Recent searches</p><button type="button" onClick={()=>{try{storage().removeItem(scopeKey);}catch{}setRecent([]);}} className={linkButton} aria-label="Clear recent searches">Clear</button></div>
      <div aria-label="Recent searches" className="mt-1 grid">{visibleRecent.map(item=>{const params=new URLSearchParams(item);const label=params.get("q")||"Saved filters";const extra=[params.get("status"),params.get("model"),params.get("provider"),params.get("filter")?"typed filters":null].filter(Boolean).join(" · ");return <button type="button" key={item} title={extra?`${label} · ${extra}`:label} onClick={()=>apply(item)} className="rp-ease flex min-h-8 min-w-0 items-baseline gap-2 rounded-control px-2 text-left text-13 text-rp-ink hover:bg-rp-row-hover hover:text-rp-blue"><span className="truncate">{label}</span>{extra&&<span className="shrink-0 truncate text-12 text-rp-ink-subtle">{extra}</span>}</button>;})}</div>
    </div>}
    {(error||!filter)&&<p role="alert" className="mt-3 break-words rounded-sm border border-rp-danger-border bg-rp-danger-soft px-3 py-2 text-xs leading-5 text-rp-danger">{error||"Typed filters are invalid. Clear all filters to continue."}</p>}
  </section>;
}
