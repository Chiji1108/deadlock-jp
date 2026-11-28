import {
  CONFIRMED_READS,
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  sightings,
  sql,
  streamers,
} from 'db'
import type { Database } from 'db'
import { rateLimit } from 'db/auth-schema'
import { saveSteamLink, storeLinkPreview, SteamLinkError } from 'db/steam-links'
import type { createAuth } from '@/lib/auth/config'
import { parseSteamInput, steamApi } from './steam-api'

/** 値を入力する操作と、配信者だけで決まる操作 */
export type SteamActionInput =
  | {
      action: 'search' | 'match' | 'preview' | 'save'
      twitchId: string
      value: string
    }
  | { action: 'suggest'; twitchId: string }
  | { action: 'unlink-preview'; twitchId: string }
function parseInput(raw: unknown): SteamActionInput {
  const input = raw as Record<'action' | 'twitchId' | 'value', unknown> | null
  if (
    input &&
    typeof input.twitchId === 'string' &&
    /^\d{1,30}$/.test(input.twitchId)
  ) {
    const { action, twitchId, value } = input
    if (action === 'suggest' || action === 'unlink-preview')
      return { action, twitchId }
    if (
      (action === 'search' ||
        action === 'match' ||
        action === 'preview' ||
        action === 'save') &&
      typeof value === 'string' &&
      value.trim() &&
      value.length <= 250
    )
      return { action, twitchId, value: value.trim() }
  }
  throw new SteamLinkError('入力内容を確認してください。')
}
export type SteamCandidate = {
  accountId: number
  name: string
  avatar: string | null
  heroName?: string
  heroImage?: string | null
  /** 配信から読めた試合のうち、何試合に出ていたか */
  seenIn?: string
  linkedTo: string | null
}
export async function requireSteamAdmin(
  db: Database,
  auth: ReturnType<typeof createAuth>,
  headers: Headers,
) {
  if (headers.get('origin') !== new URL(String(auth.options.baseURL)).origin)
    throw new SteamLinkError('サイト内から操作してください。')
  const session = await auth.api.getSession({ headers })
  if (!session?.user.isAdmin)
    throw new SteamLinkError('管理者としてログインしてください。')
  const now = Date.now()
  const key = `steam-admin:${session.user.id}`
  const [limit] = await db
    .insert(rateLimit)
    .values({ id: key, key, count: 1, lastRequest: now })
    .onConflictDoUpdate({
      target: rateLimit.key,
      set: {
        count: sql`CASE WHEN ${rateLimit.lastRequest} <= ${now - 60000} THEN 1 ELSE ${rateLimit.count} + 1 END`,
        lastRequest: sql`CASE WHEN ${rateLimit.lastRequest} <= ${now - 60000} THEN ${now} ELSE ${rateLimit.lastRequest} END`,
      },
    })
    .returning({ count: rateLimit.count })
  if (limit.count > 20)
    throw new SteamLinkError(
      '操作回数が多いため、1分ほど待ってからお試しください。',
    )
  return session.user.id
}
export async function steamAdminAction(
  db: Database,
  adminId: string,
  raw: unknown,
  api = steamApi(),
) {
  const input = parseInput(raw)
  const target = await db
    .select()
    .from(streamers)
    .where(
      and(
        eq(streamers.twitchId, input.twitchId),
        isNotNull(streamers.firstSeenAt),
      ),
    )
    .get()
  if (!target)
    throw new SteamLinkError(
      '配信者が見つかりません。画面を再読み込みしてください。',
    )
  if (input.action === 'unlink-preview') {
    if (target.steamAccountId === null)
      throw new SteamLinkError('Steamアカウントは紐付けされていません。')
    const token = await storeLinkPreview(db, {
      adminId,
      twitchId: target.twitchId,
      streamerName: target.displayName,
      expectedAccountId: target.steamAccountId,
      expectedFirstSeenAt: target.firstSeenAt!,
      expectedVersion: target.steamLinkVersion,
      accountId: null,
      name: '',
      avatar: null,
      rank: {
        accountId: target.steamAccountId,
        tier: null,
        subrank: null,
        unavailable: false,
        updatedAt: null,
      },
    })
    return {
      kind: 'unlink-preview' as const,
      token,
      accountId: target.steamAccountId,
      streamerName: target.displayName,
    }
  }
  const annotate = async (
    candidates: Omit<SteamCandidate, 'linkedTo'>[],
  ): Promise<SteamCandidate[]> => {
    if (!candidates.length) return []
    const links = await db
      .select({
        accountId: streamers.steamAccountId,
        name: streamers.displayName,
        id: streamers.twitchId,
      })
      .from(streamers)
      .where(
        inArray(
          streamers.steamAccountId,
          candidates.map((p) => p.accountId),
        ),
      )
    return candidates.map((p) => {
      const linked = links.find((row) => row.accountId === p.accountId)
      return {
        ...p,
        linkedTo: linked
          ? linked.id === target.twitchId
            ? '現在の紐付け先'
            : `${linked.name || linked.id}に紐付け済み`
          : null,
      }
    })
  }
  if (input.action === 'suggest') {
    // 配信のサムネイルから読めた試合（collector がためる）を引き、複数の試合に出ている人を候補にする。
    // 同じ試合に居合わせただけの人は 1 試合にしか出ないので、残るのは本人と、いつも組んでいる人
    const seen = await db
      .select({ matchId: sightings.matchId })
      .from(sightings)
      .where(
        and(
          eq(sightings.twitchId, target.twitchId),
          gte(sightings.reads, CONFIRMED_READS),
        ),
      )
      .orderBy(desc(sightings.lastSeenAt))
      .limit(10)
    if (!seen.length)
      return {
        kind: 'candidates' as const,
        candidates: [],
        note: '配信画面からマッチIDをまだ読み取れていません。マッチIDを隠している配信では読み取れません。',
      }
    const matches = await api.matches(seen.map((row) => row.matchId))
    const appearances = new Map<number, number>()
    for (const players of matches.values())
      for (const p of players)
        appearances.set(p.accountId, (appearances.get(p.accountId) ?? 0) + 1)
    const repeated = [...appearances]
      .filter(([, count]) => count >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
    const profiles = repeated.length
      ? await api.profiles(repeated.map(([accountId]) => accountId))
      : []
    return {
      kind: 'candidates' as const,
      candidates: await annotate(
        repeated.map(([accountId, count]) => {
          const profile = profiles.find((row) => row.accountId === accountId)
          return {
            accountId,
            name: profile?.name ?? `Steam ID: ${accountId}`,
            avatar: profile?.avatar ?? null,
            seenIn: `${matches.size}試合中${count}試合に出場`,
          }
        }),
      ),
      note:
        `配信画面から読み取った${seen.length}試合のうち、${matches.size}試合がDeadlock APIに取り込み済みです。` +
        (repeated.length
          ? ''
          : '2試合以上に出ているアカウントがまだありません。'),
    }
  }
  const { value } = input
  if (input.action === 'save') {
    if (!/^[\da-f-]{36}$/.test(value))
      throw new SteamLinkError('確認内容が不正です。')
    return {
      kind: 'saved' as const,
      ...(await saveSteamLink(db, value, adminId, Date.now(), target.twitchId)),
    }
  }
  if (input.action === 'search') {
    if (value.length > 100)
      throw new SteamLinkError('名前は100文字以内で入力してください。')
    return {
      kind: 'candidates' as const,
      candidates: await annotate(await api.search(value)),
    }
  }
  if (input.action === 'match') {
    if (
      !/^\d{1,16}$/.test(value) ||
      !Number.isSafeInteger(Number(value)) ||
      Number(value) <= 0
    )
      throw new SteamLinkError('マッチIDは正の整数で入力してください。')
    const players = (await api.matches([Number(value)])).get(Number(value))
    if (!players)
      throw new SteamLinkError(
        'この試合はDeadlock APIにまだ取り込まれていません。マッチIDを確かめ、試合が終わってから数時間待って再試行してください。',
      )
    if (!players.length) return { kind: 'candidates' as const, candidates: [] }
    const [profiles, heroes] = await Promise.all([
      api.profiles(players.map((p) => p.accountId)),
      api.heroes(),
    ])
    return {
      kind: 'candidates' as const,
      candidates: await annotate(
        players.map((p) => {
          const profile = profiles.find((row) => row.accountId === p.accountId)
          const hero = heroes.find((row) => row.id === p.heroId)
          return {
            accountId: p.accountId,
            name: profile?.name ?? `Steam ID: ${p.accountId}`,
            avatar: profile?.avatar ?? null,
            heroName: hero?.name ?? `Hero ${p.heroId ?? '?'}`,
            heroImage: hero?.image ?? null,
          }
        }),
      ),
    }
  }
  const id = parseSteamInput(value)
  const duplicate = await db
    .select()
    .from(streamers)
    .where(eq(streamers.steamAccountId, id))
    .get()
  if (duplicate)
    throw new SteamLinkError(
      duplicate.twitchId === target.twitchId
        ? 'このアカウントは現在の紐付け先です。'
        : '別の配信者に紐付け済みです。',
    )
  const [profiles, rank] = await Promise.all([api.profiles([id]), api.rank(id)])
  const profile = profiles.find((p) => p.accountId === id)
  if (!profile?.nameAvailable)
    throw new SteamLinkError(
      'プレイヤーネームを確認できませんでした。時間をおいて再試行してください。',
    )
  const preview = {
    adminId,
    twitchId: target.twitchId,
    streamerName: target.displayName,
    expectedAccountId: target.steamAccountId,
    expectedFirstSeenAt: target.firstSeenAt!,
    expectedVersion: target.steamLinkVersion,
    accountId: id,
    name: profile.name,
    avatar: profile.avatar,
    rank: {
      accountId: id,
      tier: rank?.tier ?? null,
      subrank: rank?.subrank ?? null,
      unavailable: rank === null,
      updatedAt: rank ? Date.now() : null,
    },
  }
  const token = await storeLinkPreview(db, preview)
  // The client gets a one-use confirmation token; never accepts rank data on save.
  return {
    kind: 'preview' as const,
    token,
    profile,
    rank: preview.rank,
    previousAccountId: target.steamAccountId,
    streamerName: target.displayName,
  }
}
