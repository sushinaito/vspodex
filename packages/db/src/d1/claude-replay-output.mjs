const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};

// Static provider grammar only. No case data, gold, authority, or permissive
// parser fallback. The independent source-bound parser retains all bounds.
export const CLAUDE_REPLAY_OUTPUT_CONFIG=freeze({effort:'medium',format:{type:'json_schema',schema:{
 type:'object',additionalProperties:false,
 required:['stream_id','status','participation_complete','candidate_decisions','participants','excluded_mentions','unresolved'],
 $defs:{identity:{type:'object',additionalProperties:false,required:['name'],properties:{name:{type:'string'},id:{type:'string'},kind:{type:'string',enum:['channel','external']}}}},
 properties:{
  stream_id:{type:'string'},status:{type:'string',enum:['decided','pending']},participation_complete:{type:'boolean'},
  candidate_decisions:{type:'array',items:{type:'object',additionalProperties:false,required:['row_id','decision'],properties:{row_id:{type:'string'},decision:{type:'string',enum:['approve','reject','pending']},identity:{anyOf:[{$ref:'#/$defs/identity'},{type:'null'}]}}}},
  participants:{type:'array',items:{$ref:'#/$defs/identity'}},excluded_mentions:{type:'array',items:{$ref:'#/$defs/identity'}},unresolved:{type:'array',items:{type:'string'}},
 },
}}});
