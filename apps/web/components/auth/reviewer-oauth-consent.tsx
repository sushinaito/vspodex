export interface ReviewerConsentView {
  authorizationId:string;mode:'batch'|'scheduled';clientName:string;callback:string;scopes:readonly string[];
  approveNonce:string;denyNonce:string;
}

const escapeHtml=(value:string)=>value.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]!));

/** One standalone route document, without React's unsupported legacy server
 * renderer, application layout/profile work, scripts or remote assets. */
export function renderReviewerOAuthConsent(view:ReviewerConsentView):string {
  const forms=(['approve','deny'] as const).map(decision=>`<form action="/auth/reviewer-consent" method="post" data-decision="${decision}">
    <input type="hidden" name="authorization_id" value="${escapeHtml(view.authorizationId)}"><input type="hidden" name="decision" value="${decision}">
    <input type="hidden" name="nonce" value="${escapeHtml(decision==='approve'?view.approveNonce:view.denyNonce)}">
    <button type="submit" style="padding:.7rem 1rem;margin:.5rem 0">${decision==='approve'?'Approve connection':'Deny connection'}</button>
  </form>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Reviewer connection consent</title></head><body style="font-family:system-ui;max-width:40rem;margin:3rem auto;padding:1rem">
    <main><h1>Connect the ${view.mode==='batch'?'30-minute batch':'scheduled sweep'} reviewer</h1>
      <p>This connection uses the dedicated reviewer account. Approve only the connection you started.</p>
      <dl><dt>Application</dt><dd>${escapeHtml(view.clientName)}</dd><dt>Registered callback</dt><dd>${escapeHtml(view.callback)}</dd>
        <dt>Requested scopes</dt><dd>${escapeHtml(view.scopes.join(', ')||'None')}</dd></dl>
      <p>Approving authorizes the configured reviewer connection. Routine work remains controlled by its separate release and activation gates.</p>
      ${forms}
    </main></body></html>`;
}
