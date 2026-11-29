// D1's REST splitter mistakes an unparenthesized CASE END for the trigger END.
// Only fixed, ASCII CREATE TRIGGER sources enter this adapter. Segments retain
// every original byte and allow the schema guard to reconstruct one exact form.
export function d1TriggerCaseCompatibility(sql) {
 if(typeof sql!=='string'||!/^CREATE TRIGGER /.test(sql)||/[^\x00-\x7f]/.test(sql))throw Error('Unsupported fixed trigger source');
 const token=/\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_][A-Za-z0-9_$]*|[^\s'"`\[]/y;
 const edits=[],cases=[];let index=0,closed=false;
 while(index<sql.length){
  token.lastIndex=index;const match=token.exec(sql);if(!match||sql.startsWith('/*',index)&&!match[0].startsWith('/*'))throw Error('Incomplete fixed trigger token');
  const value=match[0],word=value.toUpperCase();index=token.lastIndex;
  if(/^\s|^--|^\/\*/.test(value))continue;
  if(closed){if(value!==';')throw Error('Content after trigger END');continue;}
  if(word==='CASE'){cases.push(match.index);edits.push([match.index,'(']);}
  else if(word==='END'){if(cases.length){cases.pop();edits.push([index,')']);}else closed=true;}
 }
 if(cases.length||!closed)throw Error('Incomplete fixed trigger');
 let cursor=0;const segments=edits.map(([position,suffix])=>{const segment=[cursor+1,position-cursor,suffix];cursor=position;return segment;});
 segments.push([cursor+1,sql.length-cursor,'']);
 return Object.freeze({sql:segments.map(([start,length,suffix])=>sql.slice(start-1,start-1+length)+suffix).join(''),segments:Object.freeze(segments.map(Object.freeze)),insertions:Object.freeze([...edits.map(([position,suffix])=>suffix==='('? -position:position),null])});
}
