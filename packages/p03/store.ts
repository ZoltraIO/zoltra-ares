import type { Pool, PoolClient } from 'pg';
import { Value } from '@sinclair/typebox/value';
import {
  ReviewIntent, ReviewReceipt, type ReviewIntent as Intent, type StaffKey,
} from '../contracts/p03.js';
import { P03Error } from './errors.js';

type ReviewRow = {
  receipt: ReviewReceipt;
  revision: number;
  handoff_fingerprint: string;
  decision_fingerprint: string | null;
  write_intent: unknown;
};

export type StoredReview = ReviewRow;

async function transaction<T>(pool: Pool, run: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    const result = await run(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch (rollbackError) {
      discard = true;
      throw new AggregateError([error, rollbackError], 'P03 transaction and rollback failed');
    }
    throw error;
  } finally {
    db.release(discard);
  }
}

export class P03Store {
  constructor(private readonly pool: Pool) {}

  async withLock<T>(key: string, run: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let locked = false;
    try {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
      locked = true;
      return await run();
    } finally {
      try {
        if (locked) await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
      } finally {
        client.release();
      }
    }
  }

  async findHandoff(labId: string, requestId: string): Promise<{
    fingerprint: string; receipt: ReviewReceipt;
  } | null> {
    const { rows: [row] } = await this.pool.query<{
      handoff_fingerprint: string; receipt: ReviewReceipt;
    }>(`SELECT handoff_fingerprint, receipt FROM p03_reviews
      WHERE lab_id=$1 AND handoff_request_id=$2`, [labId, requestId]);
    return row ? { fingerprint: row.handoff_fingerprint, receipt: row.receipt } : null;
  }

  async getReview(labId: string, reviewId: string): Promise<StoredReview | null> {
    const { rows: [row] } = await this.pool.query<ReviewRow>(`SELECT
      receipt, revision, handoff_fingerprint, decision_fingerprint, write_intent
      FROM p03_reviews WHERE lab_id=$1 AND review_id=$2`, [labId, reviewId]);
    return row ?? null;
  }

  async setIntent(args: {
    labId: string; reviewId: string; expectedRevision: number;
    intent: Intent; decisionFingerprint?: string;
  }): Promise<void> {
    if (!Value.Check(ReviewIntent, args.intent)) throw new P03Error(500, 'invalid_intent');
    const updated = await this.pool.query(`UPDATE p03_reviews SET
      write_intent=$1::jsonb, decision_fingerprint=COALESCE($2, decision_fingerprint)
      WHERE lab_id=$3 AND review_id=$4 AND revision=$5`, [
      JSON.stringify(args.intent), args.decisionFingerprint ?? null,
      args.labId, args.reviewId, args.expectedRevision,
    ]);
    if (!updated.rowCount) throw new P03Error(409, 'review_conflict');
  }

  async createReview(args: {
    labId: string; reviewId: string; requestId: string; fingerprint: string;
    receipt: ReviewReceipt; actor: StaffKey; createdAt: string;
  }): Promise<void> {
    const { labId, reviewId, requestId, fingerprint, receipt, actor, createdAt } = args;
    try {
      await transaction(this.pool, async (db) => {
        await db.query(`INSERT INTO p03_reviews(
          lab_id, review_id, handoff_request_id, handoff_fingerprint, decision_fingerprint,
          status, receipt, revision, created_at, updated_at)
          VALUES ($1,$2,$3,$4,NULL,$5,$6::jsonb,1,$7,$7)`, [
          labId, reviewId, requestId, fingerprint, receipt.status, JSON.stringify(receipt), createdAt,
        ]);
        await db.query(`INSERT INTO p03_review_steps(
          lab_id, review_id, revision, operation, actor_issuer, actor_subject, recorded_at, receipt)
          VALUES ($1,$2,1,'handoff',$3,$4,$5,$6::jsonb)`, [
          labId, reviewId, actor.issuer, actor.subject, createdAt, JSON.stringify(receipt),
        ]);
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw new P03Error(409, 'request_conflict');
      throw error;
    }
  }

  async updateReview(args: {
    labId: string; reviewId: string; expectedRevision: number; operation: 'review' | 'reply' | 'release';
    actor: StaffKey; receipt: ReviewReceipt; decisionFingerprint: string;
  }): Promise<void> {
    const { labId, reviewId, expectedRevision, operation, actor, receipt, decisionFingerprint } = args;
    const revision = expectedRevision + 1;
    await transaction(this.pool, async (db) => {
      const updated = await db.query(`UPDATE p03_reviews SET
        status=$1, receipt=$2::jsonb, decision_fingerprint=$3, revision=$4, updated_at=$5,
        write_intent=NULL
        WHERE lab_id=$6 AND review_id=$7 AND revision=$8`, [
        receipt.status, JSON.stringify(receipt), decisionFingerprint, revision,
        receipt.updated_at, labId, reviewId, expectedRevision,
      ]);
      if (!updated.rowCount) throw new P03Error(409, 'review_conflict');
      await db.query(`INSERT INTO p03_review_steps(
        lab_id, review_id, revision, operation, actor_issuer, actor_subject, recorded_at, receipt)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`, [
        labId, reviewId, revision, operation, actor.issuer, actor.subject,
        receipt.updated_at, JSON.stringify(receipt),
      ]);
    });
  }
}
