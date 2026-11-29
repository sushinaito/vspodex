BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '1s';
WITH app_schemas AS (
 SELECT oid, nspname FROM pg_namespace
 WHERE nspname IN ('public','cursor_review','subtitle_runner_api')
), tables AS (
 SELECT c.*, n.nspname FROM pg_class c JOIN app_schemas n ON n.oid=c.relnamespace
 WHERE c.relkind IN ('r','p','v','m','f')
), packed AS (
 SELECT jsonb_build_object(
  'version',1,
  'schemas',(SELECT jsonb_agg(nspname ORDER BY nspname) FROM app_schemas),
  'tables',COALESCE((SELECT jsonb_agg(jsonb_build_object(
   'schema',t.nspname,'name',t.relname,'kind',t.relkind,
   'rls',t.relrowsecurity,'forceRls',t.relforcerowsecurity,'acl',t.relacl,
   'columns',(SELECT jsonb_agg(jsonb_build_object(
     'name',a.attname,'position',a.attnum,'type',format_type(a.atttypid,a.atttypmod),
     'typeSchema',tn.nspname,'typeName',ty.typname,'nullable',NOT a.attnotnull,
     'default',pg_get_expr(d.adbin,d.adrelid),'identity',a.attidentity,'generated',a.attgenerated,
     'collation',CASE WHEN a.attcollation=0 THEN NULL ELSE co.collname END
    ) ORDER BY a.attnum)
    FROM pg_attribute a JOIN pg_type ty ON ty.oid=a.atttypid JOIN pg_namespace tn ON tn.oid=ty.typnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    LEFT JOIN pg_collation co ON co.oid=a.attcollation
    WHERE a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped),
   'constraints',COALESCE((SELECT jsonb_agg(jsonb_build_object(
     'name',x.conname,'kind',x.contype,'definition',pg_get_constraintdef(x.oid),
     'columns',(SELECT jsonb_agg(a.attname ORDER BY k.ord) FROM unnest(x.conkey) WITH ORDINALITY k(num,ord) JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.num),
     'refSchema',rn.nspname,'refTable',r.relname,
     'refColumns',(SELECT jsonb_agg(a.attname ORDER BY k.ord) FROM unnest(x.confkey) WITH ORDINALITY k(num,ord) JOIN pg_attribute a ON a.attrelid=x.confrelid AND a.attnum=k.num),
     'deleteAction',x.confdeltype,'updateAction',x.confupdtype,'match',x.confmatchtype,
     'deferrable',x.condeferrable,'deferred',x.condeferred,'validated',x.convalidated
    ) ORDER BY x.conname)
    FROM pg_constraint x LEFT JOIN pg_class r ON r.oid=x.confrelid LEFT JOIN pg_namespace rn ON rn.oid=r.relnamespace
    WHERE x.conrelid=t.oid),'[]'::jsonb),
   'indexes',COALESCE((SELECT jsonb_agg(jsonb_build_object(
     'name',ic.relname,'definition',pg_get_indexdef(i.indexrelid),'method',am.amname,
     'unique',i.indisunique,'primary',i.indisprimary,'valid',i.indisvalid,
     'keyCount',i.indnkeyatts,'attributeCount',i.indnatts,
     'keys',(SELECT jsonb_agg(pg_get_indexdef(i.indexrelid,k,false) ORDER BY k) FROM generate_series(1,i.indnatts) k),
     'predicate',pg_get_expr(i.indpred,i.indrelid),'nullsNotDistinct',i.indnullsnotdistinct
    ) ORDER BY ic.relname)
    FROM pg_index i JOIN pg_class ic ON ic.oid=i.indexrelid JOIN pg_am am ON am.oid=ic.relam WHERE i.indrelid=t.oid),'[]'::jsonb),
   'triggers',COALESCE((SELECT jsonb_agg(jsonb_build_object(
     'name',tr.tgname,'definition',pg_get_triggerdef(tr.oid),'enabled',tr.tgenabled,
     'function',pn.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')'
    ) ORDER BY tr.tgname)
    FROM pg_trigger tr JOIN pg_proc p ON p.oid=tr.tgfoid JOIN pg_namespace pn ON pn.oid=p.pronamespace
    WHERE tr.tgrelid=t.oid AND NOT tr.tgisinternal),'[]'::jsonb),
   'policies',COALESCE((SELECT jsonb_agg(jsonb_build_object(
     'name',pol.polname,'command',pol.polcmd,'permissive',pol.polpermissive,
     'roles',(SELECT jsonb_agg(CASE WHEN role_oid=0 THEN 'public' ELSE pg_get_userbyid(role_oid) END ORDER BY role_oid) FROM unnest(pol.polroles) role_oid),
     'using',pg_get_expr(pol.polqual,pol.polrelid),'check',pg_get_expr(pol.polwithcheck,pol.polrelid)
    ) ORDER BY pol.polname) FROM pg_policy pol WHERE pol.polrelid=t.oid),'[]'::jsonb),
   'viewDefinition',CASE WHEN t.relkind IN ('v','m') THEN pg_get_viewdef(t.oid) ELSE NULL END
  ) ORDER BY t.nspname,t.relname) FROM tables t),'[]'::jsonb),
  'enums',COALESCE((SELECT jsonb_agg(e ORDER BY e->>'schema',e->>'name') FROM (
    SELECT jsonb_build_object('schema',n.nspname,'name',ty.typname,'labels',jsonb_agg(en.enumlabel ORDER BY en.enumsortorder)) e
    FROM pg_type ty JOIN app_schemas n ON n.oid=ty.typnamespace JOIN pg_enum en ON en.enumtypid=ty.oid GROUP BY n.nspname,ty.typname
   ) enums),'[]'::jsonb),
  'functions',COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'schema',n.nspname,'name',p.proname,'arguments',pg_get_function_identity_arguments(p.oid),
    'result',pg_get_function_result(p.oid),'language',l.lanname,'securityDefiner',p.prosecdef,
    'volatility',p.provolatile,'acl',p.proacl,'settings',p.proconfig,'definitionMd5',md5(pg_get_functiondef(p.oid))
   ) ORDER BY n.nspname,p.proname,pg_get_function_identity_arguments(p.oid))
   FROM pg_proc p JOIN app_schemas n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang
   WHERE p.prokind IN ('f','p') AND NOT EXISTS(SELECT 1 FROM pg_depend de WHERE de.classid='pg_proc'::regclass AND de.objid=p.oid AND de.deptype='e')),'[]'::jsonb)
 ) AS catalog
)
SELECT to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') captured_at,
 octet_length(catalog::text) bytes,
 CASE WHEN octet_length(catalog::text)<=524288 THEN catalog ELSE NULL END AS catalog
FROM packed;
COMMIT;
