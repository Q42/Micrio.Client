/**
 * HLS.js Player adapter.
 * Extends HTML5PlayerAdapter to add HLS.js streaming support.
 * @author Marcel Duin <marcel@micr.io>
 */

import type { HlsPlayer, HlsPlayerConstructor } from '$types/externals'
import type { PlayerEventCallbacks } from '$types/media'
import { loadExternalAPI } from '$utils/dom'
import { HTML5PlayerAdapter } from './html5-adapter'

/** URL for the HLS.js library bundle. @internal */
export const HLS_SCRIPT_URL = 'https://r2.micr.io/hls-1.6.15.min.js'
/** Default configuration options for HLS.js player. @internal */
export const HLS_PLAYER_CONFIG = { abrEwmaDefaultEstimate: 10_000_000, abrEwmaDefaultEstimateMax: 50_000_000 }

/** Checks whether the browser supports MediaSource (required for HLS playback). @internal */
export const mediaSourceSupported = () => 'MediaSource' in globalThis || 'ManagedMediaSource' in globalThis

/** Builds a Cloudflare Stream HLS manifest URL from a stream ID. @internal */
export const cloudflareStreamUrl = (streamId: string) => `https://videodelivery.net/${streamId}/manifest/video.m3u8`

/** The global scope as a plain object, so runtime-provided globals can be probed with `in`. */
const globals: object = globalThis

/** True when `value` is the global `Hls` constructor exposed by the HLS.js script. */
function isHlsConstructor(value: unknown): value is HlsPlayerConstructor {
	return typeof value === 'function'
}

/** Returns the global `Hls` constructor, throwing when the script did not load. @internal */
export function getHlsConstructor(): HlsPlayerConstructor {
	const ctor: unknown = 'Hls' in globals ? globals.Hls : undefined
	if (!isHlsConstructor(ctor)) {
		throw new Error('HLS.js failed to load')
	}
	return ctor
}

/** Loads HLS.js (if needed), attaches it to `video` when `isAlive()` still holds, and calls `onAttach`. @internal */
export function attachHls(
	video: HTMLMediaElement,
	src: string,
	isAlive: () => boolean,
	onAttach: (hls: HlsPlayer) => void,
): Promise<boolean> {
	return loadExternalAPI('Hls', HLS_SCRIPT_URL).then(() => {
		if (!isAlive()) {
			return false
		}
		const hls: HlsPlayer = new (getHlsConstructor())(HLS_PLAYER_CONFIG)
		hls.loadSource(src)
		hls.attachMedia(video)
		onAttach(hls)
		return true
	})
}

/**
 * Adapter for HLS.js streaming video.
 * Attaches HLS.js to a video element and delegates standard operations to HTML5PlayerAdapter.
 * @internal
 */
export class HLSPlayerAdapter extends HTML5PlayerAdapter {
	#hls: HlsPlayer | undefined
	#destroyed = false

	#hlsSrc: string

	constructor(element: HTMLVideoElement, hlsSrc: string, callbacks: PlayerEventCallbacks = {}) {
		super(element, callbacks)
		this.#hlsSrc = hlsSrc
	}

	/**
	 * Loads HLS.js and attaches to the video element.
	 */
	async initialize(): Promise<void> {
		const attached = await attachHls(
			this.element,
			this.#hlsSrc,
			() => !this.#destroyed,
			(hls) => {
				this.#hls = hls
			},
		)
		if (!attached) {
			throw new Error('Adapter destroyed during initialization')
		}
		this.callbacks.onReady?.()
	}

	destroy(): void {
		this.#destroyed = true
		super.destroy()
		this.#hls?.destroy()
		this.#hls = undefined
	}
}
