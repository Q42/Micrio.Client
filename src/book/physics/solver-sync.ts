// Instance-scoped XPBD solver host for a single BookViewer.
// Dispatches directly to the native TypeScript solver (native-solver.ts).

import type { PaperMesh } from '../geometry/paper-mesh'
import { CoverMesh } from '../geometry/cover-mesh'
import { computeWeightFactor, computeAllPageFloors } from '../animation/spine-sync'
import { runSubstep, buildConstraintSet, type ConstraintSet } from './native-solver'
import { VERTEX_COUNT } from '../core/settings'

/** @internal */
export interface SolverSettings {
	_solverIterations: number
	_substeps: number
	_distanceCompliance: number
	_bendingCompliance: number
	_damping: number
	_gravity: number
	_gravityEnabled: boolean
}

function isCover(mesh: PaperMesh): mesh is CoverMesh {
	return mesh instanceof CoverMesh
}

function findPaperMesh(meshes: PaperMesh[]): PaperMesh | null {
	for (const m of meshes) {
		if (!isCover(m)) {
			return m
		}
	}
	return null
}

/** @internal */
export class BookSolver {
	#ready = false
	#distanceConstraints!: ConstraintSet
	#bendingConstraints!: ConstraintSet
	// Single shared XPBD scratch buffers — pages are independent across substeps,
	// so solving one page through all substeps at a time reuses O(1) memory.
	#dl = new Float64Array(0)
	#bl = new Float64Array(0)
	#prevPos = new Float32Array(0)

	get _ready(): boolean {
		return this.#ready
	}

	_init(meshes: PaperMesh[]): void {
		this.#ready = false
		const paperMesh = findPaperMesh(meshes)
		if (!paperMesh) {
			console.warn('[Solver] No paper meshes found — solver will be idle.')
			return
		}

		this.#distanceConstraints = buildConstraintSet(paperMesh._distanceConstraints)
		this.#bendingConstraints = buildConstraintSet(paperMesh._bendingConstraints)
		this.#dl = new Float64Array(this.#distanceConstraints.count)
		this.#bl = new Float64Array(this.#bendingConstraints.count)
		this.#prevPos = new Float32Array(VERTEX_COUNT * 3)
		this.#ready = true
	}

	_dispatchSolve(
		subDt: number,
		activeIndices: number[],
		substeps: number,
		solverSettings: SolverSettings,
		meshes: PaperMesh[],
		progress: Float32Array,
		totalStackHeight: number,
		pageCount: number,
		pageThickness: number,
		/** Total active pages when the solve is split by damping; keeps the iteration policy global. */
		iterationBasis = activeIndices.length,
	): void {
		if (!this.#ready) {
			return
		}

		const weightFactor = computeWeightFactor(progress, pageCount)
		const pageFloors = computeAllPageFloors(progress, weightFactor, totalStackHeight, pageCount, pageThickness)

		const animCount = iterationBasis
		const dynIters =
			animCount <= 5
				? solverSettings._solverIterations
				: Math.max(
						2,
						Math.round(
							solverSettings._solverIterations +
								Math.min(1, (animCount - 5) / 5) * (2 - solverSettings._solverIterations),
						),
					)

		const params = {
			dt: subDt,
			solverIterations: dynIters,
			distanceCompliance: solverSettings._distanceCompliance,
			bendingCompliance: solverSettings._bendingCompliance,
			damping: solverSettings._damping,
			gravity: solverSettings._gravityEnabled ? solverSettings._gravity : 0,
			gravityEnabled: solverSettings._gravityEnabled,
		}

		for (const pi of activeIndices) {
			const m = meshes[pi]
			if (isCover(m)) {
				continue
			}

			// XPBD lambdas start zeroed for each page solve (carried across substeps/iterations).
			this.#dl.fill(0)
			this.#bl.fill(0)
			const pf = pi < pageFloors.length ? pageFloors[pi] : 0

			for (let s = 0; s < substeps; s++) {
				runSubstep(
					m._positions,
					m._velocities,
					this.#prevPos,
					m._invMasses,
					VERTEX_COUNT,
					this.#distanceConstraints,
					this.#bendingConstraints,
					this.#dl,
					this.#bl,
					params,
					pf,
				)
			}
		}
	}
}
