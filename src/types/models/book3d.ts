import type { Camera } from './camera'

export namespace Book3D {
	export interface FlipOptions {
		/** Flip speed multiplier (default `0.6`; lower = slower dramatic turn, higher = brisk). */
		flipSpeed?: number
		/** Peak corner lift height in world units (default `0.7`). */
		arcPeak?: number
		/** Normalized corner grab vertical position `0..1` (0 = top, 1 = bottom). */
		grabRow?: number
	}

	export interface CameraFlyOptions extends Camera.AnimationOptions {
		/** Framing margin multiplier around the target rect (default `1.06`). */
		padding?: number
		/** Optional target polar angle in radians (`0` = side, `π/2` = overhead). */
		phi?: number
		/** Optional target azimuth angle in radians (`0` = default front orientation). */
		theta?: number
	}

	export interface PoseOptions {
		/** Normalized zoom scale relative to fit radius (`1` = full fit, `< 1` = zoomed in). */
		radiusScale?: number
		/** Polar angle in radians (`0.08..π*0.495`). */
		phi?: number
		/** Azimuth angle in radians. */
		theta?: number
		/** Flight duration in milliseconds (default `900`). */
		duration?: number
	}

	export interface LightingOptions {
		/** Cross-fade duration in milliseconds (`0` = immediate snap). */
		duration?: number
		/** Optional preset-specific parameter overrides (e.g. `{ timeOfDay: 17.5 }`). */
		params?: Record<string, number>
	}

	export interface TiltShiftOptions {
		focusCenter?: number
		focusWidth?: number
		blurRadius?: number
		blurFalloff?: number
	}

	export interface DriftOptions {
		amplitudeTheta?: number
		amplitudePhi?: number
		speed?: number
	}

	export interface PageFlipEvent {
		pageIndex: number
		direction: 1 | -1
		speed: number
		isCover: boolean
	}

	export interface ProjectedRect {
		x: number
		y: number
		width: number
		height: number
		visible: boolean
	}

	export interface CameraPose {
		target: { x: number; y: number; z: number }
		radius: number
		phi: number
		theta: number
	}

	export interface Controller {
		readonly ready: Promise<void>
		goto: (pageIdx: number, opts?: FlipOptions) => Promise<void>
		nextPage: (opts?: FlipOptions) => void
		prevPage: (opts?: FlipOptions) => void
		getCurrentPage: () => number
		getPageCount: () => number
		isZoomedIn: () => boolean
		flyToView: (imageId: string, view: Camera.View, opts?: CameraFlyOptions) => Promise<void>
		flyToFullView: (opts?: Camera.AnimationOptions) => Promise<void>
		flyToPose: (opts: PoseOptions) => Promise<void>
		/** Resolve the exact resting, viewport-clamped 3D camera pose for a view on any page without moving the camera. */
		resolveViewPose: (
			imageId: string,
			view: Camera.View,
			opts?: Omit<CameraFlyOptions, 'duration'>,
		) => CameraPose | null
		/** Resolve the viewport-clamped full-spread 3D camera pose without moving the camera. */
		getFullSpreadPose: (opts?: Omit<PoseOptions, 'duration'>) => CameraPose | null
		/** Read the current live 3D camera pose. */
		getCameraPose: () => CameraPose | null
		/** Apply a continuous 3D camera pose immediately (for external spline/timeline camera drivers). */
		setCameraPose: (pose: CameraPose) => void
		setLighting: (preset: string, opts?: LightingOptions) => void
		setFlipSpeed: (speed: number) => void
		setArcPeak: (peak: number) => void
		setTiltShift: (enabled: boolean, opts?: TiltShiftOptions) => void
		setCinematicDrift: (enabled: boolean, opts?: DriftOptions) => void
		projectRect: (imageId: string, view: Camera.View) => ProjectedRect | null
	}
}
