import { expect, test } from "bun:test";
import { testDatabase } from "./d1";
import {
  cache,
  collector,
  eq,
  sightings,
  streamers,
} from "../packages/db/src/index";
import { getDetail } from "../packages/db/src/queries";
import { saveSteamLink } from "../packages/db/src/steam-links";
import { steamAdminAction } from "../apps/web/src/server/steam-admin";
import {
  parseSteamInput,
  steamApi,
  matchesPlayers,
} from "../apps/web/src/server/steam-api";
import { saveEnrichment } from "../apps/collector/src/enrichment";

const profile = (id: number) => ({
  account_id: id,
  personaname: `Player ${id}`,
  avatarmedium: "https://avatars.steamstatic.com/avatar.jpg",
});
function api(status = 200) {
  return steamApi(undefined, async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith("/rank"))
      return Response.json({ rank: 4, subrank: 2, badge: 42 }, { status });
    if (url.pathname.endsWith("/steam-search"))
      return Response.json([profile(55), profile(99)]);
    if (url.pathname.endsWith("/steam"))
      return Response.json(
        url.searchParams
          .get("account_ids")!
          .split(",")
          .map((id) => profile(Number(id))),
      );
    if (url.pathname.endsWith("/metadata"))
      return Response.json([
        {
          match_id: 123,
          players: [
            { account_id: 55, hero_id: 1 },
            { account_id: 99, hero_id: 1 },
            { account_id: 0, hero_id: 1 },
          ],
        },
      ]);
    if (url.pathname.endsWith("/heroes"))
      return Response.json([{ id: 1, name: "ヒーロー", images: {} }]);
    throw new Error("unexpected request");
  });
}
async function setup() {
  const result = await testDatabase();
  await result.db.insert(streamers).values([
    {
      twitchId: "1",
      steamAccountId: 10,
      firstSeenAt: 100,
      displayName: "配信者",
      durationSeconds: 120,
      viewerSeconds: 600,
      rankTier: 8,
      rankSubrank: 1,
      matchTimeSeconds: 500,
      recentMatches: [
        {
          matchId: 1,
          heroId: 1,
          heroName: "Old",
          heroImage: null,
          startedAt: 100,
          outcome: "win",
        },
      ],
    },
    {
      twitchId: "2",
      steamAccountId: 99,
      firstSeenAt: 100,
      displayName: "別の配信者",
    },
  ]);
  return result;
}
test("numeric Steam formats resolve precisely and vanity/foreign URLs are rejected", () => {
  for (const value of [
    "55",
    "[U:1:55]",
    "76561197960265783",
    "https://steamcommunity.com/profiles/76561197960265783/",
  ])
    expect(parseSteamInput(value)).toBe(55);
  for (const value of [
    "0",
    "4294967296",
    "-1",
    "1e3",
    "https://steamcommunity.com/id/name",
    "https://evil.example/profiles/76561197960265783",
    "https://steamcommunity.com@evil.example/profiles/76561197960265783",
  ])
    expect(() => parseSteamInput(value)).toThrow();
  expect(() => matchesPlayers({ match_id: 123, players: [] })).toThrow();
  expect(() => matchesPlayers([{ match_id: 123 }])).toThrow();
  expect(matchesPlayers([{ match_id: 999, players: [] }]).has(123)).toBe(false);
});
test("a match that is not ingested yet asks to wait instead of failing", async () => {
  const { db, sqlite } = await setup();
  const requests: URL[] = [];
  const pending = steamApi(undefined, async (input) => {
    requests.push(new URL(input instanceof Request ? input.url : String(input)));
    return Response.json({ status: 404, error: "No matches found" }, { status: 404 });
  });
  try {
    await expect(
      steamAdminAction(db, "admin", { action: "match", twitchId: "1", value: "123" }, pending),
    ).rejects.toThrow("まだ取り込まれていません");
    expect(requests.map((url) => url.pathname + url.search)).toEqual([
      "/v1/matches/metadata?match_ids=123&include_player_info=true&limit=1&match_mode=ranked%2Cunranked%2Cprivate_lobby%2Ccoop_bot",
    ]);
  } finally {
    sqlite.close();
  }
});
test("matches read from the stream suggest the accounts that appear in more than one of them", async () => {
  const { db, sqlite } = await setup();
  // 55 は全部、99 は 2 試合、ほかは 1 試合ずつ。205 は未取り込み、204 は 1 回しか読めていない
  const lineups: Record<number, number[]> = {
    201: [55, 99, 301],
    202: [55, 99, 302],
    203: [55, 303],
    204: [777, 55],
  };
  const asked: string[] = [];
  const stream = steamApi(undefined, async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith("/metadata")) {
      asked.push(url.searchParams.get("match_ids")!);
      return Response.json(
        url.searchParams
          .get("match_ids")!
          .split(",")
          .map(Number)
          .filter((id) => lineups[id])
          .map((id) => ({
            match_id: id,
            players: lineups[id].map((account_id) => ({ account_id, hero_id: 1 })),
          })),
      );
    }
    return Response.json(
      url.searchParams
        .get("account_ids")!
        .split(",")
        .map((id) => profile(Number(id))),
    );
  });
  const suggest = () =>
    steamAdminAction(db, "admin", { action: "suggest", twitchId: "1" }, stream);
  try {
    expect(await suggest()).toMatchObject({ candidates: [], note: expect.stringContaining("まだ読み取れていません") });
    expect(asked).toEqual([]);
    await db.insert(sightings).values([
      { twitchId: "1", matchId: 201, reads: 3, lastSeenAt: 5 },
      { twitchId: "1", matchId: 202, reads: 2, lastSeenAt: 4 },
      { twitchId: "1", matchId: 203, reads: 2, lastSeenAt: 3 },
      { twitchId: "1", matchId: 204, reads: 1, lastSeenAt: 2 },
      { twitchId: "1", matchId: 205, reads: 2, lastSeenAt: 1 },
      { twitchId: "2", matchId: 206, reads: 9, lastSeenAt: 9 },
    ]);
    const result = await suggest();
    expect(asked).toEqual(["201,202,203,205"]);
    expect(result).toMatchObject({
      kind: "candidates",
      note: expect.stringContaining("4試合のうち、3試合"),
      candidates: [
        { accountId: 55, name: "Player 55", seenIn: "3試合中3試合に出場", linkedTo: null },
        { accountId: 99, seenIn: "3試合中2試合に出場", linkedTo: "別の配信者に紐付け済み" },
      ],
    });
  } finally {
    sqlite.close();
  }
});
test("actions that take a value reject an empty one, and the others need none", async () => {
  const { db, sqlite } = await setup();
  try {
    for (const action of ["search", "match", "preview", "save"])
      for (const value of [undefined, "", "  ", "x".repeat(251)])
        await expect(
          steamAdminAction(db, "admin", { action, twitchId: "1", value }, api()),
        ).rejects.toThrow("入力内容を確認してください");
    await expect(
      steamAdminAction(db, "admin", { action: "delete", twitchId: "1", value: "1" }, api()),
    ).rejects.toThrow("入力内容を確認してください");
    await expect(
      steamAdminAction(db, "admin", { action: "suggest", twitchId: "1; drop" }, api()),
    ).rejects.toThrow("入力内容を確認してください");
    expect(
      await steamAdminAction(db, "admin", { action: "unlink-preview", twitchId: "1" }, api()),
    ).toMatchObject({ kind: "unlink-preview" });
  } finally {
    sqlite.close();
  }
});
test("three entry points use verified profile/rank and show duplicate registration", async () => {
  const { db, sqlite } = await setup();
  try {
    for (const action of ["search", "match"] as const) {
      const result = await steamAdminAction(
        db,
        "admin",
        { action, twitchId: "1", value: action === "match" ? "123" : "Player" },
        api(),
      );
      expect(result.kind).toBe("candidates");
      if (result.kind !== "candidates") throw new Error();
      expect(result.candidates).toHaveLength(2);
      expect(result.candidates[1].linkedTo).toContain("別の配信者");
      if (action === "match")
        expect(result.candidates[0].heroName).toBe("ヒーロー");
    }
    const result = await steamAdminAction(
      db,
      "admin",
      { action: "preview", twitchId: "1", value: "55" },
      api(),
    );
    if (result.kind !== "preview") throw new Error();
    expect(result.profile.name).toBe("Player 55");
    expect(result.rank.tier).toBe(4);
    expect(result.previousAccountId).toBe(10);
    await expect(saveSteamLink(db, result.token, "other")).rejects.toThrow();
    await expect(
      saveSteamLink(db, result.token, "admin", Date.now(), "2"),
    ).rejects.toThrow();
    await saveSteamLink(db, result.token, "admin");
    const row = (await db
      .select()
      .from(streamers)
      .where(eq(streamers.twitchId, "1"))
      .get())!;
    expect(row).toMatchObject({
      steamAccountId: 55,
      steamLinkVersion: 1,
      rankTier: 4,
      matchTimeSeconds: null,
      recentMatches: [],
      enrichmentDueAt: 0,
      durationSeconds: 120,
      viewerSeconds: 600,
    });
    await expect(saveSteamLink(db, result.token, "admin")).rejects.toThrow();
  } finally {
    sqlite.close();
  }
});
test("API failures block confirmation; unavailable rank can be confirmed explicitly", async () => {
  const { db, sqlite } = await setup();
  try {
    await expect(
      steamAdminAction(
        db,
        "admin",
        { action: "preview", twitchId: "1", value: "55" },
        api(429),
      ),
    ).rejects.toThrow("取得制限");
    expect(await db.select().from(cache)).toHaveLength(0);
    const result = await steamAdminAction(
      db,
      "admin",
      { action: "preview", twitchId: "1", value: "55" },
      api(404),
    );
    if (result.kind !== "preview") throw new Error();
    expect(result.rank.unavailable).toBe(true);
    await db.update(cache).set({ expiresAt: Date.now() - 1 });
    await expect(saveSteamLink(db, result.token, "admin")).rejects.toThrow(
      "有効期限",
    );
  } finally {
    sqlite.close();
  }
});
test("save rejects competing links, stale previews and reset confirmations atomically", async () => {
  const { db, sqlite } = await setup();
  try {
    const preview = () =>
      steamAdminAction(
        db,
        "admin",
        { action: "preview", twitchId: "1", value: "55" },
        api(),
      );
    const result = await preview();
    if (result.kind !== "preview") throw new Error();
    await db
      .update(streamers)
      .set({ steamAccountId: 55 })
      .where(eq(streamers.twitchId, "2"));
    await expect(saveSteamLink(db, result.token, "admin")).rejects.toThrow(
      "紐付け済み",
    );
    expect(
      (await db
        .select()
        .from(streamers)
        .where(eq(streamers.twitchId, "1"))
        .get())!.steamAccountId,
    ).toBe(10);
    await db
      .update(streamers)
      .set({ steamAccountId: 99 })
      .where(eq(streamers.twitchId, "2"));
    await db
      .update(streamers)
      .set({ steamLinkVersion: 1 })
      .where(eq(streamers.twitchId, "1"));
    await expect(saveSteamLink(db, result.token, "admin")).rejects.toThrow(
      "変更",
    );
    const another = await preview();
    if (another.kind !== "preview") throw new Error();
    await db.delete(cache);
    await expect(saveSteamLink(db, another.token, "admin")).rejects.toThrow();
  } finally {
    sqlite.close();
  }
});
test("collector cannot overwrite after linking away and back to the same Steam ID", async () => {
  const { db, sqlite } = await setup();
  try {
    await db.insert(collector).values({ id: 1, runId: "run" });
    const old = (await db
      .select()
      .from(streamers)
      .where(eq(streamers.twitchId, "1"))
      .get())!;
    await db
      .update(streamers)
      .set({ steamLinkVersion: 2 })
      .where(eq(streamers.twitchId, "1"));
    await saveEnrichment(
      db,
      "run",
      old,
      { kind: "ok", value: { tier: 1, subrank: 1 } },
      { kind: "ok", value: [] },
      { kind: "ok", value: 1 },
      Date.now(),
    );
    expect(
      (await db
        .select()
        .from(streamers)
        .where(eq(streamers.twitchId, "1"))
        .get())!.rankTier,
    ).toBe(8);
  } finally {
    sqlite.close();
  }
});

