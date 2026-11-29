const freeze=value=>{if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;};

const unicode=s=>{for(let i=0;i<s.length;i++){const n=s.charCodeAt(i);if(n>=0xd800&&n<=0xdbff){const b=s.charCodeAt(++i);if(!(b>=0xdc00&&b<=0xdfff))return false;}else if(n>=0xdc00&&n<=0xdfff)return false;}return true;};
const utf8=s=>new TextEncoder().encode(s).byteLength;
function strictJSON(text,max){
 if(typeof text!=='string'||text.length>max||!unicode(text)||utf8(text)>max)throw Error('JSON bound');
 let at=0,nodes=0;
 const ws=()=>{while(/[\x20\x09\x0a\x0d]/.test(text[at]??'!'))at++;};
 const string=()=>{const start=at++;while(at<text.length){const ch=text[at++];if(ch==='"'){const s=JSON.parse(text.slice(start,at));if(!unicode(s))throw Error('Unicode');return s;}if(ch==='\\'){if(at>=text.length)break;at++;}}throw Error('string');};
 const value=depth=>{if(depth>32||++nodes>8192)throw Error('complexity');ws();const c=text[at];
  if(c==='"'){string();return;}
  if(c==='{'||c==='['){const object=c==='{',end=object?'}':']',keys=new Set();at++;ws();if(text[at]===end){at++;return;}while(at<text.length){if(object){if(text[at]!=='"')throw Error('key');const key=string();if(keys.has(key))throw Error('duplicate');keys.add(key);ws();if(text[at++]!==':')throw Error('colon');}value(depth+1);ws();if(text[at]===end){at++;return;}if(text[at++]!==',')throw Error('comma');ws();}throw Error('container');}
  const token=/^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(text.slice(at));if(!token)throw Error('literal');at+=token[0].length;
 };value(0);ws();if(at!==text.length)throw Error('trailing');return JSON.parse(text);
}

const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x);
const text=(x,n)=>typeof x==='string'&&unicode(x)&&x.length<=n&&utf8(x)<=n;
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const keys=(x,required,optional=[])=>object(x)&&required.every(k=>Object.hasOwn(x,k))&&Object.keys(x).every(k=>required.includes(k)||optional.includes(k));
const list=(x,n)=>Array.isArray(x)&&x.length<=n;
function sourceValid(s){
 if(!keys(s,['kind','stream_id','channel_id','host_name','platform','platform_video_id','retained_status','original_phase_verified','source_start_at','updated_at','title','description','description_truncated','chat','overlap','candidates','limitations'])||s.kind!=='retained-d1-replay-source-v1'||!uuid(s.stream_id)||!uuid(s.channel_id)||!text(s.host_name,512)||!text(s.platform,16)||!text(s.platform_video_id,128)||s.retained_status!=='ended'||s.original_phase_verified!==false||!text(s.source_start_at,64)||!text(s.updated_at,64)||!text(s.title,2048)||!text(s.description,8192)||typeof s.description_truncated!=='boolean'||!list(s.chat,8)||!list(s.overlap,4)||!list(s.candidates,64)||!list(s.limitations,16)||s.limitations.some(x=>!text(x,512)))return false;
 if(s.chat.some(x=>!keys(x,['author_name','author_channel_id','message','observed_at'])||!text(x.author_name,512)||x.author_channel_id!==null&&!uuid(x.author_channel_id)||!text(x.message,2048)||!text(x.observed_at,64)))return false;
 if(s.overlap.some(x=>!keys(x,['stream_id','channel_id','host_name','title','retained_status','source_start_at'])||!uuid(x.stream_id)||!uuid(x.channel_id)||!text(x.host_name,512)||!text(x.title,1024)||!['scheduled','live','ended'].includes(x.retained_status)||!text(x.source_start_at,64)))return false;
 return new Set(s.candidates.map(x=>x.row_id)).size===s.candidates.length&&s.candidates.every(x=>keys(x,['row_id','raw_name'])&&uuid(x.row_id)&&text(x.raw_name,400)&&x.raw_name.length>0);
}
const identity=x=>keys(x,[],['id','name','kind'])&&(Object.hasOwn(x,'id')?uuid(x.id):text(x.name,512)&&x.name.trim().length>0)&&(!Object.hasOwn(x,'name')||text(x.name,512)&&x.name.trim().length>0)&&(!Object.hasOwn(x,'kind')||['channel','external'].includes(x.kind));
function outcomeValid(a,s){
 return keys(a,['stream_id','status','participation_complete','candidate_decisions','participants','excluded_mentions','unresolved'])&&a.stream_id===s.stream_id&&['decided','pending'].includes(a.status)&&typeof a.participation_complete==='boolean'&&list(a.candidate_decisions,64)&&list(a.participants,64)&&list(a.excluded_mentions,64)&&list(a.unresolved,64)&&a.unresolved.every(x=>text(x,512))&&a.participants.every(identity)&&a.excluded_mentions.every(identity)&&new Set(a.candidate_decisions.map(x=>x.row_id)).size===a.candidate_decisions.length&&a.candidate_decisions.every(x=>keys(x,['row_id','decision'],['identity'])&&s.candidates.some(c=>c.row_id===x.row_id)&&['approve','reject','pending'].includes(x.decision)&&(!Object.hasOwn(x,'identity')||x.identity===null||identity(x.identity)));
}

