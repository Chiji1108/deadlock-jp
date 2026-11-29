import { expect, test } from "bun:test";
import { testDatabase } from "./d1";
import { collector, eq, sightings, streamers } from "../packages/db/src/index";
import { resetMeasurements } from "../packages/db/src/reset";
import { ORIGINAL_MEASUREMENT_START } from "../packages/db/src/time";
import { collectSightings, linkSightings } from "../apps/collector/src/sightings";
import { dueForSighting } from "../packages/db/src/sightings";

const thumbnail = (id: string) =>
  `https://static-cdn.jtvnw.net/previews-ttv/live_user_${id}-640x360.jpg`;
const live = (twitchId: string, values: Partial<typeof streamers.$inferInsert> = {}) => ({
  twitchId,
  isLive: true,
  firstSeenAt: 1,
  thumbnailUrl: thumbnail(twitchId),
  ...values,
});

test("only live unlinked streamers that are due are read, three per run, at full size", async () => {
  const { db, sqlite } = await testDatabase();
  const now = 10_000_000;
  const read: string[] = [];
  try {
    await db.insert(collector).values({ id: 1, runId: "run", leaseUntil: Date.now() + 120000 });
    await db.insert(streamers).values([
      live("linked", { steamAccountId: 1 }),
      live("offline", { isLive: false }),
      live("waiting", { sightingDueAt: now + 1 }),
      live("no-thumbnail", { thumbnailUrl: null }),
      live("enough"),
      live("stale", { sightingDueAt: 5 }),
      live("a", { sightingDueAt: 3 }),
      live("b", { sightingDueAt: 1 }),
      live("c", { sightingDueAt: 2 }),
      live("d", { sightingDueAt: 4 }),
    ]);
    await db.insert(sightings).values(
      // enough は選手がわかった試合が 6 つ。stale の 6 つは、選手がわからないまま 1 日たったので数えない
      ["enough", "stale"].flatMap((twitchId) =>
        Array.from({ length: 6 }, (_, i) => ({
          twitchId,
          matchId: 100 + i,
          reads: 2,
          lastSeenAt: 1,
          players: twitchId === "enough" ? [1] : null,
        })),
      ),
    );
    expect((await dueForSighting(db, 86_400_000 + 5, 9)).map((row) => row.twitchId)).toContain("stale");
    expect((await dueForSighting(db, 86_400_000 + 5, 9)).map((row) => row.twitchId)).not.toContain("enough");
    await db.update(sightings).set({ lastSeenAt: now }).where(eq(sightings.twitchId, "stale"));
    await collectSightings(
      db,
      "run",
      async (url) => {
        read.push(url);
        return url.includes("_b-") ? 144000001 : url.includes("_c-") ? null : Promise.reject(new Error("gone"));
      },
      now,
    );
    expect(read).toEqual(["b", "c", "a"].map((id) => thumbnail(id).replace("640x360", "1920x1080")));
    expect(await db.select().from(sightings).where(eq(sightings.twitchId, "b"))).toMatchObject([
      { matchId: 144000001, reads: 1 },
    ]);
    const due = Object.fromEntries(
      (await db.select().from(streamers)).map((row) => [row.twitchId, row.sightingDueAt]),
    );
    // 読めた・失敗したら 10 分後、映っていなければ 30 分後。番が来なかった人はそのまま
    const at = Date.now();
    expect(due.b).toBeGreaterThan(at + 590_000);
    expect(due.b).toBeLessThan(at + 610_000);
    expect(due.c).toBeGreaterThan(at + 1_790_000);
    expect(due.a).toBeGreaterThan(at + 590_000);
    expect(due.a).toBeLessThan(at + 610_000);
    expect(due.d).toBe(4);
  } finally {
    sqlite.close();
  }
});

test("reading the same match again counts up, a run that lost its lease writes nothing, and a reset clears the sightings", async () => {
  const { db, sqlite } = await testDatabase();
  try {
    await db.insert(collector).values({ id: 1, runId: "run", leaseUntil: Date.now() + 120000 });
    await db.insert(streamers).values([live("a")]);
    const again = async (runId: string) => {
      await db.update(streamers).set({ sightingDueAt: 0 });
      await collectSightings(db, runId, async () => 144000001);
    };
    await again("run");
    await again("run");
    await again("run");
    expect(await db.select().from(sightings)).toMatchObject([{ twitchId: "a", matchId: 144000001, reads: 3, players: null }]);
    await db.update(collector).set({ runId: "other" });
    await again("run").catch(() => {});
    expect((await db.select().from(sightings))[0].reads).toBe(3);
    expect((await db.select().from(streamers))[0].sightingDueAt).toBe(0);
    await resetMeasurements(db, ORIGINAL_MEASUREMENT_START);
    expect(await db.select().from(sightings)).toEqual([]);
    expect(await db.select().from(streamers)).toEqual([]);
  } finally {
    sqlite.close();
  }
});

