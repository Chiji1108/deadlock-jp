import { expect, test } from "bun:test";
import { testDatabase } from "./d1";
import { collector, eq, sightings, streamers } from "../packages/db/src/index";
import { resetMeasurements } from "../packages/db/src/reset";
import { ORIGINAL_MEASUREMENT_START } from "../packages/db/src/time";
import { collectSightings } from "../apps/collector/src/sightings";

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
      live("a", { sightingDueAt: 3 }),
      live("b", { sightingDueAt: 1 }),
      live("c", { sightingDueAt: 2 }),
      live("d", { sightingDueAt: 4 }),
    ]);
    await db.insert(sightings).values(
      Array.from({ length: 6 }, (_, i) => ({ twitchId: "enough", matchId: 100 + i, reads: 2, lastSeenAt: 1 })),
    );
    await collectSightings(
      db,
      "run",
      async (url) => {
        read.push(url);
        return url.includes("_b-") ? 144000001 : url.includes("_c-") ? null : Promise.reject(new Error("gone"));
      },
      async () => {},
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
    const requested: number[] = [];
    const again = async (runId: string) => {
      await db.update(streamers).set({ sightingDueAt: 0 });
      await collectSightings(db, runId, async () => 144000001, async (matchId) => {
        requested.push(matchId);
        throw new Error("deadlock-api is down");
      });
    };
    await again("run");
    // 1 回読めただけでは、読み間違いかもしれないので頼まない
    expect(requested).toEqual([]);
    await again("run");
    await again("run");
    expect(await db.select().from(sightings)).toMatchObject([{ twitchId: "a", matchId: 144000001, reads: 3 }]);
    // 確かになった 2 回目に 1 度だけ頼む。頼むのに失敗しても、読んだ結果は残る
    expect(requested).toEqual([144000001]);
    await db.update(collector).set({ runId: "other" });
    await again("run").catch(() => {});
    expect((await db.select().from(sightings))[0].reads).toBe(3);
    expect(requested).toEqual([144000001]);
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
    }, async () => {});
    expect(read.length).toBe(1);
    expect(await db.select().from(sightings)).toEqual([]);
    expect((await db.select().from(streamers)).map((row) => row.sightingDueAt)).toEqual([1, 2]);
  } finally {
    sqlite.close();
  }
});
