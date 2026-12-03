import { createElement } from '$utils/dom'
import { MicrioElement } from '$core/component'
import { IIIF_BASE } from '$core/globals'
import { getIdVal } from '$utils/id'
import type { Models } from '$types/models'

/** Resolve an organisation logo to its image source URL */
function getLogoSrc(img: Models.Assets.Image | string, iiifBase?: string): string {
	if (typeof img === 'string') {
		return img
	}
	if (img.micrioId && img.width > 1024) {
		const isBundle =
			img.micrioId.length === 7 && Boolean((getIdVal(img.micrioId[1 + (getIdVal(img.micrioId) % 6)]) >> 5) & 1)
		if (isBundle) {
			const base = (iiifBase ?? IIIF_BASE).replace(/\/$/, '')
			return `${base}/${img.micrioId}/full/^1024,/0/default.webp`
		}
		let l = 0
		let m = Math.max(img.width, img.height)
		while (m > 1024) {
			l++
			m /= 2
		}
		let ext = 'jpg'
		if (img.isPng) {
			ext = 'png'
		} else if (img.isWebP) {
			ext = 'webp'
		}
		return `https://r2.micr.io/${img.micrioId}/${l}/0-0.${ext}`
	}
	return img.src
}

/** Props for the organisation logo element @internal */
export interface LogoOrgProps {
	organisation: Models.ImageInfo.Organisation
}
import './logo-org.css'

/** Custom element displaying the organisation's logo as a linked image */
class MicrioLogoOrg extends MicrioElement<LogoOrgProps> {
	/** @internal */
	protected _render() {
		const micrio = this._getMicrio()
		if (!micrio) {
			return
		}
		const org = this._props.organisation
		if (!org?.logo) {
			this.replaceChildren()
			return
		}

		this.replaceChildren()
		createElement('a', {
			props: { rel: 'noopener', href: org.href ?? '#', title: org.name ?? '', target: '_blank' },
			attrs: { 'aria-label': `${org.name} homepage` },
			children: [
				createElement('img', {
					props: { src: getLogoSrc(org.logo, micrio.$current?.$info?.iiifBase), alt: 'Logo', crossOrigin: 'anonymous' },
				}),
			],
			parent: this,
		})
	}
}

customElements.define('micrio-logo-org', MicrioLogoOrg)