test("when the next collection takes over, the rest of the streamers are left for it", async () => {
  const { db, sqlite } = await testDatabase();
  const read: string[] = [];
  try {
    await db.insert(collector).values({ id: 1, runId: "run", leaseUntil: 0 });
    await db.insert(streamers).values([live("a", { sightingDueAt: 1 }), live("b", { sightingDueAt: 2 })]);
    await collectSightings(db, "run", async (url) => {
      read.push(url);
      // a を読んでいる間に、次の収集が始まった
      await db.update(collector).set({ runId: "next" });
      return 144000001;
    });
    expect(read.length).toBe(1);
    expect(await db.select().from(sightings)).toEqual([]);
    expect((await db.select().from(streamers)).map((row) => row.sightingDueAt)).toEqual([1, 2]);
  } finally {
    sqlite.close();
  }
});

test("players of confirmed matches are fetched, and a streamer is linked once one account is in all of three matches", async () => {
  const { db, sqlite } = await testDatabase();
  const now = 100_000_000;
  // 55 は solo の全試合に出ている。duo は 66 と 67 がいつも一緒。partner の相方 10 は紐付け済みだが、それでも 2 人いるので決めない
  const lineups: Record<number, number[]> = {
    1: [55, 301], 2: [55, 302], 3: [55, 303],
    11: [66, 67], 12: [66, 67], 13: [66, 67, 304],
    21: [77, 10], 22: [77, 10], 23: [77, 10],
    31: [88], 32: [88],
    41: [99], 42: [99], 43: [99],
    51: [44], 52: [44], 53: [44],
  };
  const asked: number[][] = [];
  const matches = async (ids: number[]) => {
    asked.push(ids);
    return {
      kind: "ok" as const,
      value: new Map(
        ids.filter((id) => lineups[id]).map((id) => [id, lineups[id].map((accountId) => ({ accountId, heroId: null }))]),
      ),
    };
  };
  const seen = (twitchId: string, ids: number[], values = {}) =>
    ids.map((matchId) => ({ twitchId, matchId, reads: 2, lastSeenAt: now, ...values }));
  try {
    await db.insert(collector).values({ id: 1, runId: "run", leaseUntil: 0 });
    await db.insert(streamers).values([
      live("solo"),
      live("duo"),
      live("partner"),
      live("friend", { steamAccountId: 10, steamLinkVersion: 1 }),
      live("two"),
      // 管理者が一度解除した人は、自動では付けない
      live("unlinked", { steamLinkVersion: 2 }),
      live("unread"),
    ]);
    await db.insert(sightings).values([
      ...seen("solo", [1, 2, 3]),
      // 読めたのが 1 回だけの試合、1 日より前の試合、まだ取り込まれていない試合は、数えない
      ...seen("solo", [4], { reads: 1 }),
      ...seen("solo", [5], { lastSeenAt: now - 86_400_001 }),
      ...seen("solo", [6]),
      ...seen("duo", [11, 12, 13]),
      ...seen("partner", [21, 22, 23]),
      ...seen("two", [31, 32]),
      ...seen("unlinked", [41, 42, 43]),
      ...seen("unread", [51, 52, 53], { reads: 1 }),
    ]);
    await linkSightings(db, "other", matches, now);
    expect((await db.select().from(sightings)).every((row) => row.players === null)).toBe(true);
    await linkSightings(db, "run", matches, now);
    expect(asked[1].toSorted((a, b) => a - b)).toEqual([1, 2, 3, 6, 11, 12, 13, 21, 22, 23, 31, 32, 41, 42, 43]);
    const linked = async () =>
      Object.fromEntries((await db.select().from(streamers)).map((row) => [row.twitchId, row.steamAccountId]));
    expect(await linked()).toEqual({ solo: 55, duo: null, partner: null, friend: 10, two: null, unlinked: null, unread: null });
    expect(await db.select().from(streamers).where(eq(streamers.twitchId, "solo"))).toMatchObject([
      { steamLinkVersion: 1, enrichmentDueAt: 0, rankTier: null },
    ]);
    // 選手がわかった試合は、もう問い合わせない
    await linkSightings(db, "run", matches, now);
    expect(asked[2]).toEqual([6]);
    // two は 3 試合目で決まる。同じアカウントをあとから別の人に付けることはない
    lineups[33] = [88];
    lineups[61] = lineups[62] = lineups[63] = [88];
    await db.insert(streamers).values(live("late"));
    await db.insert(sightings).values([...seen("two", [33]), ...seen("late", [61, 62, 63])]);
    await linkSightings(db, "run", matches, now);
    expect(await linked()).toMatchObject({ two: 88, late: null });
  } finally {
    sqlite.close();
  }
});

test("when deadlock-api fails, nothing is linked and the matches are asked again", async () => {
  const { db, sqlite } = await testDatabase();
  try {
    await db.insert(collector).values({ id: 1, runId: "run", leaseUntil: 0 });
    await db.insert(streamers).values(live("a"));
    await db.insert(sightings).values([1, 2, 3].map((matchId) => ({ twitchId: "a", matchId, reads: 2, lastSeenAt: 5 })));
    await linkSightings(db, "run", async () => ({ kind: "error", error: "HTTP 500", retryAt: 0 }), 10);
    await linkSightings(db, "run", async () => ({ kind: "unavailable" }), 10);
    expect(await db.select().from(streamers)).toMatchObject([{ steamAccountId: null }]);
    expect((await db.select().from(sightings)).map((row) => row.players)).toEqual([null, null, null]);
  } finally {
    sqlite.close();
  }
});
