import Anthropic from '@anthropic-ai/sdk';
import type { Database } from 'db';
import { ownsRun } from 'db/ingestion';
import { dueForSighting, saveSighting } from 'db/sightings';
import { errorDetails } from './logging';

/** サムネイルからマッチ ID を読む。読めなければ null */
export type ReadMatchId = (imageUrl: string) => Promise<number | null>;

/** 1 回の実行で読む人数。未紐付けで配信中の人を 10 分おきに読んでも、毎分この人数で回りきる */
const PER_RUN = 3;
/** 同じ試合を別の画像で読み直すための間隔。Twitch のサムネイルは 5 分おきに変わるので、それより長くする */
const NEXT_READ_MS = 600_000;
/** ID が映っていなかったときの間隔。隠している人や試合の合間を、読み続けない */
const NEXT_READ_HIDDEN_MS = 1_800_000;

const PROMPT =
	'This is a frame from a Deadlock stream. If a match ID is visible (the number after "マッチ:" or "Match:", in the bottom-right corner during a match or the top-right corner of the results screen), answer with only its digits. If it is not visible, covered, or not fully readable, answer with only "none".';

export function matchIdReader(apiKey: string): ReadMatchId {
	const client = new Anthropic({ apiKey, maxRetries: 0, timeout: 15_000 });
	return async (imageUrl) => {
		// 画像は自分で取って中身を渡す。URL を渡す形は、Twitch の robots.txt が取得を断るので使えない
		const image = await fetch(imageUrl, { signal: AbortSignal.timeout(10_000) });
		if (!image.ok || image.headers.get('Content-Type') !== 'image/jpeg') throw new Error(`Thumbnail unavailable (${image.status})`);
		let binary = '';
		const bytes = new Uint8Array(await image.arrayBuffer());
		for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		const response = await client.messages.create({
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
		});
		const text = response.content.find((block) => block.type === 'text')?.text.trim() ?? '';
		return /^\d{8,10}$/.test(text) ? Number(text) : null;
	};
}

/** 保存しているサムネイルは一覧用の 640x360。マッチ ID の文字は小さいので、1080p で読む */
const fullSize = (thumbnailUrl: string) => thumbnailUrl.replace('-640x360.', '-1920x1080.');

/**
 * `request` は、確かになった試合を deadlock-api に 1 回だけ問い合わせる。未取り込みの試合は、問い合わせると
 * 取り込みの順番待ちに入る（数時間かかる）ので、管理者が候補を見に来るより先に頼んでおく
 */
export async function collectSightings(
	db: Database,
	runId: string,
	read: ReadMatchId,
	request: (matchId: number) => Promise<unknown>,
	now = Date.now(),
) {
	for (const row of await dueForSighting(db, now, PER_RUN)) {
		if (!(await ownsRun(db, runId))) break;
		const startedAt = Date.now();
		let matchId: number | null = null;
		let failed = false;
		try {
			matchId = await read(fullSize(row.thumbnailUrl));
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
		const confirmed = await saveSighting(
			db,
			runId,
			row.twitchId,
			matchId,
			at + (matchId === null && !failed ? NEXT_READ_HIDDEN_MS : NEXT_READ_MS),
			at,
		);
		if (confirmed)
			await request(matchId!).catch((error) =>
				// 頼めなくても、管理者が候補を出すときにもう一度問い合わせる
				console.warn('collector.sightings.request-failed', { runId, twitchId: row.twitchId, matchId, error: errorDetails(error) }),
			);
	}
}
