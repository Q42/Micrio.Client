/** @internal */
export interface PageClickResult {
	direction: 'prev' | 'next'
	grabRow: number
}

/** @internal */
export interface PageDragResult {
	pageIndex: number
	grabRow: number
	worldX: number
}
