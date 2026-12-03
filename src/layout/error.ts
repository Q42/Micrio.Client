import { createElement } from '$utils/dom'
import { MicrioElement } from '$core/component'

/** Props for the error display element @internal */
export interface ErrorProps {
	/** The error message to show */
	message?: string
}
import './error.css'

/** Custom element displaying an error message */
class MicrioError extends MicrioElement<ErrorProps> {
	/** @internal */
	protected _render() {
		this.replaceChildren()
		createElement('div', {
			parent: this,
			children: [createElement('span', { textContent: this._props.message ?? 'An unknown error has occurred' })],
		})
	}
}

customElements.define('micrio-error', MicrioError)
