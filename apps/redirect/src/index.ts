/**
 * streamers.deadlock.jp を、配信者ボード（https://deadlock.jp）へ転送する。
 * ボードは 2026/11/19 から 11/28 まで streamers.deadlock.jp にあった。パスと検索の条件は同じなので、そのまま渡す
 */
export default {
	fetch(request: Request): Response {
		const url = new URL(request.url);
		url.protocol = 'https:';
		url.host = 'deadlock.jp';
		return Response.redirect(url.href, 301);
	},
};
