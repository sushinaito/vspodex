type Operation='eq'|'in'|'lt'|'lte'|'gt'|'gte';
/** Source real values can arrive as the shortest decimal from an export/clip
 * write or as a widened float32 from the classifier. Compare the float32 value,
 * not these different binary64 spellings. No stored row needs to be rewritten.
 */
export function reviewReal(value:unknown):number {
  if(typeof value!=='number'||!Number.isFinite(value))throw new Error('Invalid reviewer real');
  const rounded=Math.fround(value);
  if(!Number.isFinite(rounded)||(value!==0&&rounded===0))throw new Error('Reviewer real overflows or underflows');
  return rounded===0?0:rounded;
}
export function reviewRealDecimal(value:unknown):number {
  const rounded=reviewReal(value);
  for(let digits=1;digits<=9;digits++){
    const decimal=Number(rounded.toPrecision(digits));
    if(Math.fround(decimal)===rounded)return decimal;
  }
  throw new Error('Unrepresentable reviewer real');
}
function interval(value:unknown):[number,number,number] {
  const rounded=reviewReal(value),view=new DataView(new ArrayBuffer(4));view.setFloat32(0,rounded);
  const bits=view.getUint32(0),neighbor=(offset:number)=>{view.setUint32(0,bits+offset);return view.getFloat32(0);};
  let previous=rounded===0?-(2**-149):neighbor(rounded>0?-1:1);
  let next=rounded===0?2**-149:neighbor(rounded>0?1:-1);
  if(!Number.isFinite(previous))previous=rounded-(next-rounded);
  if(!Number.isFinite(next))next=rounded+(rounded-previous);
  return [rounded-(rounded-previous)/2,rounded+(next-rounded)/2,(bits&1)===0?1:0];
}
export function reviewRealPredicate(column:string,operation:Operation,values:unknown[],bind:(value:string|number|null)=>string):string {
  if(operation==='in'){
    const ranges=values.filter(v=>v!==null).map(interval);
    if(!ranges.length)return '0';
    // One bounded JSON parameter retains the native100-parameter ceiling even
    // when the source-equivalent IN predicate contains64 real values.
    const input=bind(JSON.stringify(ranges));
    const lo="json_extract(review_real.value,'$[0]')",hi="json_extract(review_real.value,'$[1]')",even="json_extract(review_real.value,'$[2]')";
    return `EXISTS(SELECT 1 FROM json_each(${input}) review_real WHERE ${column}>=${lo} AND ${column}<=${hi} AND (${even}=1 OR (${column}>${lo} AND ${column}<${hi})))`;
  }
  if(values[0]===null)return operation==='eq'?column+' IS NULL':'0';
  const [lo,hi,even]=interval(values[0]);
  if(operation==='eq')return '('+column+(even?'>=':'>')+bind(lo)+' AND '+column+(even?'<=':'<')+bind(hi)+')';
  if(operation==='lt')return column+(even?'<':'<=')+bind(lo);
  if(operation==='lte')return column+(even?'<=':'<')+bind(hi);
  if(operation==='gt')return column+(even?'>':'>=')+bind(hi);
  return column+(even?'>=':'>')+bind(lo);
}
