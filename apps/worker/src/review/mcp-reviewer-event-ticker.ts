import type {ReviewerEventDeliveryReceipt,ReviewerEventRole} from './mcp-reviewer-events';
import type {ReviewerControlCompletionInput,ReviewerControlReservationInput} from './mcp-event-postgres-store';

export interface ReviewerEventTickerControl {
  persistence:'durable';
  reserveControl(input:ReviewerControlReservationInput):Promise<string|undefined>;
  completeControl(input:ReviewerControlCompletionInput):Promise<boolean>;
}
export interface ReviewerEventTickerOptions {
  role:ReviewerEventRole;coordinator:{deliverCurrentSlot():Promise<ReviewerEventDeliveryReceipt>};
  control:ReviewerEventTickerControl;now?:()=>number;
}
type TickerReason='closed'|'overlap'|'already_considered'|'clock_invalid'|'clock_rollback'|'control_denied'|'control_invalid'|
  'control_unavailable'|'slot_expired'|'receipt_invalid'|'accounting_unknown'|'delivery_unknown';
export interface ReviewerEventTickerReceipt {
  protocol:'tsukimi-review-event-ticker/v1';role:ReviewerEventRole;
  status:'not_due'|'skipped'|'blocked'|'recorded'|'unknown';reason?:TickerReason;
  slot?:string;delivery?:ReviewerEventDeliveryReceipt;retry:false;
}
const PROTOCOL='tsukimi-review-event-ticker/v1',WINDOW=300000,CONTROL_TIMEOUT=5000,DELIVERY_TIMEOUT=45000,DRAIN_TIMEOUT=55000;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const deliveryStatuses=['not_due','unsubscribed','blocked','accepted','rejected','unknown'];
const deliveryReasons=['unauthorized','store_unavailable','invalid_subscription','reservation_denied','completion_unknown','callback_failed'];
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value)&&
  Object.getPrototypeOf(value)===Object.prototype&&Reflect.ownKeys(value).every(key=>{
    const descriptor=Object.getOwnPropertyDescriptor(value,key)!;
    return typeof key==='string'&&'value' in descriptor&&descriptor.enumerable===true;
  });
const integer=(value:unknown,min:number,max=Number.MAX_SAFE_INTEGER):value is number=>Number.isSafeInteger(value)&&(value as number)>=min&&(value as number)<=max;
function slotAt(role:ReviewerEventRole,time:number):number|null{
  const width=role==='batch'?1800000:3600000,slot=Math.floor(time/width)*width;
  if(time-slot>=WINDOW||role==='scheduled'&&![9,12,15,18,20,21,22,23].includes((new Date(slot).getUTCHours()+9)%24))return null;
  return slot;
}
function safeDelivery(value:unknown,slot:string):ReviewerEventDeliveryReceipt|undefined{
  if(!object(value)||typeof value.status!=='string'||!deliveryStatuses.includes(value.status)||value.retry!==false||
    !Object.hasOwn(value,'status')||!Object.hasOwn(value,'retry')||
    Object.keys(value).some(key=>!['status','reason','slot','event_id','attempt','body_bytes','response_bytes','retry'].includes(key))||
    Object.hasOwn(value,'reason')&&(typeof value.reason!=='string'||!deliveryReasons.includes(value.reason))||
    Object.hasOwn(value,'slot')&&value.slot!==slot||
    Object.hasOwn(value,'event_id')&&(typeof value.event_id!=='string'||!/^review_evt_[0-9a-f]{64}$/.test(value.event_id))||
    Object.hasOwn(value,'attempt')&&!integer(value.attempt,1,3)||
    Object.hasOwn(value,'body_bytes')&&!integer(value.body_bytes,0,1024)||
    Object.hasOwn(value,'response_bytes')&&!integer(value.response_bytes,0,2147483647))return undefined;
  return {...value} as ReviewerEventDeliveryReceipt;
}

/** Pure composition, with no interval, pool, route, SQL or environment fallback.
 * One current-slot attempt is the initial pilot policy; even known HTTP rejection
 * is not retried here. The durable outbox controls non-replay across restarts.
 * `recorded` proves receipt accounting, never reviewer completion or coverage.
 */
