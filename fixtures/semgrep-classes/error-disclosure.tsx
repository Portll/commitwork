// Fixture for manifests/semgrep-classes/error-disclosure.yaml: URL text rendered by a component.
declare function loginErrorText(code: string | null): string;

export function Notice({ url }: { url: URL }) {
	const notice = url.searchParams.get('message');
	return (
		<div>
			{notice && (
				// ruleid: cw-web-url-text-to-cookie-or-page
				<p class='notice'>{notice}</p>
			)}
		</div>
	);
}

export function LoginNotice({ url }: { url: URL }) {
	const text = loginErrorText(url.searchParams.get('error'));
	// ok: cw-web-url-text-to-cookie-or-page
	return <p class='notice'>{text}</p>;
}