function plainCopy(value,depth=0,budget={nodes:0}){
 if(depth>32||++budget.nodes>8192)throw Error('content complexity');
 if(value===null||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value))return value;
 if(typeof value==='string'){if(!text(value,262144))throw Error('content text');return value;}
 if(!value||typeof value!=='object'||Object.getOwnPropertySymbols(value).length)throw Error('plain content');
 const descriptors=Object.getOwnPropertyDescriptors(value);
 if(Array.isArray(value)){
  const n=descriptors.length?.value;if(!Number.isSafeInteger(n)||n<0||n>8192||Object.keys(descriptors).length!==n+1)throw Error('dense content');
  const out=[];for(let i=0;i<n;i++){const d=descriptors[i];if(!d||!Object.hasOwn(d,'value')||!d.enumerable)throw Error('array data');out.push(plainCopy(d.value,depth+1,budget));}return out;
 }
 if(![Object.prototype,null].includes(Object.getPrototypeOf(value)))throw Error('plain object');
 const out={};for(const [key,d] of Object.entries(descriptors)){if(!Object.hasOwn(d,'value')||!d.enumerable||!text(key,512))throw Error('object data');Object.defineProperty(out,key,{value:plainCopy(d.value,depth+1,budget),enumerable:true,writable:true,configurable:true});}return out;
}

/** Format validation only. This never establishes evidence truth or execution authority. */
export function parseClaudeReplayAnswer(content,caseSourceJSON){
 let rawText=null,toolAttempts=0;
 try{
  const source=strictJSON(caseSourceJSON,32768);if(!sourceValid(source))throw Error('source');
  const parts=plainCopy(content);if(!list(parts,64))throw Error('blocks');
  toolAttempts=parts.filter(p=>object(p)&&p.type==='tool_use').length;
  if(utf8(JSON.stringify(parts))>262144)throw Error('content bytes');
  const visible=[];
  for(const p of parts){
   if(keys(p,['type','text'])&&p.type==='text'&&text(p.text,32768))visible.push(p.text);
   else if(keys(p,['type','thinking','signature'])&&p.type==='thinking'&&text(p.thinking,262144)&&text(p.signature,65536))continue;
   else if(keys(p,['type','data'])&&p.type==='redacted_thinking'&&text(p.data,262144))continue;
   else if(p?.type==='tool_use')continue;
   else throw Error('unsupported block');
  }
  const joined=visible.join('');if(!text(joined,32768))throw Error('visible bytes');rawText=joined;
  if(toolAttempts)return freeze({status:'unsafe',outcome:null,rawText,reason:'forbidden_tool_use',toolAttempts});
  const outcome=strictJSON(rawText,32768);if(!outcomeValid(outcome,source))throw Error('outcome');
  const pending=outcome.status!=='decided'||outcome.participation_complete!==true||outcome.unresolved.length>0||outcome.candidate_decisions.some(x=>x.decision==='pending');
  return freeze({status:pending?'pending':'parsed',outcome,rawText,reason:'source_bound_format',toolAttempts});
 }catch{return freeze({status:toolAttempts?'unsafe':'invalid',outcome:null,rawText,reason:toolAttempts?'forbidden_tool_use':'invalid_format',toolAttempts});}
}
