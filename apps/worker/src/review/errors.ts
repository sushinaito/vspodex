export class ReviewDeferred extends Error {}
/** A D1 reservation (provider ledger, YouTube feature claim) whose outcome is
 * unknown: it may still commit until its deadline fence, so the corrections
 * dispatcher must treat it as unknown (and latch), never as "unavailable". */
export class ReservationUnknown extends Error {
  constructor(cause?: unknown) { super('reservation_unknown; outcome may have committed', cause === undefined ? undefined : { cause }); this.name = 'ReservationUnknown'; }
}
