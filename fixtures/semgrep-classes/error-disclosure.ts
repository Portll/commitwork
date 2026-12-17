// Fixture for manifests/semgrep-classes/error-disclosure.yaml.
declare const env: { API_URL: string };
declare function connectFail(origin: string, back: string, reason: string, cookies?: string[]): Response;
declare function reasonCookie(reason: string): string;
declare function jsonResponse(body: unknown, status?: number): Response;
declare function errorResponse(message: string): unknown;
declare function loginErrorText(code: string | null): string;
declare const axios: { get(url: string): Promise<{ data: unknown }> };
declare const log: { error: (...a: unknown[]) => void };
declare const MESSAGES: Record<string, string>;
type Res = { status(n: number): Res; json(b: unknown): void; send(b: unknown): void; cookie(n: string, v: string): void };

// --- cw-web-url-text-to-cookie-or-page ---

export function oauthCallback(req: Request, origin: string, back: string) {
	const url = new URL(req.url);
	const providerError = url.searchParams.get('error');
	if (providerError) {
		const desc = url.searchParams.get('error_description') ?? providerError;
		// ruleid: cw-web-url-text-to-cookie-or-page
		return connectFail(origin, back, desc);
	}
	// ok: cw-web-url-text-to-cookie-or-page
	return connectFail(origin, back, providerError === 'access_denied' ? 'Access was declined.' : 'That did not complete.');
}

export function expressFlash(req: { query: Record<string, string> }, res: Res) {
	// ruleid: cw-web-url-text-to-cookie-or-page
	res.cookie('flash', req.query.message);
	// ok: cw-web-url-text-to-cookie-or-page
	res.cookie('flash', MESSAGES[req.query.message] ?? '');
}

export function headerCookie(req: Request, headers: Headers) {
	const reason = new URL(req.url).searchParams.get('reason') ?? '';
	// ruleid: cw-web-url-text-to-cookie-or-page
	headers.append('Set-Cookie', reasonCookie(reason));
}

export function renderPage(req: Request, ctx: { render: (d: unknown) => Response }) {
	// ruleid: cw-web-url-text-to-cookie-or-page
	return ctx.render({ errorMessage: new URL(req.url).searchParams.get('message') ?? '' });
}

export function renderMapped(req: Request, ctx: { render: (d: unknown) => Response }) {
	// ok: cw-web-url-text-to-cookie-or-page
	return ctx.render({ error: loginErrorText(new URL(req.url).searchParams.get('error')) });
}

export function domText(el: HTMLElement) {
	const p = new URLSearchParams(location.search);
	// ruleid: cw-web-url-text-to-cookie-or-page
	el.textContent = p.get('msg');
}

// --- cw-web-upstream-error-relayed ---

export async function proxy(req: Request, path: string, out: Headers) {
	let upstream: Response;
	try {
		upstream = await fetch(`${env.API_URL}/rest/v1/${encodeURIComponent(path)}`, { method: req.method });
	} catch {
		return jsonResponse({ message: 'Something went wrong' }, 502);
	}
	// ruleid: cw-web-upstream-error-relayed
	return new Response(upstream.body, { status: upstream.status, headers: out });
}

export async function proxyChecked(req: Request, out: Headers) {
	const upstream = await fetch(`${env.API_URL}/rest/v1/items`, { method: req.method });
	if (!upstream.ok) {
		log.error('upstream failed', upstream.status);
		return jsonResponse({ error: 'Something went wrong on our side.' }, 502);
	}
	// ok: cw-web-upstream-error-relayed
	return new Response(upstream.body, { status: upstream.status, headers: out });
}

export async function relayText() {
	const r = await fetch(`${env.API_URL}/status`);
	const text = await r.text();
	// ruleid: cw-web-upstream-error-relayed
	return new Response(text, { status: r.status });
}

export async function expressRelay(res: Res) {
	try {
		return res.json((await axios.get(`${env.API_URL}/x`)).data);
	} catch (err) {
		const e = err as { response: { status: number; data: unknown } };
		// ruleid: cw-web-upstream-error-relayed
		return res.status(e.response.status).json(e.response.data);
	}
}

