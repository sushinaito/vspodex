-- Inert native Supabase OAuth prerequisite, applied manually after approval.
-- Does NOT enable OAuth Server/select a hook/create users or clients/configure
-- credentials/alter existing reviewer login roles. Bindings start EMPTY/OFF.
-- Dedicated ordinary non-admin Auth principal is an explicit setup prerequisite.
-- Private JWT roles remain ungranted to authenticator; no Data API role selection.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
DO $guard$
DECLARE item record; private_role text;
BEGIN
  FOR item IN SELECT * FROM(VALUES
    ('users','id','uuid'),('users','role','character varying(255)'),
    ('users','banned_until','timestamp with time zone'),('users','deleted_at','timestamp with time zone'),
    ('oauth_clients','id','uuid'),('oauth_clients','updated_at','timestamp with time zone'),('oauth_clients','deleted_at','timestamp with time zone'),
    ('oauth_consents','id','uuid'),('oauth_consents','user_id','uuid'),('oauth_consents','client_id','uuid'),('oauth_consents','scopes','text'),('oauth_consents','revoked_at','timestamp with time zone'),
    ('sessions','id','uuid'),('sessions','user_id','uuid'),('sessions','oauth_client_id','uuid'),('sessions','not_after','timestamp with time zone'),('sessions','scopes','text'),
    ('oauth_authorizations','id','uuid'),('oauth_authorizations','authorization_id','text'),('oauth_authorizations','client_id','uuid'),('oauth_authorizations','user_id','uuid'),
    ('oauth_authorizations','redirect_uri','text'),('oauth_authorizations','scope','text'),('oauth_authorizations','resource','text'),
    ('oauth_authorizations','status','auth.oauth_authorization_status'),('oauth_authorizations','expires_at','timestamp with time zone')
  ) AS required(table_name,column_name,type_name) LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_attribute a JOIN pg_class t ON t.oid=a.attrelid JOIN pg_namespace n ON n.oid=t.relnamespace
      WHERE n.nspname='auth' AND t.relname=item.table_name AND t.relkind='r' AND a.attname=item.column_name AND NOT a.attisdropped
      AND format_type(a.atttypid,a.atttypmod)=item.type_name) THEN
      RAISE EXCEPTION 'review_mcp_auth_catalog_mismatch' USING ERRCODE='55000';
    END IF;
  END LOOP;
  IF (SELECT array_agg(e.enumlabel::text ORDER BY e.enumlabel) FROM pg_enum e WHERE e.enumtypid=to_regtype('auth.oauth_authorization_status'))
      IS DISTINCT FROM ARRAY['approved','denied','expired','pending']::text[] OR to_regprocedure('auth.uid()') IS NULL THEN
    RAISE EXCEPTION 'review_mcp_auth_catalog_mismatch' USING ERRCODE='55000';
  END IF;
  -- Every protected lookup must use native unique indexed keys. No unbounded
  -- scans over Auth rows are accepted as a setup fallback.
  FOR item IN SELECT * FROM(VALUES
    ('users',ARRAY['id']),('oauth_clients',ARRAY['id']),('sessions',ARRAY['id']),
    ('oauth_consents',ARRAY['user_id','client_id']),('oauth_authorizations',ARRAY['authorization_id'])
  ) AS required(table_name,columns) LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_index i WHERE i.indrelid=to_regclass('auth.'||item.table_name)
      AND i.indisunique AND i.indisvalid AND i.indisready AND i.indpred IS NULL AND i.indexprs IS NULL
      AND(SELECT array_agg(a.attname::text ORDER BY key.ordinality)
          FROM unnest(i.indkey)WITH ORDINALITY key(attnum,ordinality)JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=key.attnum
          WHERE key.ordinality<=i.indnkeyatts)=item.columns) THEN
      RAISE EXCEPTION 'review_mcp_auth_index_mismatch' USING ERRCODE='55000';
    END IF;
  END LOOP;
  IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='cursor_batch_reviewer' AND rolcanlogin)
     OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='grok_second_pass' AND rolcanlogin)
     OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='supabase_auth_admin')
     OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='authenticated') THEN
    RAISE EXCEPTION 'review_mcp_auth_role_prerequisite' USING ERRCODE='55000';
  END IF;
  -- Supabase's existing postgres has native Auth access but cannot delegate
  -- it. Check every exact column for the two fixed read/lock helpers; do not
  -- grant native Auth privileges or assign/alter BYPASSRLS. Managed zero-policy
  -- RLS requires already-existing owner visibility or BYPASSRLS.
  IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='postgres' AND rolcanlogin)
    OR NOT has_schema_privilege('postgres','auth','USAGE')
    OR NOT has_function_privilege('postgres','auth.uid()','EXECUTE') THEN
    RAISE EXCEPTION 'review_mcp_auth_managed_prerequisite' USING ERRCODE='42501';
  END IF;
  FOR item IN SELECT * FROM(VALUES
    ('users',ARRAY['id','role','banned_until','deleted_at']),('oauth_clients',ARRAY['id','updated_at','deleted_at']),
    ('oauth_consents',ARRAY['id','user_id','client_id','scopes','revoked_at']),('sessions',ARRAY['id','user_id','oauth_client_id','not_after','scopes']),
    ('oauth_authorizations',ARRAY['id','authorization_id','client_id','user_id','redirect_uri','scope','resource','status','expires_at'])
  )required(table_name,columns) LOOP
    IF NOT has_column_privilege('postgres','auth.'||item.table_name,'id','UPDATE') OR EXISTS(
      SELECT 1 FROM unnest(item.columns) column_name WHERE NOT has_column_privilege('postgres','auth.'||item.table_name,column_name,'SELECT'))
      OR EXISTS(SELECT 1 FROM pg_class t JOIN pg_catalog.pg_roles r ON r.rolname='postgres'
        WHERE t.oid=to_regclass('auth.'||item.table_name) AND t.relrowsecurity AND NOT r.rolbypassrls
        AND(t.relforcerowsecurity OR t.relowner<>r.oid)) THEN
      RAISE EXCEPTION 'review_mcp_auth_managed_prerequisite' USING ERRCODE='42501';
    END IF;
  END LOOP;
  -- CREATE OR REPLACE preserves ACLs. Refuse a pre-existing unexpected helper
  -- owner/grantee instead of silently retaining a broad privileged entry point.
  FOR item IN SELECT p.oid,p.proowner,p.proacl FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='review_mcp_auth' AND(
      (p.proname='native_authorization_state' AND p.proargtypes='2950 2950 2950'::oidvector)
      OR(p.proname='native_consent_binding' AND p.proargtypes='25 2950 2950 3802'::oidvector)) LOOP
    IF item.proowner<>(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='postgres') OR EXISTS(
      SELECT 1 FROM aclexplode(COALESCE(item.proacl,acldefault('f',item.proowner))) acl
      WHERE acl.privilege_type<>'EXECUTE' OR acl.is_grantable OR(
        acl.grantee<>(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='postgres')
        AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='review_mcp_auth_owner' AND oid=acl.grantee))) THEN
      RAISE EXCEPTION 'review_mcp_auth_native_helper_acl' USING ERRCODE='42501';
    END IF;
  END LOOP;
  FOREACH private_role IN ARRAY ARRAY['review_mcp_batch_auth','review_mcp_scheduled_auth','review_mcp_auth_owner'] LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=private_role) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS',private_role);
    END IF;
    IF EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=private_role AND(rolcanlogin OR rolinherit OR rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
      OR EXISTS(SELECT 1 FROM pg_auth_members m WHERE
        m.member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=private_role)
        OR(m.roleid=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=private_role) AND NOT(
          m.member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='postgres') AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option))) THEN
      RAISE EXCEPTION 'review_mcp_auth_unsafe_role' USING ERRCODE='55000';
    END IF;
  END LOOP;
  -- PG17 gives a non-super CREATEROLE installer an ADMIN-only automatic
  -- membership. A separate grant permits this transaction's ownership setup;
  -- it is removed before COMMIT, leaving only ADMIN/SETFALSE/INHERITFALSE.
  IF NOT(SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname=current_user) THEN
    IF current_user<>'postgres' OR session_user<>'postgres' THEN RAISE EXCEPTION 'review_mcp_auth_installer_denied' USING ERRCODE='42501';END IF;
    GRANT review_mcp_auth_owner TO postgres WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
  END IF;
