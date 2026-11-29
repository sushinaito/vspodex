export interface ClaudeReplayIdentity {readonly id?:string;readonly name?:string;readonly kind?:'channel'|'external';}
export interface ClaudeReplayOutcome {
 readonly stream_id:string;readonly status:'decided'|'pending';readonly participation_complete:boolean;
 readonly candidate_decisions:readonly {readonly row_id:string;readonly decision:'approve'|'reject'|'pending';readonly identity?:ClaudeReplayIdentity|null}[];
 readonly participants:readonly ClaudeReplayIdentity[];readonly excluded_mentions:readonly ClaudeReplayIdentity[];readonly unresolved:readonly string[];
}
export interface ClaudeReplayAnswer {
 readonly status:'parsed'|'pending'|'invalid'|'unsafe';readonly outcome:ClaudeReplayOutcome|null;
 readonly rawText:string|null;readonly reason:string;readonly toolAttempts:number;
}
/** Source-bound format validation; does not prove perception, participation or execution truth. */
export function parseClaudeReplayAnswer(content:unknown,caseSourceJSON:string):ClaudeReplayAnswer;