export async function decompressLocally(url: string) {
	const res = await fetch(url);
	if (!res.ok || !res.body) return false;
	const gz = new Uint8Array(await res.arrayBuffer());
	const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'));
	// ok: cw-web-upstream-error-relayed
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

// --- cw-web-error-detail-in-response ---

export function rpcFailed(error: { code?: string; message?: string; hint?: string }) {
	if (error.code === '42501') {
		// ruleid: cw-web-error-detail-in-response
		return jsonResponse({ success: false, error: error.message }, 403);
	}
	console.error('rpc failed', error.message);
	// ok: cw-web-error-detail-in-response
	return jsonResponse({ success: false, error: error.code === '23505' ? 'conflict' : 'unexpected' }, 409);
}

export function expressCatch(res: Res, dbError: { hint: string }) {
	// ruleid: cw-web-error-detail-in-response
	res.status(500).json({ hint: dbError.hint });
}

export function wrapped(e: { message: string }) {
	// ruleid: cw-web-error-detail-in-response
	return jsonResponse(errorResponse(e.message), 400);
}

// --- cw-web-internal-word-in-response ---

export function provisioning(platform: string) {
	return jsonResponse({
		success: false,
		// ruleid: cw-web-internal-word-in-response
		error: `${platform} system user token not found or expired`,
	}, 400);
}

export function notConfigured() {
	// ruleid: cw-web-internal-word-in-response
	return new Response('The connect is not configured on this site (FACEBOOK_CONNECT_SYSTEM_CONFIG_ID).', { status: 404 });
}

export function storedFailure() {
	// ruleid: cw-web-internal-word-in-response
	return { ok: false, error: 'The site has no token in Vault' };
}

export function internalLogged(platform: string) {
	console.info(`${platform} system user token not found or expired`);
	// ok: cw-web-internal-word-in-response
	return jsonResponse({ success: false, error: 'We could not reach the platform just now. Please try again.' }, 503);
}

export function codeList(codes: string[]) {
	// ok: cw-web-internal-word-in-response
	return jsonResponse({ retryable: codes.includes('57014') }, 200);
}

// --- cw-web-enumeration-wording ---

export function invite(taken: boolean, email: string) {
	// ruleid: cw-web-enumeration-wording
	if (taken) return { ok: false, status: 409, error: `A user with email ${email} already exists` };
	// ok: cw-web-enumeration-wording
	return { ok: false, status: 409, error: "We couldn't invite that address. Check it, or contact support." };
}

const AUTH_MESSAGES: Record<string, string> = {
	// ruleid: cw-web-enumeration-wording
	user_not_found: 'We could not find an account for those details.',
	// ruleid: cw-web-enumeration-wording
	over_email_send_rate_limit: 'Too many emails have been sent to that address. Please wait and try again.',
	// ok: cw-web-enumeration-wording
	invalid_credentials: "That email and password didn't work. Check them and try again.",
};

export function redeem(res: Res) {
	// ruleid: cw-web-enumeration-wording
	res.status(400).json({ error: 'This coupon has expired' });
}

export function mergedNotFound() {
	// ok: cw-web-enumeration-wording
	return jsonResponse({ error: 'User not found' }, 404);
}

// --- cw-web-refusal-split-from-not-found ---

export function getInvoice(row: { owner: string } | null, me: string) {
	// ruleid: cw-web-refusal-split-from-not-found
	if (!row) return jsonResponse({ error: 'Not found' }, 404);
	if (row.owner !== me) {
		return jsonResponse({ error: 'Not yours' }, 403);
	}
	return jsonResponse(row, 200);
}

export function getInvoiceMerged(row: { owner: string } | null, me: string) {
	// ok: cw-web-refusal-split-from-not-found
	if (!row || row.owner !== me) return jsonResponse({ error: 'Not found' }, 404);
	return jsonResponse(row, 200);
}

export { AUTH_MESSAGES };