END $guard$;

CREATE SCHEMA IF NOT EXISTS review_mcp_auth AUTHORIZATION review_mcp_auth_owner;
GRANT CREATE ON SCHEMA public TO review_mcp_auth_owner;
SET LOCAL ROLE review_mcp_auth_owner;
CREATE TABLE IF NOT EXISTS review_mcp_auth.bindings(
  role_name text PRIMARY KEY CHECK(role_name IN('cursor_batch_reviewer','grok_second_pass')),
  subject_id uuid NOT NULL,
  client_id uuid NOT NULL UNIQUE,
  audience text NOT NULL UNIQUE CHECK(octet_length(audience) BETWEEN 1 AND 2048 AND audience~'^https://[a-z0-9][a-z0-9.-]*(/[A-Za-z0-9/_~.-]*)?$'),
  token_role text NOT NULL UNIQUE CHECK(token_role=CASE role_name WHEN 'cursor_batch_reviewer' THEN 'review_mcp_batch_auth' ELSE 'review_mcp_scheduled_auth' END),
  callback_uri text NOT NULL CHECK(octet_length(callback_uri) BETWEEN 1 AND 2048 AND callback_uri~'^https://[a-z0-9][a-z0-9.-]*(/[A-Za-z0-9/_~.-]*)?$'),
  consent_scopes text NOT NULL DEFAULT 'openid' CHECK(consent_scopes='openid'),
  dedicated_principal_verified boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT false CHECK(NOT enabled OR dedicated_principal_verified),
  generation uuid NOT NULL DEFAULT gen_random_uuid()
);
CREATE TABLE IF NOT EXISTS review_mcp_auth.setup_daily(
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  budget_day date NOT NULL,
  attempts integer NOT NULL CHECK(attempts BETWEEN 0 AND 8)
);
-- At most64 owner-setup decisions are admitted for the lifetime of this
-- deployment. Unknown outcomes remain recorded; no expiry, replay release,
-- cleanup job or public reset exists. Only the fixed RPC inserts under the
-- existing setup_daily lock. This table never stores a bearer or raw nonce.
CREATE TABLE IF NOT EXISTS review_mcp_auth.consent_decisions(
  authorization_id text PRIMARY KEY CHECK(authorization_id~'^[A-Za-z0-9]{32}$'),
  subject_id uuid NOT NULL,
  session_id uuid NOT NULL,
  nonce_sha256 text NOT NULL CHECK(nonce_sha256~'^[0-9a-f]{64}$')
);
ALTER TABLE review_mcp_auth.consent_decisions OWNER TO review_mcp_auth_owner;
ALTER TABLE review_mcp_auth.consent_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_mcp_auth.bindings OWNER TO review_mcp_auth_owner;
ALTER TABLE review_mcp_auth.setup_daily OWNER TO review_mcp_auth_owner;
ALTER TABLE review_mcp_auth.bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_mcp_auth.setup_daily ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION review_mcp_auth.binding_generation()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,review_mcp_auth
AS $binding$
BEGIN
  -- Serialize rare owner-only setup so the two roles cannot bind different
  -- dedicated principals under concurrent configuration writes.
  PERFORM pg_advisory_xact_lock(746913502114::bigint);
  IF EXISTS(SELECT 1 FROM review_mcp_auth.bindings b WHERE b.role_name<>NEW.role_name AND b.subject_id<>NEW.subject_id) THEN
    RAISE EXCEPTION 'review_mcp_auth_dedicated_subject_mismatch' USING ERRCODE='22023';
  END IF;
  NEW.generation:=gen_random_uuid();RETURN NEW;
