import { randomUUID } from 'node:crypto';

const MICROS_PER_USD = 1_000_000;

export interface ReviewReservation {
  day: string;
  requestId: string;
}

export interface InstantReviewSpendLedger {
  spent(day: string): Promise<number>;
  reserve(day: string, usd: number, capUsd: number): Promise<ReviewReservation | null>;
  settle(reservation: ReviewReservation, usd: number): Promise<void>;
}

type Query = (sql: string, params: unknown[]) => Promise<Array<Record<string, unknown>>>;

function micros(usd: number): number {
  const value = Math.ceil(usd * MICROS_PER_USD);
  if (!Number.isSafeInteger(value) || value < 0) throw Error('Invalid instant review cost');
  return value;
}

export function createInstantReviewSpendLedger(query: Query): InstantReviewSpendLedger {
  return {
    async spent(day) {
      const [row] = await query(
        'SELECT COALESCE(SUM(micros), 0) AS used FROM app_review_spend WHERE day = ?1',
        [day],
      );
      if (typeof row?.used !== 'number' || !Number.isSafeInteger(row.used) || row.used < 0) {
        throw Error('Instant review spending unavailable');
      }
      return row.used / MICROS_PER_USD;
    },

    async reserve(day, usd, capUsd) {
      // D1 serializes the cap check and reservation in one write. A lost acknowledgement
      // leaves a conservative charge. The caller dispatches only on an acknowledged insert.
      const requestId = randomUUID();
      const cap = Math.floor(capUsd * MICROS_PER_USD);
      if (!Number.isSafeInteger(cap) || cap < 0) throw Error('Invalid instant review cap');
      const rows = await query(
        `INSERT INTO app_review_spend(day, request_id, micros)
         SELECT ?1, ?2, ?3 WHERE ?3 <= ?4 - (
           SELECT COALESCE(SUM(micros), 0) FROM app_review_spend WHERE day = ?1
         )
         RETURNING request_id`,
        [day, requestId, micros(usd), cap],
      );
      if (rows.length === 0) return null;
      if (rows.length !== 1 || rows[0]?.request_id !== requestId) {
        throw Error('Unconfirmed instant review reservation');
      }
      return { day, requestId };
    },

    async settle({ day, requestId }, usd) {
      // Store an absolute cost against the original request so repeating settlement
      // cannot refund it twice, including after midnight.
      const [row] = await query(
        `UPDATE app_review_spend SET micros = ?3
         WHERE day = ?1 AND request_id = ?2 RETURNING request_id`,
        [day, requestId, micros(usd)],
      );
      if (row?.request_id !== requestId) throw Error('Unconfirmed instant review settlement');
    },
  };
}