test("unlink requires a fresh confirmation, preserves Twitch metrics and rejects late collector results", async () => {
  const { db, sqlite } = await setup();
  try {
    await db.insert(collector).values({ id: 1, runId: "run" });
    const old = (await db
      .select()
      .from(streamers)
      .where(eq(streamers.twitchId, "1"))
      .get())!;
    const preview = await steamAdminAction(
      db,
      "admin",
      { action: "unlink-preview", twitchId: "1" },
      api(),
    );
    if (preview.kind !== "unlink-preview") throw new Error();
    expect(preview.accountId).toBe(10);
    expect(
      (await db
        .select()
        .from(streamers)
        .where(eq(streamers.twitchId, "1"))
        .get())!.steamAccountId,
    ).toBe(10);
    await expect(saveSteamLink(db, preview.token, "other")).rejects.toThrow();
    const stale = await steamAdminAction(
      db,
      "admin",
      { action: "preview", twitchId: "1", value: "55" },
      api(),
    );
    if (stale.kind !== "preview") throw new Error();
    await steamAdminAction(
      db,
      "admin",
      { action: "save", twitchId: "1", value: preview.token },
      api(),
    );
    await saveEnrichment(
      db,
      "run",
      old,
      { kind: "ok", value: { tier: 8, subrank: 1 } },
      { kind: "ok", value: old.recentMatches },
      { kind: "ok", value: 500 },
      Date.now(),
    );
    expect(
      await db
        .select()
        .from(streamers)
        .where(eq(streamers.twitchId, "1"))
        .get(),
    ).toMatchObject({
      steamAccountId: null,
      steamLinkVersion: 1,
      rankTier: null,
      rankSubrank: null,
      rankUpdatedAt: null,
      recentMatches: [],
      historyUpdatedAt: null,
      matchTimeSeconds: null,
      matchTimeUpdatedAt: null,
      durationSeconds: 120,
      viewerSeconds: 600,
    });
    await expect(saveSteamLink(db, stale.token, "admin")).rejects.toThrow(
      "変更",
    );
    await expect(saveSteamLink(db, preview.token, "admin")).rejects.toThrow();
    await expect(
      steamAdminAction(
        db,
        "admin",
        { action: "unlink-preview", twitchId: "1" },
        api(),
      ),
    ).rejects.toThrow("紐付けされていません");
  } finally {
    sqlite.close();
  }
});

