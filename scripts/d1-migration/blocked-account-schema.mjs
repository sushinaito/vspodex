// Definition-pinned port of migration0100. This is the same conservative account
// denial predicate, not a WHATWG parser or a substring blocklist.
export const blockedAccountSourceFingerprints={is_blocked_kamito_account_url:'4bc94e441bf89f460ff8cf8fa1a62056'};
const keys="('kamitochannel','ucupdgqgfa4rw7mklvk7wwyg')";
const controls=c=>'unicode('+c+') BETWEEN 0 AND 32 OR unicode('+c+') BETWEEN 127 AND 159';
const asciiLower=c=>"coalesce((SELECT mapped FROM app_postgres_lower WHERE scalar=unicode("+c+")),lower("+c+"))";
function blockedUrl(value){
 const validPct="substr(value,i,1)='%' AND length(substr(value,i+1,2))=2 AND substr(value,i+1,2) NOT GLOB '*[^0-9a-fA-F]*'";
 const step='CASE WHEN '+validPct+' THEN 3 ELSE 1 END';
 const decoded="(instr('0123456789abcdef',lower(substr(value,i+1,1)))-1)*16+instr('0123456789abcdef',lower(substr(value,i+2,1)))-1";
 return 'CASE WHEN '+value+" IS NULL OR "+value+"='' THEN 0 WHEN length(CAST("+value+" AS BLOB))>8192 THEN 1 WHEN "+value+" NOT GLOB '*[^!-~]*' AND instr("+value+",'%')=0 AND instr(lower("+value+"),'kamitochannel')=0 AND instr(lower("+value+"),'ucupdgqgfa4rw7mklvk7wwyg')=0 THEN 0 ELSE ("+
  'WITH RECURSIVE original(value) AS (SELECT '+value+'),chars(i,c) AS (SELECT 1,substr(value,1,1) FROM original UNION ALL SELECT i+1,substr(value,i+1,1) FROM chars,original WHERE i<length(value)), '+
  "clean(value) AS (SELECT replace(coalesce(group_concat(c,''),''),char(92),'/') FROM(SELECT c FROM chars WHERE NOT("+controls('c')+") ORDER BY i)), "+
  "cropped(value) AS (SELECT substr(value,1,min(CASE WHEN instr(value,'?')=0 THEN length(value)+1 ELSE instr(value,'?') END,CASE WHEN instr(value,'#')=0 THEN length(value)+1 ELSE instr(value,'#') END)-1) FROM clean), "+
  'positions(i) AS (SELECT 1 UNION ALL SELECT i+'+step+' FROM positions,cropped WHERE i+'+step+'<=length(value)), '+
  'tokens(i,c) AS (SELECT i,CASE WHEN '+validPct+' AND ('+decoded+') BETWEEN 1 AND 127 THEN char('+decoded+') ELSE substr(value,i,'+step+') END FROM positions,cropped WHERE i<=length(value)), '+
  "normalized(value) AS (SELECT replace(coalesce(group_concat(c,''),''),char(92),'/') FROM(SELECT "+asciiLower('c')+' AS c FROM tokens WHERE NOT('+controls('c')+') ORDER BY i)), '+
  "remainder(value) AS (SELECT CASE WHEN substr(value,1,6)='https:' THEN ltrim(substr(value,7),'/') WHEN substr(value,1,5)='http:' THEN ltrim(substr(value,6),'/') ELSE NULL END FROM normalized), "+
  "parts(authority,path) AS (SELECT substr(value,1,instr(value,'/')-1),substr(value,instr(value,'/')) FROM remainder WHERE instr(value,'/')>0), "+
  "authority(value,path) AS (SELECT CASE WHEN substr(rtrim(authority,'0123456789'),-1)=':' THEN substr(rtrim(authority,'0123456789'),1,length(rtrim(authority,'0123456789'))-1) ELSE authority END,path FROM parts) "+
  "SELECT EXISTS(SELECT 1 FROM authority WHERE (value IN('youtube.com','www.youtube.com','m.youtube.com') OR value GLOB '*[^a-z0-9.:-]*') AND ("+
   ["'/kamitochannel/'","'/@kamitochannel/'","'/ucupdgqgfa4rw7mklvk7wwyg/'","'/@ucupdgqgfa4rw7mklvk7wwyg/'"].map(k=>"instr(path||'/',"+k+')>0').join(' OR ')+'))) END';
}
export function blockedAccountCondition(fold,column=c=>'NEW.'+c){
 const value=c=>"coalesce("+column(c)+",'')";
 const cleaned=c=>"ltrim(trim("+value(c)+"),'@')";
 const denial=[
  fold(value('platform_channel_id'))+"='ucupdgqgfa4rw7mklvk7wwyg'",
  fold(value('secondary_channel_id'))+"='ucupdgqgfa4rw7mklvk7wwyg'",
  '('+fold("coalesce("+column('platform')+",'youtube')")+"='youtube' AND ("+fold(cleaned('platform_handle'))+' IN '+keys+' OR '+fold(cleaned('raw_name'))+' IN '+keys+'))',
  '('+fold("coalesce("+column('secondary_platform')+",'youtube')")+"='youtube' AND "+fold(cleaned('secondary_handle'))+' IN '+keys+')',
  blockedUrl(column('channel_url')),blockedUrl(column('secondary_channel_url')),
 ].join(' OR ');
 return denial;
}
export function blockedAccountSchemaStatements(fold){
 const denial=blockedAccountCondition(fold);
 return ['INSERT','UPDATE'].map(op=>({
  id:'external-blocked-account-'+op,
  sql:'CREATE TRIGGER app_external_blocked_account_'+op+' BEFORE '+op+' ON public__external_streamer BEGIN SELECT CASE WHEN ('+denial+") THEN RAISE(ABORT,'external_streamer_wrong_kamito_account_check') END;END",
 }));
}
