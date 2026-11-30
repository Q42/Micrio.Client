import type { Models } from '$types/models'
import type { MicrioImage } from '$core/image'
import type { HTMLMicrioElement } from '$core/element'
import { writable, get, skipFirst } from '$core/store'
import { Browser } from '$utils/browser'
import { normalize3 } from '$utils/math'
import { imageHasAudio, volumeFor } from '$utils/media-settings'
import { MicrioAudioLocation } from './audio-location'

/** A valid, silent WAV data URI, used to probe whether the browser allows autoplay. */
const SILENT_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA='

// ── Module-level AudioContext state ──

/** The global scope as a plain object, so runtime-provided globals can be probed with `in`. */
const globals: object = globalThis

/** @internal */
export let mainGain: GainNode | undefined
/** @internal */
let _ctx: AudioContext | null = null
let l: AudioListener | undefined
const interacted = writable<boolean>(false)

function init(volume: number) {
	if (mainGain) {
		return
	}
	if (!_ctx) {
		const external: unknown = 'micrioAudioContext' in globals ? globals.micrioAudioContext : undefined
		_ctx = external instanceof AudioContext ? external : new AudioContext()
	}
	if (_ctx === null) {
		console.warn('[Micrio] Your browser does not support the Web Audio API')
		return
	}
	if (_ctx.state === 'suspended') {
		_ctx
			.resume()
			.then(() => {})
			.catch(() => {})
	}
	mainGain = _ctx.createGain()
	mainGain.connect(_ctx.destination)
	mainGain.gain.value = volume
	l = _ctx.listener
	if ('upX' in l) {
		l.upX.value = 0
		l.upY.value = 1
		l.upZ.value = 0
	}
}

function setPosition(x: number, y: number, z: number) {
	if (!l) {
		return
	}
	if (l.setPosition !== undefined) {
		l.setPosition(x, y, z)
	} else if ('positionX' in l) {
		l.positionX.value = x
		l.positionY.value = y
		l.positionZ.value = z
	}
}

function setOrientation(x: number, y: number, z: number) {
	if (!l) {
		return
	}
	if (l.setOrientation !== undefined) {
		l.setOrientation(x, y, z, 0, 1, 0)
	} else if ('forwardX' in l) {
		l.forwardX.value = x
		l.forwardY.value = y
		l.forwardZ.value = z
	}
}

/** Manages sequential playback of a list of audio tracks, with optional looping. */
class AudioPlaylist {
	#audio = new Audio()
	#list: Models.Assets.Audio[]
	#loop: boolean
	#idx = -1
	#onEnded = () => {
		this.#next()
	}

	constructor(list: Models.Assets.Audio[], loop: boolean, volume: number) {
		this.#list = list
		this.#loop = loop
		this.#audio.preload = 'none'
		this.#audio.loop = false
		this.#audio.volume = volume
		this.#audio.addEventListener('ended', this.#onEnded)
		this.#next()
	}

	#next() {
		if (!this.#loop && this.#idx + 1 === this.#list.length) {
			return
		}
		const item = this.#list[++this.#idx % this.#list.length]
		this.#audio.src = item.src ?? ''
		void this.play()
	}

	/** Starts the current track. Safe to call again after a blocked autoplay. Returns whether
	 *  playback actually started, so a caller can retry on the next user gesture. */
	async play(): Promise<boolean> {
		if (!this.#audio.src) {
			return false
		}
		try {
			await this.#audio.play()
			return true
		} catch {
			// Autoplay before any user gesture is refused; `resume()` retries it later.
			return false
		}
	}

	/** Resumes playback after the browser blocked it (called from the user-gesture path). */
	resume(): void {
		void this.play()
	}

	/** Sets the element's own level. The playlist plays through this element, not the master gain. */
	setVolume(volume: number): void {
		this.#audio.volume = volume
	}

	/** Stops playback and releases the audio element. */
	destroy() {
		this.#audio.removeEventListener('ended', this.#onEnded)
		this.#audio.pause()
	}
}

// ── AudioController ──

