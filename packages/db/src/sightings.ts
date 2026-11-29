import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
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
/** 選手がわかった試合がこれだけあれば、紐付け先を自動で決めてよい。居合わせただけの人が 3 試合続けて同じ試合に出ることは、まずない */
const LINK_MATCHES = 3;
/** これより前に読めた試合は、もう deadlock-api に問い合わせない。取り込みは 1 時間ほどで済むので、1 日たっても無い試合は来ない */
const RESOLVE_WINDOW_MS = 86_400_000;

const ownRun = (db: Database, runId: string) =>
  db
    .select({ id: collector.id })
    .from(collector)
    .where(and(eq(collector.id, 1), eq(collector.runId, runId)));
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

/** 読んだ結果を残し、次に読む時刻を決める。読めた試合は回数を 1 つ増やす（`matchId` が null なら時刻だけ）。実行の持ち主でなくなっていたら、どちらも書かない */
export async function saveSighting(
  db: Database,
  runId: string,
  twitchId: string,
  matchId: number | null,
  nextReadAt: number,
  at = Date.now(),
) {
  const next = db
    .update(streamers)
    .set({ sightingDueAt: nextReadAt })
    .where(and(eq(streamers.twitchId, twitchId), exists(ownRun(db, runId))));
  if (matchId === null) return void (await next);
  await db.batch([
    db
      .insert(sightings)
      .select(
        db
          .select({
            twitchId: sql<string>`${twitchId}`.as("twitchId"),
            matchId: sql<number>`${matchId}`.as("matchId"),
            reads: sql<number>`1`.as("reads"),
            lastSeenAt: sql<number>`${at}`.as("lastSeenAt"),
            players: sql<null>`NULL`.as("players"),
          })
          .from(collector)
          .where(and(eq(collector.id, 1), eq(collector.runId, runId))),
      )
      .onConflictDoUpdate({
        target: [sightings.twitchId, sightings.matchId],
        set: { reads: sql`${sightings.reads} + 1`, lastSeenAt: at },
      }),
    next,
  ]);
}

/** 確かで、選手がまだわからない試合を、新しい順に */
export async function unresolvedMatches(db: Database, now: number, limit = 50) {
  const rows = await db
    .selectDistinct({ matchId: sightings.matchId })
    .from(sightings)
    .where(
      and(
        gte(sightings.reads, CONFIRMED_READS),
        isNull(sightings.players),
        gt(sightings.lastSeenAt, now - RESOLVE_WINDOW_MS),
      ),
    )
    .orderBy(desc(sightings.matchId))
    .limit(limit);
  return rows.map((row) => row.matchId);
}

/** 試合に出ていた選手を残す。実行の持ち主でなくなっていたら書かない */
export async function saveMatchPlayers(
  db: Database,
  runId: string,
  matchId: number,
  players: number[],
) {
  await db
    .update(sightings)
    .set({ players })
    .where(and(eq(sightings.matchId, matchId), exists(ownRun(db, runId))));
}

/** 出場した試合の多い順に、アカウントと試合数 */
function appearances(lineups: number[][]) {
  const counts = new Map<number, number>();
  for (const players of lineups)
    for (const accountId of players)
      counts.set(accountId, (counts.get(accountId) ?? 0) + 1);
  return [...counts]
    .map(([accountId, matches]) => ({ accountId, matches }))
    .sort((a, b) => b.matches - a.matches);
}

/**
 * その人の配信から読めた確かな試合（`seen`）、そのうち選手がわかった試合（`resolved`）と、複数の試合に出ている人。
 * 同じ試合に居合わせただけの人は 1 試合にしか出ないので、残るのは本人と、いつも組んでいる人
 */
export async function sightingCandidates(db: Database, twitchId: string) {
  const rows = await db
    .select({ players: sightings.players })
    .from(sightings)
    .where(confirmed(twitchId));
  const lineups = rows.flatMap((row) => (row.players ? [row.players] : []));
  return {
    seen: rows.length,
    resolved: lineups.length,
    accounts: appearances(lineups)
      .filter((row) => row.matches >= 2)
      .slice(0, 5),
  };
}

/**
 * 紐付け先を自動で決めてよい人と、そのアカウント。選手がわかった試合が `LINK_MATCHES` 以上あり、その全部に出ている
 * アカウントが（ほかの配信者に紐付け済みの人を除いて）1 人だけのとき。いつも組んでいる人がいて 2 人残るなら、決めない。
 * 管理者が一度でも紐付けや解除をした人は、管理者の判断を上書きしないよう、対象にしない
 */
export async function linkable(db: Database) {
  const [rows, linked] = await Promise.all([
    db
      .select({ twitchId: sightings.twitchId, players: sightings.players })
      .from(sightings)
      .innerJoin(streamers, eq(streamers.twitchId, sightings.twitchId))
      .where(
        and(
          gte(sightings.reads, CONFIRMED_READS),
          isNotNull(sightings.players),
          isNull(streamers.steamAccountId),
          eq(streamers.steamLinkVersion, 0),
        ),
      ),
    db
      .select({ accountId: streamers.steamAccountId })
      .from(streamers)
      .where(isNotNull(streamers.steamAccountId)),
  ]);
  const taken = new Set(linked.map((row) => row.accountId));
  const lineups = new Map<string, number[][]>();
  for (const row of rows)
    lineups.set(row.twitchId, [
      ...(lineups.get(row.twitchId) ?? []),
      row.players!,
    ]);
  return [...lineups].flatMap(([twitchId, matches]) => {
    if (matches.length < LINK_MATCHES) return [];
    const always = appearances(matches).filter(
      (row) => row.matches === matches.length && !taken.has(row.accountId),
    );
    return always.length === 1
      ? [{ twitchId, accountId: always[0].accountId, matches: matches.length }]
      : [];
  });
}
