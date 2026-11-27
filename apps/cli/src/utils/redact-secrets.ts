// ---------------------------------------------------------------------------
// Secret redaction for user-visible inspection views (subagent Active Context
// and Memory). These views surface raw model payloads, which can contain
// credentials the user pasted into a session. Values are redacted at display
// time — never mutate the underlying runtime data.
// ---------------------------------------------------------------------------

const SECRET_KEY_PATTERNS = [
	/^auth$/i,
	/^authorization$/i,
	/^(x-)?api[-_]?key$/i,
	/^(access|refresh|id)[-_]?token$/i,
	/^token$/i,
	/^secret$/i,
	/^password$/i,
	/^passphrase$/i,
	/^credential(s)?$/i,
	/^private[-_]?key$/i,
	/^session[-_]?key$/i,
	/^bearer$/i,
	/^cookie$/i,
	/^set[-_]?cookie$/i,
	/^www-authenticate$/i,
	/^proxy[-_]?authorization$/i,
];

// Redact JSON-looking string values embedded in free text: "apiKey": "..." ,
// 'token': '...', "Authorization": "Bearer xyz", apiKey=..., etc.
const SECRET_JSON_PAIR =
	/("[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*')\s*:\s*("[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*')/g;

// Bare `name=value` / `name: value` assignments. The name is checked against
// SECRET_KEY_PATTERNS in the replacement callback so casing variants
// (apiKey, API_KEY, refresh_token, ...) all match.
const SECRET_ASSIGNMENT =
	/([A-Za-z_][A-Za-z0-9_.-]*)(\s*[=:]\s*)(?:"([^"\n]*)"|'([^'\n]*)'|([^\s,;&)]+))/g;

const REDACTED = "••••••";

function isSecretKeyName(key: string): boolean {
	const normalized = key.replace(/^["']|["']$/g, "").trim();
	if (!normalized) return false;
	return SECRET_KEY_PATTERNS.some((pattern) => pattern.test(normalized));
}

function redactQuotedValue(value: string): string {
	if (value.length >= 2 && (value.startsWith('"') || value.startsWith("'"))) {
		return `${value[0]}${REDACTED}${value[value.length - 1]}`;
	}
	return REDACTED;
}

/**
 * Redact obvious secrets from arbitrary text before displaying it in
 * inspection views. Best-effort by design: this guards against accidental
 * exposure of pasted credentials, not against adversarial payloads.
 */
export function redactSecrets(text: string): string {
	if (!text) return text;

	let result = text.replace(
		SECRET_JSON_PAIR,
		(match: string, key: string, value: string) => {
			if (!isSecretKeyName(key)) return match;
			return `${key}: ${redactQuotedValue(value)}`;
		},
	);

	result = result.replace(
		SECRET_ASSIGNMENT,
		(
			match: string,
			name: string,
			separator: string,
			doubleQuoted: string | undefined,
			singleQuoted: string | undefined,
			bare: string | undefined,
			offset: number,
			full: string,
		) => {
			if (!isSecretKeyName(name)) return match;
			// Skip URL scheme prefixes like "https://" that end in a colon — the
			// separator captured is for the assignment, not the scheme.
			const before = full.slice(Math.max(0, offset - 8), offset);
			if (/https?$/.test(before.trim())) return match;
			const value = doubleQuoted ?? singleQuoted ?? bare ?? "";
			if (value.includes(REDACTED)) return match;
			// Leave auth scheme words to the Bearer/Basic pass below so the
			// actual credential after them gets redacted, not the scheme.
			if (bare !== undefined && /^(bearer|basic)$/i.test(bare)) {
				return match;
			}
			if (singleQuoted !== undefined) {
				return `${name}${separator}'${REDACTED}'`;
			}
			if (doubleQuoted !== undefined) {
				return `${name}${separator}"${REDACTED}"`;
			}
			return `${name}${separator}${REDACTED}`;
		},
	);

	// Bearer / Basic scheme headers in free text.
	result = result.replace(
		/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
		(_m, scheme: string) => `${scheme} ${REDACTED}`,
	);

	return result;
}
