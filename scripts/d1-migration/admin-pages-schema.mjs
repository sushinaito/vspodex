// Admin review pages list the newest rows first. PostgreSQL sorted these
// small reads; D1 walks (created_at,id) so each page's row limit bounds what
// it reads, and the id keeps equal timestamps in one fixed order.
//
// The collaborator index is partial on purpose. It complements the ported
// pending-only index, and SQLite offers a partial index only to a query that
// spells the same predicate, so no existing review_status='approved' lookup
// can be re-planned onto it.
export const adminPagesSchemaStatements=[
 {id:'admin-pages-channel-created',sql:'CREATE INDEX app_admin_channel_created ON public__channel(created_at,id)'},
 {id:'admin-pages-collaborator-reviewed',sql:"CREATE INDEX app_admin_collaborator_reviewed ON public__stream_collaborator(review_status,created_at,id) WHERE review_status<>'pending'"},
];
