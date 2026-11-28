import Anthropic from '@anthropic-ai/sdk';
import { CONFIRMED_READS, and, asc, collector, eq, exists, gte, isNotNull, isNull, lt, lte, sightings, sql, streamers } from 'db';
import type { Database } from 'db';
import { renewRun } from 'db/ingestion';
import { errorDetails } from './logging';

/** サムネイルからマッチ ID を読む。読めなければ null。`signal` が切れたら、途中でもやめる */
export type ReadMatchId = (imageUrl: string, signal: AbortSignal) => Promise<number | null>;

/** 1 回の実行で読む人数。未紐付けで配信中の人を 10 分おきに読んでも、毎分この人数で回りきる */
const PER_RUN = 3;
/** 同じ試合を別の画像で読み直すための間隔。Twitch のサムネイルは 5 分おきに変わるので、それより長くする */
const NEXT_READ_MS = 600_000;
/** ID が映っていなかったときの間隔。隠している人や試合の合間を、読み続けない */
const NEXT_READ_HIDDEN_MS = 1_800_000;
/** 確かな試合がこれだけたまったら、その人はもう読まない。本人に絞るには 3 試合でほぼ足りる */
const ENOUGH_MATCHES = 6;
/** 読み取りに使ってよい時間。長引くと次の分の収集がロックで飛ぶので、残りは次の実行に回す */
const BUDGET_MS = 30_000;

const PROMPT =
	'This is a frame from a Deadlock stream. If a match ID is visible (the number after "マッチ:" or "Match:", in the bottom-right corner during a match or the top-right corner of the results screen), answer with only its digits. If it is not visible, covered, or not fully readable, answer with only "none".';

export function matchIdReader(apiKey: string): ReadMatchId {
	const client = new Anthropic({ apiKey, maxRetries: 0, timeout: 15_000 });
	return async (imageUrl, signal) => {
		// 画像は自分で取って中身を渡す。URL を渡す形は、Twitch の robots.txt が取得を断るので使えない
		const image = await fetch(imageUrl, { signal });
		if (!image.ok || image.headers.get('Content-Type') !== 'image/jpeg') throw new Error(`Thumbnail unavailable (${image.status})`);
		let binary = '';
		const bytes = new Uint8Array(await image.arrayBuffer());
		for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		const response = await client.messages.create(
			{
				model: 'claude-haiku-5-5',
				max_tokens: 64,
				// 数字を写すだけなので、考えさせない
				thinking: { type: 'disabled' },
				output_config: { effort: 'low' },
				messages: [
					{
						role: 'user',
						content: [
							{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: btoa(binary) } },
							{ type: 'text', text: PROMPT },
						],
					},
				],
			},
			{ signal },
		);
		const text = response.content.find((block) => block.type === 'text')?.text.trim() ?? '';
		return /^\d{8,10}$/.test(text) ? Number(text) : null;
	};
}

/** 保存しているサムネイルは一覧用の 640x360。マッチ ID の文字は小さいので、1080p で読む */
const fullSize = (thumbnailUrl: string) => thumbnailUrl.replace('-640x360.', '-1920x1080.');

export async function collectSightings(db: Database, runId: string, read: ReadMatchId, now = Date.now()) {
	const confirmed = db
		.select({ count: sql<number>`count(*)` })
		.from(sightings)
		.where(and(eq(sightings.twitchId, streamers.twitchId), gte(sightings.reads, CONFIRMED_READS)));
	const rows = await db
		.select({ twitchId: streamers.twitchId, thumbnailUrl: streamers.thumbnailUrl })
		.from(streamers)
		.where(
			and(
				eq(streamers.isLive, true),
				isNull(streamers.steamAccountId),
				isNotNull(streamers.thumbnailUrl),
				lte(streamers.sightingDueAt, now),
				lt(sql`(${confirmed})`, ENOUGH_MATCHES),
			),
		)
		.orderBy(asc(streamers.sightingDueAt))
		.limit(PER_RUN);
	const ownRun = db
		.select({ id: collector.id })
		.from(collector)
		.where(and(eq(collector.id, 1), eq(collector.runId, runId)));
	// 1 人が遅くても、全体でこの時間を超えない。切れたら、残りの人は次の実行で読む
	const budget = AbortSignal.timeout(BUDGET_MS);
	for (const row of rows) {
		if (budget.aborted) break;
		await renewRun(db, runId);
		const startedAt = Date.now();
		let matchId: number | null = null;
		let failed = false;
		try {
			matchId = await read(fullSize(row.thumbnailUrl!), budget);
		} catch (error) {
			// 配信が終わった直後は画像が取れない。API の一時的な失敗もある。隠れているのとは違うので、短い間隔で読み直す
			failed = true;
			console.warn('collector.sightings.read-failed', {
				runId,
				twitchId: row.twitchId,
				durationMs: Date.now() - startedAt,
				error: errorDetails(error),
			});
		}
		const at = Date.now();
		const next = db
			.update(streamers)
			.set({ sightingDueAt: at + (matchId === null && !failed ? NEXT_READ_HIDDEN_MS : NEXT_READ_MS) })
			.where(and(eq(streamers.twitchId, row.twitchId), exists(ownRun)));
		if (matchId === null) await next;
		else
			await db.batch([
				db
					.insert(sightings)
					.select(
						db
							.select({
								twitchId: sql<string>`${row.twitchId}`.as('twitchId'),
								matchId: sql<number>`${matchId}`.as('matchId'),
								reads: sql<number>`1`.as('reads'),
								lastSeenAt: sql<number>`${at}`.as('lastSeenAt'),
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
}