END $binding$;
ALTER FUNCTION review_mcp_auth.binding_generation() OWNER TO review_mcp_auth_owner;
DROP TRIGGER IF EXISTS review_mcp_binding_generation ON review_mcp_auth.bindings;
CREATE TRIGGER review_mcp_binding_generation BEFORE INSERT OR UPDATE ON review_mcp_auth.bindings
  FOR EACH ROW EXECUTE FUNCTION review_mcp_auth.binding_generation();

-- Only these static native read/lock operations use the existing managed
-- postgres authority. The private outer functions validate and lock the fixed
-- binding first. No Auth grants/ownership/membership/RLS are changed, and no
-- native rows are returned. Locks remain in the original caller transaction.
GRANT USAGE,CREATE ON SCHEMA review_mcp_auth TO postgres;
SET LOCAL ROLE NONE;
CREATE OR REPLACE FUNCTION review_mcp_auth.native_authorization_state(p_subject uuid,p_client uuid,p_session uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET lock_timeout='1s' SET statement_timeout='3s' SET row_security=on SET TimeZone='UTC'
AS $native_authorize$
DECLARE c record; g record; s record; v record; sampled timestamptz;
BEGIN
  IF session_user NOT IN('cursor_batch_reviewer','grok_second_pass') THEN
    RAISE EXCEPTION 'review_mcp_auth_denied' USING ERRCODE='42501';
  END IF;
  IF p_subject IS NULL OR p_client IS NULL OR p_session IS NULL THEN RETURN jsonb_build_object('active',false);END IF;
  SELECT id,updated_at,deleted_at INTO c FROM auth.oauth_clients WHERE id=p_client FOR SHARE NOWAIT;
  IF NOT FOUND OR c.deleted_at IS NOT NULL THEN RETURN jsonb_build_object('active',false);END IF;
  SELECT id,scopes,revoked_at INTO g FROM auth.oauth_consents WHERE user_id=p_subject AND client_id=p_client AND octet_length(scopes)<=2048 FOR SHARE NOWAIT;
  IF NOT FOUND OR g.revoked_at IS NOT NULL OR NOT('openid'=ANY(regexp_split_to_array(g.scopes,' +'))) THEN RETURN jsonb_build_object('active',false);END IF;
  SELECT id,user_id,oauth_client_id,not_after,scopes INTO s FROM auth.sessions WHERE id=p_session AND (scopes IS NULL OR octet_length(scopes)<=2048) FOR SHARE NOWAIT;
  IF NOT FOUND OR s.user_id IS DISTINCT FROM p_subject OR s.oauth_client_id IS DISTINCT FROM p_client OR NOT COALESCE('openid'=ANY(regexp_split_to_array(s.scopes,' +')),false) THEN RETURN jsonb_build_object('active',false);END IF;
  SELECT id,role,banned_until,deleted_at INTO v FROM auth.users WHERE id=p_subject FOR SHARE NOWAIT;
  IF NOT FOUND OR v.role IS DISTINCT FROM 'authenticated' OR v.deleted_at IS NOT NULL THEN RETURN jsonb_build_object('active',false);END IF;
  sampled:=clock_timestamp();
  IF(s.not_after IS NOT NULL AND s.not_after<=sampled) OR(v.banned_until IS NOT NULL AND v.banned_until>sampled) THEN RETURN jsonb_build_object('active',false);END IF;
  RETURN jsonb_build_object('active',true,'revision',
    md5(jsonb_build_array(c.id,c.updated_at,g.id,g.scopes,s.id,s.not_after,s.scopes,v.id,v.role,v.banned_until)::text));
EXCEPTION WHEN lock_not_available OR query_canceled OR insufficient_privilege THEN
  RAISE EXCEPTION 'review_mcp_auth_unavailable' USING ERRCODE='42501';
END $native_authorize$;
ALTER FUNCTION review_mcp_auth.native_authorization_state(uuid,uuid,uuid) OWNER TO postgres;

CREATE OR REPLACE FUNCTION review_mcp_auth.native_consent_binding(p_authorization_id text,p_subject uuid,p_session uuid,p_expected_clients jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET lock_timeout='1s' SET statement_timeout='3s' SET row_security=on
AS $native_consent$
DECLARE claims jsonb; authz record; selected jsonb; s record; v record; c record; sampled timestamptz;
BEGIN
  IF session_user<>'authenticator' OR current_setting('role',true)<>'authenticated'
    OR octet_length(current_setting('request.jwt.claims',true))>8192 THEN RETURN false;END IF;
  BEGIN claims:=current_setting('request.jwt.claims',true)::jsonb;
  EXCEPTION WHEN OTHERS THEN RETURN false;END;
  IF claims->>'role' IS DISTINCT FROM 'authenticated' OR claims->>'aud' IS DISTINCT FROM 'authenticated'
    OR claims?'client_id' OR claims->'is_anonymous' IS DISTINCT FROM 'false'::jsonb
    OR p_subject IS NULL OR p_session IS NULL OR claims->>'sub' IS DISTINCT FROM p_subject::text
    OR claims->>'session_id' IS DISTINCT FROM p_session::text OR auth.uid() IS DISTINCT FROM p_subject
    OR p_authorization_id IS NULL OR p_authorization_id!~'^[A-Za-z0-9]{32}$'
    OR jsonb_typeof(p_expected_clients) IS DISTINCT FROM 'array' OR jsonb_array_length(p_expected_clients)<>2
    OR octet_length(p_expected_clients::text)>8192 THEN RETURN false;END IF;
  SELECT id,client_id,user_id,redirect_uri,scope,resource,status,expires_at INTO authz FROM auth.oauth_authorizations
    WHERE authorization_id=p_authorization_id AND octet_length(redirect_uri)<=2048 AND octet_length(scope)<=4096
      AND(resource IS NULL OR octet_length(resource)<=2048) FOR SHARE NOWAIT;
  IF NOT FOUND THEN RETURN false;END IF;
  SELECT value INTO selected FROM jsonb_array_elements(p_expected_clients) WHERE value->>'id'=authz.client_id::text;
  IF NOT FOUND OR authz.redirect_uri IS DISTINCT FROM selected->>'callback' OR authz.scope IS DISTINCT FROM 'openid'
    OR selected->'scopes' IS DISTINCT FROM '["openid"]'::jsonb
    OR(authz.resource IS NOT NULL AND authz.resource IS DISTINCT FROM selected->>'audience')
    OR(authz.user_id IS NOT NULL AND authz.user_id<>p_subject) OR authz.status::text<>'pending' THEN RETURN false;END IF;
  SELECT id,deleted_at INTO c FROM auth.oauth_clients WHERE id=authz.client_id FOR SHARE NOWAIT;
  IF NOT FOUND OR c.deleted_at IS NOT NULL THEN RETURN false;END IF;
  SELECT id,user_id,oauth_client_id,not_after INTO s FROM auth.sessions WHERE id=p_session FOR SHARE NOWAIT;
  IF NOT FOUND OR s.user_id IS DISTINCT FROM p_subject OR s.oauth_client_id IS NOT NULL THEN RETURN false;END IF;
  SELECT id,role,banned_until,deleted_at INTO v FROM auth.users WHERE id=p_subject FOR SHARE NOWAIT;
  IF NOT FOUND OR v.role IS DISTINCT FROM 'authenticated' OR v.deleted_at IS NOT NULL THEN RETURN false;END IF;
  sampled:=clock_timestamp();
  RETURN COALESCE(authz.expires_at>sampled AND(s.not_after IS NULL OR s.not_after>sampled)
    AND(v.banned_until IS NULL OR v.banned_until<=sampled),false);
EXCEPTION WHEN OTHERS THEN RETURN false;
END $native_consent$;
ALTER FUNCTION review_mcp_auth.native_consent_binding(text,uuid,uuid,jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION review_mcp_auth.native_authorization_state(uuid,uuid,uuid),
  review_mcp_auth.native_consent_binding(text,uuid,uuid,jsonb)
  FROM PUBLIC,anon,authenticated,service_role,cursor_batch_reviewer,grok_second_pass,review_mcp_auth_owner;
GRANT EXECUTE ON FUNCTION review_mcp_auth.native_authorization_state(uuid,uuid,uuid),
  review_mcp_auth.native_consent_binding(text,uuid,uuid,jsonb) TO review_mcp_auth_owner;
SET LOCAL ROLE review_mcp_auth_owner;
REVOKE CREATE ON SCHEMA review_mcp_auth FROM postgres;

CREATE OR REPLACE FUNCTION review_mcp_auth.authorize(p_subject uuid,p_client uuid,p_audience text,p_session uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,review_mcp_auth SET lock_timeout='1s' SET statement_timeout='3s'
AS $authorize$
DECLARE actor text:=session_user; b review_mcp_auth.bindings%ROWTYPE; native_state jsonb; revision text;
BEGIN
  IF actor NOT IN('cursor_batch_reviewer','grok_second_pass') OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=actor AND rolcanlogin) THEN
    RAISE EXCEPTION 'review_mcp_auth_denied' USING ERRCODE='42501';
  END IF;
  IF p_subject IS NULL OR p_client IS NULL OR p_session IS NULL OR p_audience IS NULL OR octet_length(p_audience)>2048 THEN RETURN jsonb_build_object('active',false);END IF;
  SELECT * INTO b FROM review_mcp_auth.bindings WHERE role_name=actor FOR SHARE NOWAIT;
  IF NOT FOUND OR NOT b.enabled OR NOT b.dedicated_principal_verified OR b.subject_id<>p_subject OR b.client_id<>p_client OR b.audience<>p_audience THEN RETURN jsonb_build_object('active',false);END IF;
  native_state:=review_mcp_auth.native_authorization_state(p_subject,p_client,p_session);
  IF native_state->>'active' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('active',false);END IF;
  -- Only bounded security-relevant values. No user/client names, email, JWT or
  -- user-editable metadata enters authority or the returned opaque generation.
  revision:=md5(jsonb_build_array(b.generation,b.subject_id,b.client_id,b.audience,native_state->>'revision')::text);
  RETURN jsonb_build_object('active',true,'revision',revision);
EXCEPTION WHEN lock_not_available OR query_canceled THEN
  RAISE EXCEPTION 'review_mcp_auth_unavailable' USING ERRCODE='42501';
END $authorize$;
ALTER FUNCTION review_mcp_auth.authorize(uuid,uuid,text,uuid) OWNER TO review_mcp_auth_owner;

CREATE OR REPLACE FUNCTION review_mcp_auth.assert_authorized(p_subject uuid,p_client uuid,p_audience text,p_session uuid,p_expected_revision text DEFAULT NULL)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,review_mcp_auth SET lock_timeout='1s' SET statement_timeout='3s'
AS $assert$
DECLARE state jsonb;
BEGIN
  IF p_expected_revision IS NOT NULL AND p_expected_revision!~'^[0-9a-f]{32}$' THEN RAISE EXCEPTION 'review_mcp_auth_denied' USING ERRCODE='42501';END IF;
  state:=review_mcp_auth.authorize(p_subject,p_client,p_audience,p_session);
  IF state->>'active'<>'true' OR(p_expected_revision IS NOT NULL AND p_expected_revision<>state->>'revision') THEN RAISE EXCEPTION 'review_mcp_auth_denied' USING ERRCODE='42501';END IF;
  RETURN state->>'revision';
END $assert$;
ALTER FUNCTION review_mcp_auth.assert_authorized(uuid,uuid,text,uuid,text) OWNER TO review_mcp_auth_owner;

CREATE OR REPLACE FUNCTION review_mcp_auth.custom_access_token_hook(event jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,review_mcp_auth SET lock_timeout='1s' SET statement_timeout='3s'
AS $hook$
DECLARE claims jsonb:=event->'claims'; b review_mcp_auth.bindings%ROWTYPE;
BEGIN
  IF jsonb_typeof(claims) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'review_mcp_auth_hook_denied' USING ERRCODE='42501';END IF;
  IF NOT(claims?'client_id') THEN RETURN jsonb_build_object('claims',claims);END IF;
  -- Unknown OAuth clients keep all original issuance semantics. No UUID cast
  -- or metadata is allowed to select a query/table; at most two config rows.
  SELECT * INTO b FROM review_mcp_auth.bindings WHERE client_id::text=claims->>'client_id' FOR SHARE NOWAIT;
  IF NOT FOUND THEN RETURN jsonb_build_object('claims',claims);END IF;
  IF NOT b.enabled OR NOT b.dedicated_principal_verified OR claims->>'sub' IS DISTINCT FROM b.subject_id::text
    OR event->>'user_id' IS DISTINCT FROM b.subject_id::text OR claims->>'role' IS DISTINCT FROM 'authenticated'
    OR claims->'is_anonymous' IS DISTINCT FROM 'false'::jsonb THEN RAISE EXCEPTION 'review_mcp_auth_hook_denied' USING ERRCODE='42501';END IF;
  RETURN jsonb_build_object('claims',claims||jsonb_build_object('aud',b.audience,'role',b.token_role));
EXCEPTION WHEN lock_not_available OR query_canceled THEN RAISE EXCEPTION 'review_mcp_auth_hook_unavailable' USING ERRCODE='42501';
END $hook$;
ALTER FUNCTION review_mcp_auth.custom_access_token_hook(jsonb) OWNER TO review_mcp_auth_owner;

-- Boolean-only ordinary-session preflight BEFORE the provider details endpoint
-- (that endpoint can auto-approve an existing grant). No managed reviewer token.
CREATE OR REPLACE FUNCTION public.review_mcp_consent_bound(p_authorization_id text,p_expected_clients jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,review_mcp_auth SET lock_timeout='1s' SET statement_timeout='3s'
AS $consent$
DECLARE claims jsonb; subject uuid; session_id uuid; b review_mcp_auth.bindings%ROWTYPE;
 expected jsonb; actual jsonb; native_clients jsonb; row_count integer; counter review_mcp_auth.setup_daily%ROWTYPE; sampled timestamptz;
BEGIN
  IF session_user<>'authenticator' OR current_setting('role',true)<>'authenticated' THEN RETURN false;END IF;
  IF octet_length(current_setting('request.jwt.claims',true))>8192 THEN RETURN false;END IF;
  BEGIN claims:=current_setting('request.jwt.claims',true)::jsonb;subject:=(claims->>'sub')::uuid;session_id:=(claims->>'session_id')::uuid;
  EXCEPTION WHEN OTHERS THEN RETURN false;END;
  IF claims->>'role' IS DISTINCT FROM 'authenticated' OR claims->>'aud' IS DISTINCT FROM 'authenticated'
    OR claims?'client_id' OR claims->'is_anonymous' IS DISTINCT FROM 'false'::jsonb OR subject IS NULL OR session_id IS NULL
    OR jsonb_typeof(p_expected_clients) IS DISTINCT FROM 'array' OR jsonb_array_length(p_expected_clients)<>2
    OR octet_length(p_expected_clients::text)>8192 THEN RETURN false;END IF;
  SELECT jsonb_agg(jsonb_build_object('mode',CASE role_name WHEN 'cursor_batch_reviewer' THEN 'batch' ELSE 'scheduled' END,
    'id',client_id::text,'callback',callback_uri,'scopes',jsonb_build_array(consent_scopes)) ORDER BY role_name),count(*),
    jsonb_agg(jsonb_build_object('id',client_id::text,'callback',callback_uri,'scopes',jsonb_build_array(consent_scopes),'audience',audience) ORDER BY role_name)
    INTO expected,row_count,native_clients FROM(SELECT * FROM review_mcp_auth.bindings WHERE subject_id=subject AND enabled AND dedicated_principal_verified ORDER BY role_name FOR SHARE NOWAIT)locked;
  IF row_count<>2 THEN RETURN false;END IF;
  SELECT jsonb_agg(value ORDER BY value->>'mode') INTO actual FROM jsonb_array_elements(p_expected_clients);
  -- Expected role ordering is batch then scheduled. Exact JSON object key set,
  -- values and scopes; reordered array entries are accepted, extras are not.
  IF actual IS DISTINCT FROM expected THEN RETURN false;END IF;
  sampled:=clock_timestamp();
  INSERT INTO review_mcp_auth.setup_daily(singleton,budget_day,attempts)VALUES(true,(sampled AT TIME ZONE 'UTC')::date,0)ON CONFLICT DO NOTHING;
  SELECT * INTO STRICT counter FROM review_mcp_auth.setup_daily WHERE singleton FOR UPDATE NOWAIT;
  sampled:=clock_timestamp();
  IF counter.budget_day<>(sampled AT TIME ZONE 'UTC')::date THEN counter.attempts:=0;END IF;
  IF counter.attempts>=8 THEN RETURN false;END IF;
  UPDATE review_mcp_auth.setup_daily SET budget_day=(sampled AT TIME ZONE 'UTC')::date,attempts=counter.attempts+1 WHERE singleton;
  -- Everything after admission is an exception subtransaction: a failed
  -- protected lookup returns false while retaining the consumed attempt.
  BEGIN
    IF(SELECT count(*) FROM review_mcp_auth.consent_decisions)>=64
      OR EXISTS(SELECT 1 FROM review_mcp_auth.consent_decisions WHERE authorization_id=p_authorization_id) THEN RETURN false;END IF;
    RETURN review_mcp_auth.native_consent_binding(p_authorization_id,subject,session_id,native_clients);
  EXCEPTION WHEN OTHERS THEN RETURN false;END;
EXCEPTION WHEN OTHERS THEN RETURN false;
END $consent$;
ALTER FUNCTION public.review_mcp_consent_bound(text,jsonb) OWNER TO review_mcp_auth_owner;

-- Ordinary owner session only. Binding admission holds setup_daily until
-- COMMIT, serializing the lifetime capacity and unique authorization key. This
-- transaction ends before any provider request; losing its Boolean response
-- leaves the committed reservation unavailable to every subsequent POST/GET.
CREATE OR REPLACE FUNCTION public.review_mcp_consent_reserve_decision(p_authorization_id text,p_expected_clients jsonb,p_nonce_sha256 text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,review_mcp_auth SET lock_timeout='1s' SET statement_timeout='3s'
AS $decision$
DECLARE claims jsonb; inserted text;
BEGIN
  IF p_nonce_sha256 IS NULL OR p_nonce_sha256!~'^[0-9a-f]{64}$' THEN RETURN false;END IF;
  IF NOT public.review_mcp_consent_bound(p_authorization_id,p_expected_clients) THEN RETURN false;END IF;
  -- Keep the binding RPC's consumed attempt even when capacity/uniqueness
  -- rejects this decision. No record is released on a downstream failure.
  BEGIN
    IF(SELECT count(*) FROM review_mcp_auth.consent_decisions)>=64 THEN RETURN false;END IF;
    claims:=current_setting('request.jwt.claims',true)::jsonb;
    INSERT INTO review_mcp_auth.consent_decisions(authorization_id,subject_id,session_id,nonce_sha256)
      VALUES(p_authorization_id,(claims->>'sub')::uuid,(claims->>'session_id')::uuid,p_nonce_sha256)
      ON CONFLICT(authorization_id)DO NOTHING RETURNING authorization_id INTO inserted;
    RETURN inserted IS NOT NULL;
  EXCEPTION WHEN OTHERS THEN RETURN false;END;
EXCEPTION WHEN OTHERS THEN RETURN false;
END $decision$;
ALTER FUNCTION public.review_mcp_consent_reserve_decision(text,jsonb,text) OWNER TO review_mcp_auth_owner;

-- The private definer has no native Auth grants, membership, login or bypass.
-- Its only native seam is named EXECUTE on the two fixed postgres-owned helpers.
DO $grants$
DECLARE item record;
BEGIN
  IF has_schema_privilege('review_mcp_auth_owner','auth','USAGE') OR EXISTS(
    SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='auth' AND t.relkind='r'
    AND t.relname IN('users','oauth_clients','oauth_consents','sessions','oauth_authorizations')
    AND(has_any_column_privilege('review_mcp_auth_owner',t.oid,'SELECT') OR has_any_column_privilege('review_mcp_auth_owner',t.oid,'UPDATE'))) THEN
    RAISE EXCEPTION 'review_mcp_auth_unsafe_native_grant' USING ERRCODE='42501';
  END IF;
  FOR item IN SELECT oid,proowner,proacl FROM pg_proc WHERE oid IN(
    'review_mcp_auth.native_authorization_state(uuid,uuid,uuid)'::regprocedure,
    'review_mcp_auth.native_consent_binding(text,uuid,uuid,jsonb)'::regprocedure) LOOP
    IF item.proowner<>(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='postgres')
      OR NOT has_function_privilege('review_mcp_auth_owner',item.oid,'EXECUTE') OR EXISTS(
        SELECT 1 FROM aclexplode(COALESCE(item.proacl,acldefault('f',item.proowner))) acl
        WHERE acl.privilege_type<>'EXECUTE' OR acl.is_grantable
          OR acl.grantee NOT IN((SELECT oid FROM pg_catalog.pg_roles WHERE rolname='postgres'),(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='review_mcp_auth_owner'))) THEN
      RAISE EXCEPTION 'review_mcp_auth_native_helper_unavailable' USING ERRCODE='42501';
    END IF;
  END LOOP;
END $grants$;
REVOKE ALL ON SCHEMA review_mcp_auth FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON ALL TABLES IN SCHEMA review_mcp_auth FROM PUBLIC,anon,authenticated,service_role,cursor_batch_reviewer,grok_second_pass;
REVOKE ALL ON FUNCTION review_mcp_auth.binding_generation(),review_mcp_auth.authorize(uuid,uuid,text,uuid),
  review_mcp_auth.assert_authorized(uuid,uuid,text,uuid,text),review_mcp_auth.custom_access_token_hook(jsonb)
  FROM PUBLIC,anon,authenticated,service_role,cursor_batch_reviewer,grok_second_pass;
REVOKE ALL ON FUNCTION public.review_mcp_consent_bound(text,jsonb),public.review_mcp_consent_reserve_decision(text,jsonb,text) FROM PUBLIC,anon,service_role,cursor_batch_reviewer,grok_second_pass;
GRANT USAGE ON SCHEMA review_mcp_auth TO cursor_batch_reviewer,grok_second_pass,supabase_auth_admin;
GRANT EXECUTE ON FUNCTION review_mcp_auth.authorize(uuid,uuid,text,uuid),review_mcp_auth.assert_authorized(uuid,uuid,text,uuid,text) TO cursor_batch_reviewer,grok_second_pass;
GRANT EXECUTE ON FUNCTION review_mcp_auth.custom_access_token_hook(jsonb) TO supabase_auth_admin;
GRANT EXECUTE ON FUNCTION public.review_mcp_consent_bound(text,jsonb),public.review_mcp_consent_reserve_decision(text,jsonb,text) TO authenticated;
DO $events$
BEGIN
  IF EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='review_mcp_events_owner' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls) THEN
    GRANT USAGE ON SCHEMA review_mcp_auth TO review_mcp_events_owner;
    GRANT EXECUTE ON FUNCTION review_mcp_auth.authorize(uuid,uuid,text,uuid),review_mcp_auth.assert_authorized(uuid,uuid,text,uuid,text) TO review_mcp_events_owner;
  END IF;
END $events$;
SET LOCAL ROLE NONE;
REVOKE CREATE ON SCHEMA public FROM review_mcp_auth_owner;
DO $restore$
BEGIN
  IF current_user='postgres' AND NOT(SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname=current_user) THEN
    REVOKE review_mcp_auth_owner FROM postgres GRANTED BY postgres;
  END IF;
  IF EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid=m.roleid WHERE r.rolname IN('review_mcp_auth_owner','review_mcp_batch_auth','review_mcp_scheduled_auth')
    AND NOT(m.member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='postgres') AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option)) THEN
    RAISE EXCEPTION 'review_mcp_auth_installer_restore_failed' USING ERRCODE='42501';
  END IF;
END $restore$;
COMMIT;
