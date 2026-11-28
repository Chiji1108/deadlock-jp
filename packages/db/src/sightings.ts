import {
  and,
  asc,
  desc,
  eq,
  exists,
  gte,
  isNotNull,
  isNull,
  lt,
  lte,
  sql,
} from "drizzle-orm";
import type { Database } from "./index";
import { collector, sightings, streamers } from "./schema";

/** この回数読めた試合だけを確かとみなす（1 回きりの読み間違いを入れない） */
const CONFIRMED_READS = 2;
/** 確かな試合がこれだけたまった人は、もう読まない。本人に絞るには 3 試合でほぼ足りる */
const ENOUGH_MATCHES = 6;

const confirmed = (twitchId: typeof streamers.twitchId | string) =>
  and(
    eq(sightings.twitchId, twitchId),
    gte(sightings.reads, CONFIRMED_READS),
  );

/** サムネイルを読む番が来ている人。未紐付けで配信中、確かな試合がまだ足りない人を、待った順に */
export function dueForSighting(db: Database, now: number, limit: number) {
  const enough = db
    .select({ count: sql<number>`count(*)` })
    .from(sightings)
    .where(confirmed(streamers.twitchId));
  return db
    .select({
      twitchId: streamers.twitchId,
      thumbnailUrl: sql<string>`${streamers.thumbnailUrl}`,
    })
    .from(streamers)
    .where(
      and(
        eq(streamers.isLive, true),
        isNull(streamers.steamAccountId),
        isNotNull(streamers.thumbnailUrl),
        lte(streamers.sightingDueAt, now),
        lt(sql`(${enough})`, ENOUGH_MATCHES),
      ),
    )
    .orderBy(asc(streamers.sightingDueAt))
    .limit(limit);
}

/**
 * 読んだ結果を残し、次に読む時刻を決める。読めた試合は回数を 1 つ増やす（`matchId` が null なら時刻だけ）。
 * 実行の持ち主でなくなっていたら、どちらも書かない。
 * この読みで試合が確かになったとき（ちょうど `CONFIRMED_READS` 回目）だけ true を返す
 */
export async function saveSighting(
  db: Database,
  runId: string,
  twitchId: string,
  matchId: number | null,
  nextReadAt: number,
  at = Date.now(),
) {
  const ownRun = db
    .select({ id: collector.id })
    .from(collector)
    .where(and(eq(collector.id, 1), eq(collector.runId, runId)));
  const next = db
    .update(streamers)
    .set({ sightingDueAt: nextReadAt })
    .where(and(eq(streamers.twitchId, twitchId), exists(ownRun)));
  if (matchId === null) {
    await next;
    return false;
  }
  const [saved] = await db.batch([
    db
      .insert(sightings)
      .select(
        db
          .select({
            twitchId: sql<string>`${twitchId}`.as("twitchId"),
            matchId: sql<number>`${matchId}`.as("matchId"),
            reads: sql<number>`1`.as("reads"),
            lastSeenAt: sql<number>`${at}`.as("lastSeenAt"),
          })
          .from(collector)
          .where(and(eq(collector.id, 1), eq(collector.runId, runId))),
      )
      .onConflictDoUpdate({
        target: [sightings.twitchId, sightings.matchId],
        set: { reads: sql`${sightings.reads} + 1`, lastSeenAt: at },
      })
      .returning({ reads: sightings.reads }),
    next,
  ]);
  return saved.at(0)?.reads === CONFIRMED_READS;
}

/** その人の配信から読めた確かな試合を、新しい順に */
export async function confirmedMatches(
  db: Database,
  twitchId: string,
  limit = 10,
) {
  const rows = await db
    .select({ matchId: sightings.matchId })
    .from(sightings)
    .where(confirmed(twitchId))
    .orderBy(desc(sightings.lastSeenAt))
    .limit(limit);
  return rows.map((row) => row.matchId);
}
