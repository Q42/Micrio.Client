/** Minimal-build stub for `$render/sog` — Gaussian splat rendering is excluded from the core build. */
export const isSogBundle = (): boolean => false
export const isSogHybrid = (): boolean => false

export class SogRenderer {
	async start(): Promise<void> {}

	dispose(): void {}
}
