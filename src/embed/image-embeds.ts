import { createElement } from '$utils/dom'
import { MicrioElement } from '$core/component'
import type { MicrioImage } from '$core/image'
import type { Models } from '$types/models'

import './embed'

/** Properties for the image embeds container component. @internal */
export interface ImageEmbedsProps {
	/** The parent MicrioImage whose embeds will be rendered. */
	image: MicrioImage
}
import './image-embeds.css'

/** Returns true when two embed definitions for the same key require tearing down and remounting `<micrio-embed>`. */
function embedNeedsRemount(a: Models.ImageData.Embed, b: Models.ImageData.Embed): boolean {
	if (
		a.id !== b.id ||
		a.src !== b.src ||
		a.micrioId !== b.micrioId ||
		a.frameSrc !== b.frameSrc ||
		a.clickAction !== b.clickAction ||
		a.clickTarget !== b.clickTarget ||
		a.clickTargetBlank !== b.clickTargetBlank ||
		a.hideWhenPaused !== b.hideWhenPaused ||
		Boolean(a.video) !== Boolean(b.video)
	) {
		return true
	}
	if (a.video && b.video) {
		const hadPauseRange = Boolean(a.video.pauseWhenSmallerThan || a.video.pauseWhenLargerThan)
		const hasPauseRange = Boolean(b.video.pauseWhenSmallerThan || b.video.pauseWhenLargerThan)
		if (
			a.video.src !== b.video.src ||
			a.video.controls !== b.video.controls ||
			a.video.transparent !== b.video.transparent ||
			a.video.hasH265 !== b.video.hasH265 ||
			a.video.streamId !== b.video.streamId ||
			a.video.loopAfter !== b.video.loopAfter ||
			hadPauseRange !== hasPauseRange
		) {
			return true
		}
	}
	return false
}

/** Custom element that renders all embeds for a Micrio image by watching the image data for embed definitions. */
class MicrioImageEmbeds extends MicrioElement<ImageEmbedsProps> {
	#embedObjects = new Map<string, { embed: Models.ImageData.Embed; el: HTMLElement }>()

	/** @internal */
	_onMount() {
		const { image } = this._props
		if (!image) {
			return
		}

		const micrio = this._getMicrio()
		if (micrio) {
			// The overlay fades out while the viewer switches images and back in when the
			// new image is up, so its embeds do not jump between repainted positions.
			this._watch(micrio._switching, (s) => {
				this.classList.toggle('inactive', s)
			})
		}

		const syncEmbeds = (embeds: Models.ImageData.Embed[], forceRemount = false) => {
			const expected = new Set<string>()
			const keys = embeds.map((embed, idx) => embed.uuid || `idx:${idx}`)
			for (const k of keys) {
				expected.add(k)
			}

			// Remove embeds that were deleted
			for (const [key, entry] of this.#embedObjects) {
				if (!expected.has(key)) {
					entry.el.remove()
					this.#embedObjects.delete(key)
				}
			}

			// Update placement/style changes in-place (preserving live running <video> & WebGL embeds!),
			// and remount only when an embed is new or its source / presentation mode changed.
			for (let i = 0; i < embeds.length; i++) {
				const embed = embeds[i]
				const key = keys[i]
				let entry = this.#embedObjects.get(key)
				if (entry && (forceRemount || entry.embed !== embed)) {
					if (forceRemount || embedNeedsRemount(entry.embed, embed)) {
						entry.el.remove()
						this.#embedObjects.delete(key)
						entry = undefined
					} else {
						entry.embed = embed
						entry.el.dispatchEvent(new CustomEvent('change', { detail: embed }))
					}
				}
				if (!entry) {
					const attrs: Record<string, string> = { 'data-embed-key': key }
					if (embed.uuid) {
						attrs['data-uuid'] = embed.uuid
					}
					const el = createElement('micrio-embed', {
						attrs,
						parent: this,
						setProps: { embed, image },
					})
					this.#embedObjects.set(key, { embed, el })
				}
			}

			// A rebuild that drops an embed (or empties the list) leaves its WebGL sub-image
			// unclaimed; the children that were re-created above have re-adopted theirs.
			image._releaseOrphans()
		}

		let lastGlMode = image.$settings.embedsInsideGl ?? 'auto'
		this._watch(image.data, (d) => {
			syncEmbeds(d?.embeds ?? [])
		})
		this._watch(image._settings, (s) => {
			const nextMode = s?.embedsInsideGl ?? 'auto'
			if (nextMode !== lastGlMode) {
				lastGlMode = nextMode
				syncEmbeds(image.$data?.embeds ?? [], true)
			}
		})
	}

	/** @internal */
	_onDestroy() {
		this.#embedObjects.clear()
	}
}

customElements.define('micrio-image-embeds', MicrioImageEmbeds)
