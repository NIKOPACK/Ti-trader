import { formatThrownValue } from "./diagnostics.ts";
import { sanitizeProviderErrorCause } from "./error-body.ts";

export type ModelsErrorCode = "model_source" | "model_validation" | "provider" | "stream" | "auth" | "oauth";

export class ModelsError extends Error {
	readonly code: ModelsErrorCode;

	constructor(code: ModelsErrorCode, message: string, options?: { cause?: unknown }) {
		// The cause can carry provider responses; keep only a redacted copy on the error.
		const cause = options?.cause === undefined ? undefined : sanitizeProviderErrorCause(options.cause);
		super(withCauseDetail(message, options?.cause), cause === undefined ? undefined : { cause });
		this.name = "ModelsError";
		this.code = code;
	}
}

/** Callers surface `error.message` only, so keep the underlying reason in it. */
function withCauseDetail(message: string, cause: unknown): string {
	if (cause === undefined || cause === null) return message;
	const detail = formatThrownValue(cause).trim();
	if (!detail || message.includes(detail)) return message;
	return `${message}: ${detail}`;
}
