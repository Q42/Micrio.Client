import type { PaperMesh } from '../geometry/paper-mesh'
import { CoverMesh } from '../geometry/cover-mesh'
import {
	GRID_COLS,
	GRID_ROWS,
	ARC_PEAK,
	BASE_FLIP_DURATION,
	FLIP_SPEED,
	GRAB_ROW,
	GRAB_ROW_MAX_OFFSET,
	LANDING_VELOCITY_SCALE,
} from '../core/settings'
import { Vec3 } from '../core/vec3'
import { isSlotAnimating, slotDirection, type SlotPhase } from './page-flip-state'
import { computeWeightFactor, computePageSpineY, applySpineDelta } from './spine-sync'

interface AnimSlot {
	_progress: number
	_phase: SlotPhase
	_startProgress: number
	_elapsed: number
	_drivenVertex: number
	_savedInvMass: number
	_savedInvMasses?: Float32Array
	_grabRowOffset: number
	_flipSpeedOverride?: number
	_arcPeakOverride?: number
}

const IDLE_SLOT: AnimSlot = {
	_progress: 0,
	_phase: 'idle',
	_startProgress: 0,
	_elapsed: 0,
	_drivenVertex: -1,
	_savedInvMass: 1,
	_grabRowOffset: 0,
}

/** @internal */
export class PageFlipAnimator {
	_hardCoverPages = new Set<number>()
	_flipSpeed = FLIP_SPEED
	_arcPeak = ARC_PEAK