test("unlink confirmation cannot remove a replacement link", async () => {
  const { db, sqlite } = await setup();
  try {
    const unlink = await steamAdminAction(
      db,
      "admin",
      { action: "unlink-preview", twitchId: "1" },
      api(),
    );
    const replacement = await steamAdminAction(
      db,
      "admin",
      { action: "preview", twitchId: "1", value: "55" },
      api(),
    );
    if (unlink.kind !== "unlink-preview" || replacement.kind !== "preview")
      throw new Error();
    await saveSteamLink(db, replacement.token, "admin");
    await expect(saveSteamLink(db, unlink.token, "admin")).rejects.toThrow(
      "変更",
    );
    expect(
      (await db
        .select()
        .from(streamers)
        .where(eq(streamers.twitchId, "1"))
        .get())!.steamAccountId,
    ).toBe(55);
  } finally {
    sqlite.close();
  }
});

test("unobserved match history waits for a stream while ready and unavailable states remain distinct", async () => {
  const { db, sqlite } = await setup();
  try {
    const status = async () =>
      (await getDetail(db, "1"))!.data.deadlockActivity?.status;
    expect(await status()).toBe("waiting");
    await db
      .update(streamers)
      .set({ isLive: true })
      .where(eq(streamers.twitchId, "1"));
    expect(await status()).toBe("pending");
    await db
      .update(streamers)
      .set({ enrichmentError: "Unavailable" })
      .where(eq(streamers.twitchId, "1"));
    expect(await status()).toBe("unavailable");
    await db
      .update(streamers)
      .set({ historyUpdatedAt: Date.now() })
      .where(eq(streamers.twitchId, "1"));
    expect(await status()).toBe("ready");
  } finally {
    sqlite.close();
  }
});

test("a rank blocked by Cloudflare is a failure, not an unavailable rank", async () => {
  const blocked = steamApi(
    undefined,
    async () =>
      new Response("<html>Attention Required! | Cloudflare</html>", {
        status: 403,
        headers: { "Content-Type": "text/html; charset=UTF-8" },
      }),
  );
  await expect(blocked.rank(55)).rejects.toThrow("再試行");
  const unavailable = steamApi(undefined, async () => new Response("", { status: 403 }));
  expect(await unavailable.rank(55)).toBeNull();
});