export function createReviewerEventTicker(options:ReviewerEventTickerOptions){
  if(!object(options)||!['batch','scheduled'].includes(options.role)||
    Object.keys(options).some(key=>!['role','coordinator','control','now'].includes(key))||
    !options.coordinator||typeof options.coordinator.deliverCurrentSlot!=='function'||!options.control||options.control.persistence!=='durable'||
    typeof options.control.reserveControl!=='function'||typeof options.control.completeControl!=='function'||
    options.now!==undefined&&typeof options.now!=='function')throw new Error('Reviewer event ticker configuration invalid');
  const {role,coordinator,control}=options,now=options.now??Date.now;
  let closed=false,highestSlot=-1,lastClock=-1,active:Promise<ReviewerEventTickerReceipt>|undefined;
  const pending=new Set<Promise<unknown>>();
  const receipt=(status:ReviewerEventTickerReceipt['status'],reason?:TickerReason,slot?:string,delivery?:ReviewerEventDeliveryReceipt):ReviewerEventTickerReceipt=>
    ({protocol:PROTOCOL,role,status,...(reason?{reason}:{}),...(slot?{slot}:{}),...(delivery?{delivery}:{}),retry:false});
  function sample():number{
    let time:number;try{time=now();}catch{throw new Error('clock_invalid');}
    if(!integer(time,1,8640000000000000))throw new Error('clock_invalid');
    if(time<lastClock)throw new Error('clock_rollback');lastClock=time;return time;
  }
  async function bounded<T>(work:()=>Promise<T>,milliseconds:number):Promise<T>{
    const actual=Promise.resolve().then(work);pending.add(actual);
    void actual.then(()=>pending.delete(actual),()=>pending.delete(actual));
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{return await Promise.race([actual,new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error('Acknowledgement unavailable')),milliseconds);})]);}
    finally{if(timer)clearTimeout(timer);}
  }
  async function perform(slotTime:number):Promise<ReviewerEventTickerReceipt>{
    const slot=new Date(slotTime).toISOString();let ticket:unknown;
    try{ticket=await bounded(()=>control.reserveControl({role,kind:'event',maximumResponseBytes:32768}),CONTROL_TIMEOUT);}
    catch{return receipt('blocked','control_unavailable',slot);}
    if(ticket===undefined)return receipt('blocked','control_denied',slot);
    if(typeof ticket!=='string'||!UUID.test(ticket))return receipt('blocked','control_invalid',slot);
    let result:ReviewerEventTickerReceipt;
    if(closed)result=receipt('recorded','closed',slot);
    else{
      let current:number;
      try{current=sample();}
      catch{current=NaN;}
      if(!Number.isFinite(current))result=receipt('recorded','clock_invalid',slot);
      else if(slotAt(role,current)!==slotTime)result=receipt('recorded','slot_expired',slot);
      else{
        try{
          const delivered=await bounded(()=>coordinator.deliverCurrentSlot(),DELIVERY_TIMEOUT),safe=safeDelivery(delivered,slot);
          result=safe?receipt('recorded',undefined,slot,safe):receipt('unknown','receipt_invalid',slot);
        }catch{result=receipt('unknown','delivery_unknown',slot);}
      }
    }
    const bytes=Buffer.byteLength(JSON.stringify(result));
    if(bytes>1024)result=receipt('unknown','receipt_invalid',slot);
    try{
      if(await bounded(()=>control.completeControl({role,reservationId:ticket as string,responseBytes:Buffer.byteLength(JSON.stringify(result))}),CONTROL_TIMEOUT)===true)return result;
    }catch{/* The pessimistic reservation is retained; no retry or raw error. */}
    return receipt('unknown','accounting_unknown',slot,result.delivery);
  }
  async function drain(){
    // Wait the actual task and its actual dependencies, not only timed-out races.
    if(active)await active;
    while(pending.size)await Promise.allSettled([...pending]);
  }
  return Object.freeze({
    async tick():Promise<ReviewerEventTickerReceipt>{
      if(closed)return receipt('skipped','closed');
      let time:number;try{time=sample();}catch(error){return receipt('blocked',error instanceof Error&&error.message==='clock_rollback'?'clock_rollback':'clock_invalid');}
      const slot=slotAt(role,time);if(slot===null)return receipt('not_due');
      if(active||pending.size)return receipt('skipped','overlap',new Date(slot).toISOString());
      if(slot<=highestSlot)return receipt('skipped','already_considered',new Date(slot).toISOString());
      highestSlot=slot;
      const task=perform(slot);active=task;
      void task.then(()=>{if(active===task)active=undefined;},()=>{if(active===task)active=undefined;});
      return task;
    },
    async close():Promise<void>{
      closed=true;let timer:ReturnType<typeof setTimeout>|undefined;
      try{await Promise.race([drain(),new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error('Reviewer event ticker drain incomplete')),DRAIN_TIMEOUT);})]);}
      finally{if(timer)clearTimeout(timer);}
    }
  });
}
