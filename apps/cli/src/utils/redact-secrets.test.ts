import { describe, expect, it } from "vitest";
import { redactSecrets } from "./redact-secrets";

describe("redactSecrets", () => {
	it("returns empty and plain strings untouched", () => {
		expect(redactSecrets("")).toBe("");
		expect(redactSecrets("no secrets here")).toBe("no secrets here");
	});

	it("redacts JSON-style pairs with secret key names", () => {
		const input = '{"apiKey": "sk-1234567890abcdef", "model": "claude"}'; // gitleaks:allow (fake fixture)
		const output = redactSecrets(input);
		expect(output).not.toContain("sk-1234567890abcdef");
		expect(output).toContain('"apiKey"');
		expect(output).toContain('"model": "claude"');
	});

	it("redacts single-quoted pairs and assignment forms", () => {
		const singleQuoted = "token: 'abcdef123456'"; // gitleaks:allow (fake fixture)
		expect(redactSecrets(singleQuoted)).not.toContain("abcdef123456");
		expect(redactSecrets("API_KEY=supersecretvalue")).not.toContain(
			"supersecretvalue",
		);
		expect(redactSecrets("password: hunter2")).not.toContain("hunter2");
	});

	it("redacts Bearer and Basic scheme tokens in free text", () => {
		const output = redactSecrets(
			"curl -H 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' ", // gitleaks:allow (fake fixture)
		);
		expect(output).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
		expect(output).toContain("Bearer ");
		expect(redactSecrets("Basic dXNlcjpwYXNzd29yZA==")).not.toContain(
			"dXNlcjpwYXNzd29yZA==",
		);
	});

	it("leaves non-secret JSON pairs intact", () => {
		const input = '{"model": "claude-sonnet-4", "path": "/tmp/x"}';
		expect(redactSecrets(input)).toBe(input);
	});

	it("does not redact the scheme of plain urls", () => {
		const input = "fetch https://example.com/api?token=notakeywordvalue";
		const output = redactSecrets(input);
		expect(output).toContain("https://");
	});

	it("covers the common secret key vocabulary", () => {
		const keys = [
			"authorization",
			"x-api-key",
			"access_token",
			"refreshToken",
			"secret",
			"password",
			"privateKey",
			"cookie",
			"set-cookie",
		];
		for (const key of keys) {
			const output = redactSecrets(`"${key}": "value-${key}-123456"`);
			expect(output, key).not.toContain(`value-${key}-123456`);
		}
	});

	it("never mutates its input", () => {
		const input = '{"apiKey": "sk-abcdef1234567890"}'; // gitleaks:allow (fake fixture)
		const copy = String(input);
		redactSecrets(input);
		expect(input).toBe(copy);
	});
});
