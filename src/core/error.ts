/**
 * Custom error class for Micrio-specific errors.
 * @author Marcel Duin <marcel@micr.io>
 */

/**
 * Error codes for categorizing Micrio errors.
 * Allows programmatic handling and user-friendly messages.
 * @internal
 */
export const ErrorCodes = {
	// Network errors
	NETWORK_OFFLINE: 'E001',
	NETWORK_TIMEOUT: 'E002',
	NETWORK_NOT_FOUND: 'E004',
	NETWORK_SERVER_ERROR: 'E005',

	// WebGL errors
	WEBGL_UNSUPPORTED: 'E100',
	WEBGL_SHADER_COMPILE: 'E102',
	WEBGL_OUT_OF_MEMORY: 'E103',

	// Runtime errors
	TOUR_LOAD_FAILED: 'E303',

	// Unknown
	UNKNOWN: 'E999',
} as const

/** Type for error codes */
type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes]

/**
 * User-friendly error messages for display to end users.
 * These should be clear, actionable, and non-technical.
 * @internal
 */
const UserErrorMessages: Record<ErrorCode, string> = {
	[ErrorCodes.NETWORK_OFFLINE]: 'You appear to be offline. Please check your internet connection and try again.',
	[ErrorCodes.NETWORK_TIMEOUT]: 'The connection timed out. Please try again.',
	[ErrorCodes.NETWORK_NOT_FOUND]: 'The requested image or content could not be found.',
	[ErrorCodes.NETWORK_SERVER_ERROR]: 'The server encountered an error. Please try again later.',

	[ErrorCodes.WEBGL_UNSUPPORTED]: 'Your browser does not support WebGL, which is required to view this content.',
	[ErrorCodes.WEBGL_SHADER_COMPILE]: 'There was a problem initializing the graphics. Please try refreshing the page.',
	[ErrorCodes.WEBGL_OUT_OF_MEMORY]: 'Your device is low on memory. Try closing other browser tabs or applications.',

	[ErrorCodes.TOUR_LOAD_FAILED]: 'Failed to load the tour. Some features may be unavailable.',

	[ErrorCodes.UNKNOWN]: 'An unexpected error occurred. Please try refreshing the page.',
}

/**
 * Custom error class for Micrio-specific errors.
 * Provides consistent error handling across the application.
 * @internal
 */
export class MicrioError extends Error {
	/** Human-readable error message for display */
	readonly displayMessage: string
	/** Original error if this wraps another error */
	readonly cause?: Error
	/** Error code for programmatic handling */
	readonly code: ErrorCode
	/** HTTP status code if applicable */
	readonly statusCode?: number

	constructor(
		message: string,
		options?: {
			cause?: Error
			code?: ErrorCode
			displayMessage?: string
			statusCode?: number
		},
	) {
		super(message)
		this.name = 'MicrioError'
		this.code = options?.code ?? ErrorCodes.UNKNOWN
		this.displayMessage = options?.displayMessage ?? UserErrorMessages[this.code]
		this.cause = options?.cause
		this.statusCode = options?.statusCode

		// Maintains proper stack trace for where error was thrown (only in V8)
		if ('captureStackTrace' in Error && typeof Error.captureStackTrace === 'function') {
			Error.captureStackTrace(this, MicrioError)
		}
	}

	/**
	 * Creates a MicrioError from a fetch Response.
	 * Categorizes HTTP status codes into appropriate error types.
	 */
	static fromResponse(response: Response, context?: string): MicrioError {
		const { status } = response
		let code: ErrorCode = ErrorCodes.UNKNOWN

		if (status === 404) {
			code = ErrorCodes.NETWORK_NOT_FOUND
		} else if (status >= 500 && status < 600) {
			code = ErrorCodes.NETWORK_SERVER_ERROR
		} else if (status === 0) {
			code = ErrorCodes.NETWORK_OFFLINE
		} else if (status === 408 || status === 504) {
			code = ErrorCodes.NETWORK_TIMEOUT
		}

		return new MicrioError(`${context ? `${context}: ` : ''}HTTP ${status}`, { code, statusCode: status })
	}
}

/** Extracts a user-friendly display message from a caught value. @internal */
export function getErrorMessage(e: unknown): string {
	if (e instanceof MicrioError) {
		return e.displayMessage
	}
	if (e instanceof Error) {
		return e.message
	}
	if (typeof e === 'string') {
		return e
	}
	// Non-Error throws are rare; primitives are shown as-is, anything else falls back.
	return typeof e === 'number' || typeof e === 'boolean' ? String(e) : 'An unknown error has occurred'
}