/** Manages spatial audio, playlist playback, and user interaction for Micrio images. */
/** Converts 360° normalized `(x, y)` coordinates and radius `r` into Cartesian position + unit orientation. @internal */
export function sphereToCartesian(x: number, y: number, r: number): [number, number, number, number, number, number] {
	const xR = x * -Math.PI * 2
	const yR = (y - 0.5) * -Math.PI
	const px = Math.cos(yR) * Math.sin(xR) * r
	const py = Math.sin(yR) * r
	const pz = Math.cos(yR) * Math.cos(xR) * r
	const [nx, ny, nz] = normalize3(px, py, pz)
	return [px, py, pz, nx, ny, nz]
}

export class MicrioAudioController {
	#micrio: HTMLMicrioElement
	#image: MicrioImage
	#playlist: AudioPlaylist | undefined
	#musicKey = ''
	#musicVolume = 1
	#viewUnsub: (() => void) | undefined
	#cleanups: (() => void)[] = []
	/** True once `audio-init` has been reported for this controller. */
	#inited = false
	#audioLocations: MicrioAudioLocation[] = []

	constructor(micrio: HTMLMicrioElement, image: MicrioImage) {
		this.#micrio = micrio
		this.#image = image
		this.#init()
	}

	#rebuildAudioLocations(img: MicrioImage | undefined): void {
		for (const loc of this.#audioLocations) {
			loc.destroy()
		}
		this.#audioLocations = []
		if (!_ctx || !img) {
			return
		}
		const info = img.$info
		const is360 = Boolean(info.is360)
		const data = img.$data
		const posMarkers = data?.markers?.filter((m) => Boolean(m.positionalAudio))
		if (!posMarkers?.length) {
			return
		}

