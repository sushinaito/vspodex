import {createServerClient,type CookieOptions} from '@supabase/ssr';
import {cookies} from 'next/headers';
import {boundAuthCall,createAuthBudget,registerAuthBudget} from '@/lib/supabase/auth-bound';
import {createReviewerConsentHandler,readReviewerConsentJson,createReviewerConsentAuthFetch} from '@/lib/auth/reviewer-oauth-consent';

export const dynamic='force-dynamic';

function trustedConfiguration(){
  if(process.env.REVIEW_MCP_CONSENT!=='on')return null;
  try {
    const scopes:unknown=JSON.parse(process.env.REVIEW_MCP_CONSENT_SCOPES??'');
    // Public env references must stay literal for Next's Worker build inlining.
    return {origin:process.env.REVIEW_MCP_CONSENT_ORIGIN,issuer:(process.env.NEXT_PUBLIC_SUPABASE_URL??'')+'/auth/v1',
      ownerSub:process.env.REVIEW_MCP_CONSENT_OWNER_SUB,apiKey:process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      clients:[{mode:'batch',id:process.env.REVIEW_MCP_BATCH_CLIENT_ID,callback:process.env.REVIEW_MCP_BATCH_CALLBACK_URL,scopes},
        {mode:'scheduled',id:process.env.REVIEW_MCP_SCHEDULED_CLIENT_ID,callback:process.env.REVIEW_MCP_SCHEDULED_CALLBACK_URL,scopes}]};
  }catch {return null;}
}

async function handle(request:Request){
  const config=trustedConfiguration();
  return createReviewerConsentHandler(config,{
    async loadSession(signal){
      const cookieStore=await cookies(),{budget,fetch}=createAuthBudget();
      // Match the shared SSR cookie adapter and request budget, while bounding
      // this gate's SDK bodies before parsing. Other Auth routes stay unchanged.
      const supabase=createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!,process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,{
        global:{fetch:createReviewerConsentAuthFetch(fetch,signal)},cookies:{
          getAll(){return cookieStore.getAll();},
          setAll(cookiesToSet){try {cookiesToSet.forEach(({name,value,options})=>cookieStore.set(name,value,options as CookieOptions));}
            catch {/* Same SSR rule: read-only cookie contexts cannot persist rotation. */}},
        },
      });
      registerAuthBudget(supabase,budget);
      return boundAuthCall(supabase,async()=>{
        const snapshot=await supabase.auth.getSession();
        const captured=snapshot.data.session?.access_token;
        if(snapshot.error||!captured)return null;
        // The cookie snapshot is untrusted until getUser verifies this exact
        // bearer. Never use its embedded user or the profile/dev-auth loader.
        const verified=await supabase.auth.getUser(captured);
        return verified.error||!verified.data.user?null:{userId:verified.data.user.id,accessToken:captured};
      },{signal});
    },
    async reserveDecision(proof,signal){
      if(!config)return false;
      const answer=await fetch((process.env.NEXT_PUBLIC_SUPABASE_URL??'')+'/rest/v1/rpc/review_mcp_consent_reserve_decision',{
        method:'POST',redirect:'manual',headers:{authorization:'Bearer '+proof.session.accessToken,
          apikey:process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY??'','content-type':'application/json'},
        body:JSON.stringify({p_authorization_id:proof.authorizationId,p_expected_clients:proof.clients,p_nonce_sha256:proof.nonceSha256}),signal,
      });
      return await readReviewerConsentJson(answer,signal,1024)===true;
    },
    async authorizeBinding(proof,signal){
      if(!config)return false;
      const answer=await fetch((process.env.NEXT_PUBLIC_SUPABASE_URL??'')+'/rest/v1/rpc/review_mcp_consent_bound',{
        method:'POST',redirect:'manual',headers:{authorization:'Bearer '+proof.session.accessToken,
          apikey:process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY??'','content-type':'application/json'},
        body:JSON.stringify({p_authorization_id:proof.authorizationId,p_expected_clients:proof.clients}),signal,
      });
      return await readReviewerConsentJson(answer,signal,1024)===true;
    },
  })(request);
}

export const GET=handle;
export const POST=handle;