	#flipDurationFor(slot: AnimSlot): number {
		const speed = slot._flipSpeedOverride ?? this._flipSpeed
		return BASE_FLIP_DURATION / Math.max(0.1, speed)
	}

	get _animating(): boolean {
		for (const s of this.#slots) {
			if (isSlotAnimating(s._phase)) {
				return true
			}
		}
		return false
	}

	_isPageAnimating(pageIndex: number): boolean {
		const slot = this.#slots[pageIndex]
		return slot !== undefined && isSlotAnimating(slot._phase)
	}

	/** -1 = flipping back (left→right), +1 = flipping forward (right→left), 0 = idle/dragging. */
	_getPageDirection(pageIndex: number): number {
		const slot = this.#slots[pageIndex]
		return slot !== undefined ? slotDirection(slot._phase) : 0
	}

	#slots: AnimSlot[] = []
	#selectedPage = 0

	_getPageProgress(pageIndex: number): number {
		const slot = this.#slots[pageIndex]
		return slot !== undefined ? slot._progress : 0
	}

	_setPageProgress(pageIndex: number, value: number): void {
		const slot = this.#slots[pageIndex]
		if (slot === undefined) {
			return
		}
		slot._progress = value
		slot._phase = 'idle'
		slot._startProgress = value
		slot._elapsed = 0
	}

	_instantFlip(mesh: PaperMesh, pageIndex: number): void {
		const slot = this.#slots[pageIndex]
		if (slot === undefined) {
			return
		}
		slot._progress = 1
		slot._phase = 'idle'
		slot._startProgress = 1
		slot._elapsed = 0
		this.#releaseDriven(mesh, slot)
		this.#applyRigidRotation(mesh, slot)
		mesh._velocities.fill(0)
	}

	_initSlots(pageCount: number): void {
		this.#slots = []
		for (let i = 0; i < pageCount; i++) {
			this.#slots.push({ ...IDLE_SLOT })
		}
	}

	_flipLeft(pageIndex?: number, grabRow?: number, opts?: { flipSpeed?: number; arcPeak?: number }): void {
		const pi = pageIndex ?? this.#selectedPage
		const slot = this.#slots[pi]
		if (slot === undefined) {
			return
		}
		this.#startAnim(slot, 1, grabRow, opts)
	}

	_flipRight(pageIndex?: number, grabRow?: number, opts?: { flipSpeed?: number; arcPeak?: number }): void {
		const pi = pageIndex ?? this.#selectedPage
		const slot = this.#slots[pi]
		if (slot === undefined) {
			return
		}
		this.#startAnim(slot, -1, grabRow, opts)
	}

	_beginDrag(pageIndex: number, grabRow: number): void {
		const slot = this.#slots[pageIndex]
		if (slot === undefined) {
			return
		}
		slot._phase = 'dragging'
		slot._elapsed = 0
		slot._startProgress = slot._progress
		slot._grabRowOffset = grabRow - GRAB_ROW
	}

	_setDragProgress(pageIndex: number, progress: number): void {
		const slot = this.#slots[pageIndex]
		if (slot === undefined || slot._phase !== 'dragging') {
			return
		}
		slot._progress = Math.max(0, Math.min(1, progress))
	}

	_endDrag(pageIndex: number, direction: number): void {
		const slot = this.#slots[pageIndex]
		if (slot === undefined) {
			return
		}
		if (direction > 0) {
			slot._phase = 'left'
		} else if (direction < 0) {
			slot._phase = 'right'
		} else {
			slot._phase = 'idle'
		}
		slot._startProgress = slot._progress
		slot._elapsed = 0
	}

	_isPageDragging(pageIndex: number): boolean {
		const slot = this.#slots[pageIndex]
		return slot !== undefined ? slot._phase === 'dragging' : false
	}

	/** Releases a drag without settling it, returning the page to rest for another navigation. */
	_cancelDrag(pageIndex: number, mesh: PaperMesh): void {
		const slot = this.#slots[pageIndex]
		if (slot === undefined) {
			return
		}
		const rest = slot._startProgress >= 0.5 ? 1 : 0
		slot._phase = 'idle'
		slot._progress = rest
		slot._startProgress = rest
		slot._elapsed = 0
		this.#releaseDriven(mesh, slot)
	}

	#startAnim(slot: AnimSlot, dir: number, grabRow?: number, opts?: { flipSpeed?: number; arcPeak?: number }): void {
		slot._phase = dir > 0 ? 'left' : 'right'
		slot._startProgress = slot._progress
		slot._elapsed = 0
		slot._flipSpeedOverride = opts?.flipSpeed
		slot._arcPeakOverride = opts?.arcPeak
		if (grabRow !== undefined) {
			slot._grabRowOffset = grabRow - GRAB_ROW
		} else {
			slot._grabRowOffset = (Math.random() * 2 - 1) * GRAB_ROW_MAX_OFFSET
		}
	}

	_reset(meshes: PaperMesh[]): void {
		this.#releaseAllDriven(meshes)
		for (const slot of this.#slots) {
			slot._progress = 0
			slot._phase = 'idle'
			slot._startProgress = 0
			slot._elapsed = 0
			slot._drivenVertex = -1
			slot._savedInvMass = 1
			slot._grabRowOffset = 0
			slot._flipSpeedOverride = undefined
			slot._arcPeakOverride = undefined
		}
	}

	#getCornerVertex(grabRowOffset: number): number {
		const row = Math.round(GRID_ROWS - 1 - (GRAB_ROW + grabRowOffset) * (GRID_ROWS - 1))
		return row * GRID_COLS + (GRID_COLS - 1)
	}

	#computeArcPosition(p: number, mesh: PaperMesh, grabRowOffset: number, out: Vec3, arcPeak?: number): void {
		const ci = this.#getCornerVertex(grabRowOffset)
		const rest = mesh._restPositions
		const i3 = ci * 3
		const rz = rest[i3 + 2]

		const radius = mesh._paperWidth

		const theta = p * Math.PI
		const x = radius * Math.cos(theta)
		const y = Math.sin(theta) * (arcPeak ?? this._arcPeak)
		out._set(x, y, rz)
	}

	#applyRigidRotation(mesh: PaperMesh, slot: AnimSlot): void {
		const theta = slot._progress * Math.PI
		const cosA = Math.cos(theta)
		const sinA = Math.sin(theta)

		const pos = mesh._positions
		const rest = mesh._restPositions
		const pivotY = mesh._yOffset

		let pivotX = 0
		if (mesh instanceof CoverMesh) {
			pivotX = (mesh._paperWidth / 4) * (1 - mesh._coverScale)
		}

		for (let i = 0; i < pos.length; i += 3) {
			const dx = rest[i] - pivotX
			const dy = rest[i + 1] - pivotY
			pos[i] = pivotX + dx * cosA - dy * sinA
			pos[i + 1] = pivotY + dx * sinA + dy * cosA
			pos[i + 2] = rest[i + 2]
		}
	}

	#driveCorner(mesh: PaperMesh, _pageIndex: number, slot: AnimSlot, arcPos: Vec3): void {
		if (this._hardCoverPages.has(_pageIndex)) {
			if (!slot._savedInvMasses) {
				slot._savedInvMasses = new Float32Array(mesh._invMasses.length)
				slot._savedInvMasses.set(mesh._invMasses)
				for (let i = 0; i < mesh._invMasses.length; i++) {
					mesh._invMasses[i] = 0
				}
			}
			this.#applyRigidRotation(mesh, slot)
			return
		}

		const ci = this.#getCornerVertex(slot._grabRowOffset)

		if (slot._drivenVertex !== ci) {
			if (slot._drivenVertex >= 0) {
				mesh._invMasses[slot._drivenVertex] = slot._savedInvMass
			}
			slot._savedInvMass = mesh._invMasses[ci]
			slot._drivenVertex = ci
		}
		mesh._invMasses[ci] = 0

		const i3 = ci * 3
		const spineY = mesh._positions[1]

		mesh._positions[i3] = arcPos._x
		mesh._positions[i3 + 1] = arcPos._y + spineY
		mesh._positions[i3 + 2] = arcPos._z

		mesh._velocities[i3] = 0
		mesh._velocities[i3 + 1] = 0
		mesh._velocities[i3 + 2] = 0
	}

	#releaseDriven(mesh: PaperMesh, slot: AnimSlot): void {
		if (slot._savedInvMasses) {
			for (let i = 0; i < mesh._invMasses.length; i++) {
				mesh._invMasses[i] = slot._savedInvMasses[i]
			}
			slot._savedInvMasses = undefined
		}
		if (slot._drivenVertex >= 0) {
			mesh._invMasses[slot._drivenVertex] = slot._savedInvMass
		}
		slot._drivenVertex = -1
		slot._savedInvMass = 1
	}

	#releaseAllDriven(meshes: PaperMesh[]): void {
		for (let pi = 0; pi < this.#slots.length; pi++) {
			const slot = this.#slots[pi]
			if (slot === undefined) {
				continue
			}
			if (pi < meshes.length) {
				this.#releaseDriven(meshes[pi], slot)
			} else {
				slot._drivenVertex = -1
				slot._savedInvMass = 1
			}
		}
	}

	#advanceAnim(dt: number, slot: AnimSlot, mesh: PaperMesh, outArcPos: Vec3): boolean {
		if (!isSlotAnimating(slot._phase)) {
			return false
		}

		slot._elapsed += dt
		const target = slot._phase === 'left' ? 1 : 0
		const fraction = Math.min(slot._elapsed / this.#flipDurationFor(slot), 1)
		const eased = fraction * fraction * (3 - 2 * fraction)
		slot._progress = slot._startProgress + (target - slot._startProgress) * eased

		if (fraction >= 1) {
			slot._progress = target
			slot._phase = 'idle'
			slot._flipSpeedOverride = undefined
			slot._arcPeakOverride = undefined
			return true
		}

		this.#computeArcPosition(slot._progress, mesh, slot._grabRowOffset, outArcPos, slot._arcPeakOverride)
		return false
	}

	_update(
		dt: number,
		meshes: PaperMesh[],
		selectedPage: number,
		totalStackHeight: number,
		pageCount: number,
		pageThickness: number,
	): void {
		if (selectedPage < 0 || selectedPage >= meshes.length) {
			return
		}

		this.#selectedPage = selectedPage

		if (this.#slots.length !== meshes.length) {
			this._initSlots(meshes.length)
		}

		const dtClamped = Math.min(dt, 1 / 30)

		// Pass 1: advance animations (skip dragged pages — they are manually controlled)
		for (let pi = 0; pi < meshes.length; pi++) {
			const slot = this.#slots[pi]
			if (slot === undefined || !isSlotAnimating(slot._phase)) {
				continue
			}

			const mesh = meshes[pi]
			const tempArc = new Vec3()
			const finished = this.#advanceAnim(dtClamped, slot, mesh, tempArc)
			if (finished) {
				if (this._hardCoverPages.has(pi)) {
					this.#applyRigidRotation(mesh, slot)
				}
				this.#releaseDriven(mesh, slot)
				// The page has just landed; drop most of the velocity it built up while
				// turning so the stack settles instead of springing back for half a second.
				for (let i = 0; i < mesh._velocities.length; i++) {
					mesh._velocities[i] *= LANDING_VELOCITY_SCALE
				}
			}
		}

		// Compute weightFactor from all slots after advancing
		const weightFactor = computeWeightFactor(new Float32Array(this.#slots.map((s) => s?._progress ?? 0)), pageCount)

		// Pass 2: snap spine Y to correct floor, then drive corners
		for (let pi = 0; pi < meshes.length; pi++) {
			const slot = this.#slots[pi]
			if (slot === undefined || (!isSlotAnimating(slot._phase) && slot._phase !== 'dragging')) {
				continue
			}

			const mesh = meshes[pi]

			if (!this._hardCoverPages.has(pi)) {
				const targetY = computePageSpineY(pi, slot._progress, weightFactor, totalStackHeight, pageCount, pageThickness)
				applySpineDelta(mesh._positions, targetY - mesh._positions[1])
			}

			const tempArc = new Vec3()
			this.#computeArcPosition(slot._progress, mesh, slot._grabRowOffset, tempArc, slot._arcPeakOverride)
			this.#driveCorner(mesh, pi, slot, tempArc)
		}
	}
}