		for (const marker of posMarkers) {
			this.#audioLocations.push(new MicrioAudioLocation(this.#micrio, marker, _ctx, is360))
		}
	}

	#init() {
		const micrio = this.#micrio
		const image = this.#image
		const { events } = micrio

		const info = image.$info
		const is360 = Boolean(info.is360)
		const ar = info.height / info.width

		if (!('AudioContext' in globalThis)) {
			return
		}

		const moved = (x: number, y: number, z: number) => {
			if (is360) {
				const [px, py, pz, nx, ny, nz] = sphereToCartesian(x, y, 10 * (1 - z))
				setPosition(px, py, pz)
				setOrientation(nx, ny, nz)
			} else {
				setPosition((x - 0.5) * 2, (0.5 - y) * 2 * ar, z)
				setOrientation(0, 0, -1)
			}
		}

		const input = () => {
			// The probe and the pointer fallback can both fire; `set` notifies unconditionally,
			// so a second emission would duplicate the subscriptions installed below.
			if (get(interacted)) {
				return
			}
			interacted.set(true)
		}

		const onUserGesture = () => {
			if (_ctx?.state === 'suspended') {
				_ctx
					.resume()
					.then(() => {})
					.catch(() => {})
			} else if (!_ctx) {
				input()
			}
			// A playlist built before any gesture had its `play()` refused; this is the
			// first moment the browser will allow it.
			this.#playlist?.resume()
		}

		// The autoplay probe only makes sense when there is audio to be blocked
		// (`main.ts` builds no controller without it, so this is a guard, not a case).
		// The clip has to be real — a data URI of a silent WAV frame. With the invalid one it
		// used to carry, `play()` always failed with a source error, so `input()` never ran and
		// a spurious `autoplay-blocked` was dispatched on every audio image.
		const audio = imageHasAudio(image) ? new Audio(SILENT_WAV) : undefined
		if (audio) {
			audio.volume = Browser.iOS ? 0 : 0.0001
			document.body.append(audio)
		}

		const syncViewListener = () => {
			const hasPositional = Boolean(image.$data?.markers?.some((m) => Boolean(m.positionalAudio)))
			if (_ctx && hasPositional) {
				if (!this.#viewUnsub) {
					this.#viewUnsub = image.state.view.subscribe((v) => {
						if (!v) {
							return
						}
						const d = Math.max(0, 1.05 - image.camera.getScale())
						moved(v[0] + v[2] / 2, v[1] + v[3] / 2, d * (is360 ? 1 : 1.5))
					})
				}
			} else if (this.#viewUnsub) {
				this.#viewUnsub()
				this.#viewUnsub = undefined
			}
		}

		const syncPlaylist = () => {
			const music = image.$data?.music
			this.#musicVolume = music?.volume ?? 1
			const key = music?.items.length ? `${music.loop ?? true}|${music.items.map((i) => i.src ?? '').join('\0')}` : ''
			const vol = volumeFor(image, get(micrio._isMuted))
			if (key !== this.#musicKey) {
				this.#playlist?.destroy()
				this.#playlist = undefined
				this.#musicKey = key
				if (music?.items.length) {
					this.#playlist = new AudioPlaylist(music.items, music.loop ?? true, vol * this.#musicVolume)
				}
			} else if (this.#playlist) {
				this.#playlist.setVolume(vol * this.#musicVolume)
			}
		}

		this.#cleanups.push(
			interacted.subscribe((b) => {
				if (!b) {
					return
				}
				const vol = volumeFor(image, get(micrio._isMuted))
				if (!_ctx) {
					init(vol)
				} else if (mainGain) {
					// The context is module-global; without this, the first image's volume
					// becomes the master volume for every controller after it.
					mainGain.gain.value = vol
				}
				// Reported once per controller, and only now: the context exists and the master
				// gain is wired, so audio can actually play. `init` returns early on a later image,
				// which is why the flag is needed rather than dispatching from inside it.
				if (_ctx && !this.#inited) {
					this.#inited = true
					events._dispatch('audio-init')
				}
				// A playlist built before any gesture had its `play()` refused; this is the
				// first moment the browser will allow it.
				this.#playlist?.resume()
				if (_ctx) {
					syncViewListener()
					this.#rebuildAudioLocations(micrio.$current)
				}
			}),
		)

		this.#cleanups.push(
			micrio.current.subscribe(
				skipFirst((currentImage) => {
					if (!currentImage || !_ctx) {
						return
					}
					this.#rebuildAudioLocations(currentImage)
				}),
			),
		)

		this.#cleanups.push(
			image.data.subscribe(
				skipFirst(() => {
					syncPlaylist()
					if (_ctx) {
						syncViewListener()
						this.#rebuildAudioLocations(micrio.$current)
					}
				}),
			),
		)

		if (audio) {
			this.#cleanups.push(() => {
				audio.pause()
				audio.remove()
			})
			if (!_ctx) {
				audio
					.play()
					.then(input)
					.catch((err: unknown) => {
						// Only a policy block is an autoplay block; a codec/source failure is not.
						if (err instanceof DOMException && err.name === 'NotAllowedError') {
							events._dispatch('autoplay-blocked')
						}
						// The pointer fallback below still starts the audio on the next interaction.
					})
				addEventListener('pointerup', onUserGesture, { once: true })
				this.#cleanups.push(() => {
					removeEventListener('pointerup', onUserGesture)
				})
			}
		}

		// Render playlist if music data exists
		syncPlaylist()

		this.#cleanups.push(
			micrio._isMuted.subscribe((muted) => {
				const vol = volumeFor(image, muted)
				if (mainGain) {
					mainGain.gain.value = vol
				}
				// The playlist plays through its own element instead of the master gain, so its
				// level has to follow the mute state here too — the gain alone left it audible
				// when muted and silent when unmuted.
				this.#playlist?.setVolume(vol * this.#musicVolume)
				// A playlist that was never heard (opened muted, or refused by autoplay policy)
				// starts now that the listener has asked for sound.
				if (!muted) {
					this.#playlist?.resume()
				}
			}),
		)
	}

	destroy() {
		this.#viewUnsub?.()
		this.#viewUnsub = undefined
		for (const loc of this.#audioLocations) {
			loc.destroy()
		}
		this.#audioLocations = []
		for (const fn of this.#cleanups) {
			fn()
		}
		this.#cleanups = []
		this.#playlist?.destroy()
	}
}
