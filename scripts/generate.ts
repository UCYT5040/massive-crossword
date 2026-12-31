import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import { extractPreviews } from './extract-previews.ts';
import { extractWords } from './extract-words.ts';
import type { Header } from '../src/lib/header';
import { loadDictionary, type Dictionary } from './lib/dictionaries';
import {
	assertAllCompatibleEmbeddings,
	cosineSimilarityBetween,
	cosineSimilarityVectors,
	type EmbeddingRef
} from './lib/embeddings';

type Direction = 'horizontal' | 'vertical';
type Position = [number, number];

interface PuzzleTerm {
	termPair: [string, string];
	ref: EmbeddingRef;
}

interface PuzzleEntry {
	termPair: [string, string];
	ref: EmbeddingRef;
	position: Position;
	direction: Direction;
}

interface PuzzleState {
	entries: PuzzleEntry[];
	cells: Map<number, string>;
	cellH: Map<number, EmbeddingRef>;
	cellV: Map<number, EmbeddingRef>;
	blocked: Set<number>;
	usedTerms: Set<string>;
}

interface TaggedDictionary {
	dict: Dictionary;
	isPrimary: boolean;
}

interface ValidTermInfo {
	termPair: [string, string];
	ref: EmbeddingRef;
}

type ValidTermsMap = Map<string, ValidTermInfo>;

interface TermCatalog {
	termPairs: [string, string][];
	refs: EmbeddingRef[];
	isPrimary: Uint8Array;
	letterMasks: Int32Array;
	baseScores: Float32Array;
	maxWordLength: number;
}

interface FixedCell {
	pos: number;
	charCode: number;
}

interface AxisSlot {
	startIdx: number;
	fixedCells: FixedCell[];
	intersections: number;
	crossWordCount: number;
	intersectedRefs: EmbeddingRef[];
	staticBonus: number;
	maxLocalBonus: number;
}

interface AxisConstraints {
	line: string;
	originOffset: number;
	allowedMasks: Int32Array;
	originMask: number;
	hasLetterBeforeStart: boolean;
	hasLetterAfterEnd: boolean;
	hasPerpConstraints: boolean;
	perpPrefixes: string[];
	perpSuffixes: string[];
	slotsByLength: AxisSlot[][];
	maxSlotLength: number;
}

interface Candidate {
	score: number;
	termId: number;
	termPair: [string, string];
	ref: EmbeddingRef;
	direction: Direction;
	startOffset: number;
}

interface Bounds {
	minX: number;
	maxX: number;
	minY: number;
	maxY: number;
}

interface SeedSearchState {
	byLength: (Int32Array | undefined)[];
	seedScores: Float32Array;
	posIndex: (Int32Array[][] | undefined)[];
	startIndices: number[];
	maxWordLength: number;
	maxPostingLen: number;
}

interface AxisRayScan {
	chars: string[];
	masks: number[];
	prefixes: string[];
	suffixes: string[];
	hasPerpConstraints: boolean;
}

const OUTPUT_DIR = './static/chunks';
const N = 10;
const R = 300;
const PRIMARY_DICTIONARIES = ['dictionary1'];
const SECONDARY_DICTIONARIES = ['dictionary2'];
const FILL_IN_ROUNDS = 25; // TODO: make automatic
const MAX_FILL_IN_LENGTH = 16;
const MIN_WORD_LENGTH = 3;
const NUM_CANDIDATES = 10;
const COORD_OFFSET = 1_000_000;
const COORD_STRIDE = 2_000_000;
const CHAR_CODE_A = 97;
const ALL_LETTERS_MASK = (1 << 26) - 1;

const PRIMARY_BONUS = 10;
const LENGTH_BONUS = 0.1;
const INTERSECTION_BONUS = 2.5;
const CROSS_WORD_BONUS = 2.0;
const LOCAL_SIMILARITY_WEIGHT = 1.5;
const CROSSING_FREEDOM_WEIGHT = 1.5;
const UNCROSSABLE_CELL_PENALTY = 0.3;
const DEAD_NEIGHBOR_PENALTY = 0.5;
const REUSED_BLOCK_BONUS = 0.4;

function positionKey(x: number, y: number): number {
	return (x + COORD_OFFSET) * COORD_STRIDE + (y + COORD_OFFSET);
}

function resolveChunkSize(): number {
	const parsed = parseInt(process.env.CHUNK_SIZE ?? '') || 257;
	return parsed % 2 === 0 ? parsed + 1 : parsed;
}

function computeLetterMask(word: string): number {
	let mask = 0;
	for (let i = 0; i < word.length; i++) {
		const bit = word.charCodeAt(i) - CHAR_CODE_A;
		if (bit < 0 || bit >= 26) return 0;
		mask |= 1 << bit;
	}
	return mask;
}

function buildValidTermsMap(dictionaries: TaggedDictionary[]): ValidTermsMap {
	const validTerms: ValidTermsMap = new Map();
	for (const { dict } of dictionaries) {
		for (let i = 0; i < dict.terms.length; i++) {
			const termPair = dict.terms[i];
			const word = termPair[0];
			if (word.length < MIN_WORD_LENGTH || validTerms.has(word)) continue;
			validTerms.set(word, {
				termPair,
				ref: { embeddings: dict.embeddings, index: i }
			});
		}
	}
	return validTerms;
}

function buildTermCatalog(dictionaries: TaggedDictionary[]): TermCatalog {
	const termPairs: [string, string][] = [];
	const refs: EmbeddingRef[] = [];
	const isPrimaryList: number[] = [];
	const letterMaskList: number[] = [];
	const baseScoreList: number[] = [];
	const seen = new Set<string>();
	let maxWordLength = 0;

	for (const { dict, isPrimary } of dictionaries) {
		const primaryFlag = isPrimary ? 1 : 0;
		const bonus = isPrimary ? PRIMARY_BONUS : 0;
		const terms = dict.terms;
		for (let i = 0; i < terms.length; i++) {
			const termPair = terms[i];
			const word = termPair[0];
			if (word.length < MIN_WORD_LENGTH || seen.has(word)) continue;

			const mask = computeLetterMask(word);
			if (mask === 0) continue;

			seen.add(word);
			termPairs.push(termPair);
			refs.push({ embeddings: dict.embeddings, index: i });
			isPrimaryList.push(primaryFlag);
			letterMaskList.push(mask);
			baseScoreList.push(bonus + word.length * LENGTH_BONUS);
			if (word.length > maxWordLength) {
				maxWordLength = word.length;
			}
		}
	}

	return {
		termPairs,
		refs,
		isPrimary: Uint8Array.from(isPrimaryList),
		letterMasks: Int32Array.from(letterMaskList),
		baseScores: Float32Array.from(baseScoreList),
		maxWordLength
	};
}

/* Seed words:
- Pick the N longest unique words (>= MIN_WORD_LENGTH) from the primary dictionaries
- Arrange them in a circle of radius R
- Start with the first seed word, then place the most cosine similar word next to it, and the next most similar on the other side, and continue until all seed words are placed
*/
function selectSeedTerms(dictionaries: Dictionary[], count: number): PuzzleTerm[] {
	const seedTerms: PuzzleTerm[] = [];
	const seenTerms = new Set<string>();
	let shortestSeedWordLength = 0;

	for (const dict of dictionaries) {
		for (let index = 0; index < dict.terms.length; index++) {
			const termPair = dict.terms[index];
			const word = termPair[0];
			if (word.length < MIN_WORD_LENGTH || word.length <= shortestSeedWordLength) continue;
			if (seenTerms.has(word)) continue;
			seenTerms.add(word);

			seedTerms.push({
				termPair,
				ref: {
					embeddings: dict.embeddings,
					index
				}
			});
			seedTerms.sort((a, b) => b.termPair[0].length - a.termPair[0].length);
			if (seedTerms.length > count) {
				seedTerms.pop();
				shortestSeedWordLength = seedTerms[seedTerms.length - 1].termPair[0].length;
			}
		}
	}

	if (seedTerms.length === 0) return [];

	const firstSeedTerm = seedTerms[0];
	const cosineSimilarities: number[] = [];

	for (let i = 1; i < seedTerms.length; i++) {
		cosineSimilarities.push(cosineSimilarityBetween(firstSeedTerm.ref, seedTerms[i].ref));
	}

	return [
		firstSeedTerm,
		...seedTerms
			.slice(1)
			.map((term, i) => ({ term, i }))
			.sort((a, b) => cosineSimilarities[b.i] - cosineSimilarities[a.i])
			.map(({ term }) => term)
	];
}

function addEntryToPuzzle(state: PuzzleState, entry: PuzzleEntry): void {
	state.entries.push(entry);
	const [x, y] = entry.position;
	const word = entry.termPair[0];
	state.usedTerms.add(word);

	const stepX = entry.direction === 'horizontal' ? 1 : 0;
	const stepY = entry.direction === 'vertical' ? 1 : 0;
	const axisCellMap = entry.direction === 'horizontal' ? state.cellH : state.cellV;

	// End-caps immediately before/after a word must remain blank/blocked so words never merge end-to-end
	state.blocked.add(positionKey(x - stepX, y - stepY));
	state.blocked.add(positionKey(x + word.length * stepX, y + word.length * stepY));

	for (let i = 0; i < word.length; i++) {
		const key = positionKey(x + i * stepX, y + i * stepY);
		state.cells.set(key, word[i]);
		axisCellMap.set(key, entry.ref);
	}
}

function placeSeedTermsInCircle(seedTerms: PuzzleTerm[], radius: number): PuzzleState {
	const state: PuzzleState = {
		entries: [],
		cells: new Map(),
		cellH: new Map(),
		cellV: new Map(),
		blocked: new Set(),
		usedTerms: new Set()
	};

	for (const [index, seedTerm] of seedTerms.entries()) {
		const angle = 2 * Math.PI * (index / seedTerms.length);
		const slope = Math.tan(angle);
		const direction: Direction = Math.abs(slope) < 1 ? 'vertical' : 'horizontal';
		let x = Math.round(radius * Math.cos(angle));
		let y = Math.round(radius * Math.sin(angle));

		if (direction === 'horizontal') {
			x -= Math.floor(seedTerm.termPair[0].length / 2);
		} else {
			y -= Math.floor(seedTerm.termPair[0].length / 2);
		}

		addEntryToPuzzle(state, {
			termPair: seedTerm.termPair,
			ref: seedTerm.ref,
			position: [x, y],
			direction
		});
	}

	return state;
}

function getEntryBounds(entry: PuzzleEntry): Bounds {
	const [x, y] = entry.position;
	const span = entry.termPair[0].length - 1;
	return {
		minX: x,
		maxX: entry.direction === 'horizontal' ? x + span : x,
		minY: y,
		maxY: entry.direction === 'vertical' ? y + span : y
	};
}

function getPuzzleBounds(entries: PuzzleEntry[]): Bounds {
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;

	for (const entry of entries) {
		const bounds = getEntryBounds(entry);
		if (bounds.minX < minX) minX = bounds.minX;
		if (bounds.minY < minY) minY = bounds.minY;
		if (bounds.maxX > maxX) maxX = bounds.maxX;
		if (bounds.maxY > maxY) maxY = bounds.maxY;
	}

	return { minX, maxX, minY, maxY };
}

function getCharAtPosition(state: PuzzleState, x: number, y: number): string | null {
	return state.cells.get(positionKey(x, y)) ?? null;
}

function isPositionBlocked(state: PuzzleState, x: number, y: number): boolean {
	return state.blocked.has(positionKey(x, y));
}

function isPositionAvailable(state: PuzzleState, x: number, y: number): boolean {
	const key = positionKey(x, y);
	return !state.blocked.has(key) && !state.cells.has(key);
}

function forEachManhattanRing(
	origin: Position,
	radius: number,
	visit: (x: number, y: number) => void
): void {
	const [ox, oy] = origin;
	for (let dx = -radius; dx <= radius; dx++) {
		const rem = radius - Math.abs(dx);
		if (rem === 0) {
			visit(ox + dx, oy);
		} else {
			visit(ox + dx, oy - rem);
			visit(ox + dx, oy + rem);
		}
	}
}

function scanPerpSegment(
	state: PuzzleState,
	x: number,
	y: number,
	stepX: number,
	stepY: number,
	reverse: boolean
): string {
	let segment = '';
	let cx = x + stepX;
	let cy = y + stepY;
	while (true) {
		const ch = state.cells.get(positionKey(cx, cy));
		if (ch === undefined) break;
		segment = reverse ? ch + segment : segment + ch;
		cx += stepX;
		cy += stepY;
	}
	return segment;
}

function computeCellAllowedMask(
	prefix: string,
	suffix: string,
	state: PuzzleState,
	validTerms: ValidTermsMap
): number {
	if (prefix.length === 0 && suffix.length === 0) return ALL_LETTERS_MASK;
	if (prefix.length + 1 + suffix.length < MIN_WORD_LENGTH) return 0;

	let mask = 0;
	for (let c = 0; c < 26; c++) {
		const crossWord = prefix + String.fromCharCode(CHAR_CODE_A + c) + suffix;
		if (validTerms.has(crossWord) && !state.usedTerms.has(crossWord)) {
			mask |= 1 << c;
		}
	}
	return mask;
}

function scanAxisRay(
	x: number,
	y: number,
	stepX: number,
	stepY: number,
	startD: number,
	stepD: number,
	maxSteps: number,
	state: PuzzleState,
	validTerms: ValidTermsMap
): AxisRayScan {
	const perpX = stepY;
	const perpY = stepX;
	const chars: string[] = [];
	const masks: number[] = [];
	const prefixes: string[] = [];
	const suffixes: string[] = [];
	let hasPerpConstraints = false;

	for (let step = 0; step < maxSteps; step++) {
		const d = startD + step * stepD;
		const px = x + d * stepX;
		const py = y + d * stepY;
		if (isPositionBlocked(state, px, py)) break;

		const char = getCharAtPosition(state, px, py);
		if (char !== null) {
			const code = char.charCodeAt(0) - CHAR_CODE_A;
			if (code < 0 || code >= 26) break;
			chars.push(char);
			masks.push(1 << code);
			prefixes.push('');
			suffixes.push('');
			continue;
		}

		const prefix = scanPerpSegment(state, px, py, -perpX, -perpY, true);
		const suffix = scanPerpSegment(state, px, py, perpX, perpY, false);
		const mask = computeCellAllowedMask(prefix, suffix, state, validTerms);
		if (mask === 0) break;

		if (prefix.length > 0 || suffix.length > 0) {
			hasPerpConstraints = true;
		}
		chars.push(' ');
		masks.push(mask);
		prefixes.push(prefix);
		suffixes.push(suffix);
	}

	return { chars, masks, prefixes, suffixes, hasPerpConstraints };
}

function buildAxisSlots(
	x: number,
	y: number,
	direction: Direction,
	line: string,
	originOffset: number,
	allowedMasks: Int32Array,
	hasLetterBeforeStart: boolean,
	hasLetterAfterEnd: boolean,
	perpPrefixes: string[],
	perpSuffixes: string[],
	state: PuzzleState
): { slotsByLength: AxisSlot[][]; maxSlotLength: number } {
	const slotsByLength: AxisSlot[][] = [];
	let maxSlotLength = 0;
	const stepX = direction === 'horizontal' ? 1 : 0;
	const stepY = direction === 'vertical' ? 1 : 0;
	const perpCellMap = direction === 'horizontal' ? state.cellV : state.cellH;

	for (let len = MIN_WORD_LENGTH; len <= line.length; len++) {
		const minStart = Math.max(0, originOffset - len + 1);
		const maxStart = Math.min(originOffset, line.length - len);
		if (minStart > maxStart) continue;

		const slots: AxisSlot[] = [];
		for (let startIdx = minStart; startIdx <= maxStart; startIdx++) {
			if (startIdx > 0 ? line[startIdx - 1] !== ' ' : hasLetterBeforeStart) continue;
			const endIdx = startIdx + len;
			if (endIdx < line.length ? line[endIdx] !== ' ' : hasLetterAfterEnd) continue;

			const fixedCells: FixedCell[] = [];
			const intersectedRefs: EmbeddingRef[] = [];
			let intersections = 0;
			let crossWordCount = 0;

			for (let j = 0; j < len; j++) {
				const idx = startIdx + j;
				const m = allowedMasks[idx];
				if ((m & (m - 1)) === 0) {
					fixedCells.push({ pos: j, charCode: 31 - Math.clz32(m) });
				}

				if (line[idx] !== ' ') {
					intersections++;
					const offset = idx - originOffset;
					const neighborRef = perpCellMap.get(positionKey(x + offset * stepX, y + offset * stepY));
					if (neighborRef && !intersectedRefs.includes(neighborRef)) {
						intersectedRefs.push(neighborRef);
					}
				} else if (perpPrefixes[idx].length > 0 || perpSuffixes[idx].length > 0) {
					crossWordCount++;
				}
			}

			const staticBonus = intersections * INTERSECTION_BONUS + crossWordCount * CROSS_WORD_BONUS;
			const maxLocalBonus = intersectedRefs.length > 0 ? LOCAL_SIMILARITY_WEIGHT : 0;

			slots.push({
				startIdx,
				fixedCells,
				intersections,
				crossWordCount,
				intersectedRefs,
				staticBonus,
				maxLocalBonus
			});
		}

		if (slots.length > 0) {
			slots.sort((a, b) => b.staticBonus + b.maxLocalBonus - (a.staticBonus + a.maxLocalBonus));
			slotsByLength[len] = slots;
			maxSlotLength = len;
		}
	}

	return { slotsByLength, maxSlotLength };
}

/* Constraints
space = any char
a-z = must be that char
End once we run into a block, hit MAX_FILL_IN_LENGTH, or hit an empty cell with 0 valid perpendicular letters
*/
function scanAxisConstraints(
	x: number,
	y: number,
	direction: Direction,
	state: PuzzleState,
	validTerms: ValidTermsMap
): AxisConstraints {
	const stepX = direction === 'horizontal' ? 1 : 0;
	const stepY = direction === 'vertical' ? 1 : 0;

	const pos = scanAxisRay(x, y, stepX, stepY, 0, 1, MAX_FILL_IN_LENGTH, state, validTerms);
	if (pos.chars.length === 0) {
		return {
			line: '',
			originOffset: 0,
			allowedMasks: new Int32Array(0),
			originMask: 0,
			hasLetterBeforeStart: false,
			hasLetterAfterEnd: false,
			hasPerpConstraints: false,
			perpPrefixes: [],
			perpSuffixes: [],
			slotsByLength: [],
			maxSlotLength: 0
		};
	}

	const neg = scanAxisRay(x, y, stepX, stepY, -1, -1, MAX_FILL_IN_LENGTH - 1, state, validTerms);
	neg.chars.reverse();
	neg.masks.reverse();
	neg.prefixes.reverse();
	neg.suffixes.reverse();

	const originOffset = neg.chars.length;
	const line = neg.chars.join('') + pos.chars.join('');
	const allowedMasks = Int32Array.from(neg.masks.concat(pos.masks));
	const perpPrefixes = neg.prefixes.concat(pos.prefixes);
	const perpSuffixes = neg.suffixes.concat(pos.suffixes);
	const hasLetterBeforeStart = state.cells.has(
		positionKey(x - (originOffset + 1) * stepX, y - (originOffset + 1) * stepY)
	);
	const hasLetterAfterEnd = state.cells.has(
		positionKey(x + pos.chars.length * stepX, y + pos.chars.length * stepY)
	);
	const { slotsByLength, maxSlotLength } = buildAxisSlots(
		x,
		y,
		direction,
		line,
		originOffset,
		allowedMasks,
		hasLetterBeforeStart,
		hasLetterAfterEnd,
		perpPrefixes,
		perpSuffixes,
		state
	);

	return {
		line,
		originOffset,
		allowedMasks,
		originMask: allowedMasks[originOffset],
		hasLetterBeforeStart,
		hasLetterAfterEnd,
		hasPerpConstraints: neg.hasPerpConstraints || pos.hasPerpConstraints,
		perpPrefixes,
		perpSuffixes,
		slotsByLength,
		maxSlotLength
	};
}

function matchesSlot(word: string, startIdx: number, constraints: AxisConstraints): boolean {
	const allowedMasks = constraints.allowedMasks;
	for (let j = 0; j < word.length; j++) {
		const charBit = 1 << (word.charCodeAt(j) - CHAR_CODE_A);
		if ((allowedMasks[startIdx + j] & charBit) === 0) {
			return false;
		}
	}

	if (!constraints.hasPerpConstraints) {
		return true;
	}

	let seenCrossWords: Set<string> | null = null;
	for (let j = 0; j < word.length; j++) {
		const idx = startIdx + j;
		if (constraints.line[idx] !== ' ') continue;
		const prefix = constraints.perpPrefixes[idx];
		const suffix = constraints.perpSuffixes[idx];
		if (prefix.length === 0 && suffix.length === 0) continue;

		const crossWord = prefix + word[j] + suffix;
		if (crossWord === word || seenCrossWords?.has(crossWord)) {
			return false;
		}
		(seenCrossWords ??= new Set()).add(crossWord);
	}

	return true;
}

function dotVectorsAt(
	vecA: Float32Array,
	offsetA: number,
	vecB: Float32Array,
	offsetB: number,
	dims: number
): number {
	let dot = 0;
	for (let i = 0; i < dims; i++) {
		dot += vecA[offsetA + i] * vecB[offsetB + i];
	}
	return dot;
}

function computeLocalSimilarity(termRef: EmbeddingRef, intersectedRefs: EmbeddingRef[]): number {
	if (intersectedRefs.length === 0) return 0;

	const termVectors = termRef.embeddings.vectors;
	const dims = termRef.embeddings.meta.dimensions;
	const termOffset = termRef.index * dims;
	const termNormalized = termRef.embeddings.meta.normalized;

	let sum = 0;
	for (let i = 0; i < intersectedRefs.length; i++) {
		const neighborRef = intersectedRefs[i];
		if (termNormalized && neighborRef.embeddings.meta.normalized) {
			sum += dotVectorsAt(
				termVectors,
				termOffset,
				neighborRef.embeddings.vectors,
				neighborRef.index * dims,
				dims
			);
		} else {
			sum += cosineSimilarityVectors(
				termRef.embeddings.getVector(termRef.index),
				neighborRef.embeddings.getVector(neighborRef.index),
				false
			);
		}
	}

	return (sum / intersectedRefs.length) * LOCAL_SIMILARITY_WEIGHT;
}

/* Scoring:
- Primary dictionaries receive a bonus
- Very slight bonus for longer words
- Cosine similarity to the seed term bonus
- Intersections, formed cross-words, and local similarity are added per slot
*/
function buildSeedSearchState(catalog: TermCatalog, seedRef: EmbeddingRef): SeedSearchState {
	const totalTerms = catalog.termPairs.length;
	const seedScores = new Float32Array(totalTerms);
	const seedVec = seedRef.embeddings.vectors;
	const dims = seedRef.embeddings.meta.dimensions;
	const seedOffset = seedRef.index * dims;
	const seedNormalized = seedRef.embeddings.meta.normalized;

	const maxSlotLineLength = MAX_FILL_IN_LENGTH * 2 - 1;
	const maxWordLength = Math.min(catalog.maxWordLength, maxSlotLineLength);
	const rawBuckets: number[][] = Array.from({ length: maxWordLength + 1 }, () => []);

	for (let id = 0; id < totalTerms; id++) {
		const ref = catalog.refs[id];
		const sim =
			seedNormalized && ref.embeddings.meta.normalized
				? dotVectorsAt(seedVec, seedOffset, ref.embeddings.vectors, ref.index * dims, dims)
				: cosineSimilarityVectors(
						seedRef.embeddings.getVector(seedRef.index),
						ref.embeddings.getVector(ref.index),
						false
					);
		seedScores[id] = catalog.baseScores[id] + sim;

		const len = catalog.termPairs[id][0].length;
		if (len <= maxWordLength) {
			rawBuckets[len].push(id);
		}
	}

	const byLength: (Int32Array | undefined)[] = new Array<Int32Array | undefined>(maxWordLength + 1);
	const posIndex: (Int32Array[][] | undefined)[] = new Array<Int32Array[][] | undefined>(
		maxWordLength + 1
	);
	let maxPostingLen = 0;

	for (let len = MIN_WORD_LENGTH; len <= maxWordLength; len++) {
		const rawBucket = rawBuckets[len];
		rawBuckets[len] = [];
		if (rawBucket.length === 0) continue;

		rawBucket.sort((a, b) => seedScores[b] - seedScores[a]);
		byLength[len] = Int32Array.from(rawBucket);

		const counts = new Int32Array(len * 26);
		for (let i = 0; i < rawBucket.length; i++) {
			const word = catalog.termPairs[rawBucket[i]][0];
			for (let pos = 0; pos < len; pos++) {
				counts[pos * 26 + (word.charCodeAt(pos) - CHAR_CODE_A)]++;
			}
		}

		const byPos: Int32Array[][] = Array.from({ length: len }, (_, pos) =>
			Array.from({ length: 26 }, (__, c) => {
				const count = counts[pos * 26 + c];
				if (count > maxPostingLen) maxPostingLen = count;
				return new Int32Array(count);
			})
		);

		counts.fill(0);
		for (let i = 0; i < rawBucket.length; i++) {
			const word = catalog.termPairs[rawBucket[i]][0];
			for (let pos = 0; pos < len; pos++) {
				const c = word.charCodeAt(pos) - CHAR_CODE_A;
				const cursorIdx = pos * 26 + c;
				byPos[pos][c][counts[cursorIdx]++] = i;
			}
		}

		posIndex[len] = byPos;
	}

	return {
		byLength,
		seedScores,
		posIndex,
		startIndices: new Array<number>(maxWordLength + 1).fill(0),
		maxWordLength,
		maxPostingLen
	};
}

function insertCandidate(candidates: Candidate[], candidate: Candidate): number {
	const existingIdx = candidates.findIndex((c) => c.termId === candidate.termId);
	if (existingIdx !== -1) {
		if (candidates[existingIdx].score >= candidate.score) {
			return candidates.length >= NUM_CANDIDATES
				? candidates[candidates.length - 1].score
				: -Infinity;
		}
		candidates.splice(existingIdx, 1);
	} else if (
		candidates.length >= NUM_CANDIDATES &&
		candidate.score <= candidates[candidates.length - 1].score
	) {
		return candidates[candidates.length - 1].score;
	}

	let insertAt = candidates.length;
	while (insertAt > 0 && candidates[insertAt - 1].score < candidate.score) {
		insertAt--;
	}
	candidates.splice(insertAt, 0, candidate);
	if (candidates.length > NUM_CANDIDATES) {
		candidates.pop();
	}
	return candidates.length >= NUM_CANDIDATES ? candidates[candidates.length - 1].score : -Infinity;
}

function pickShortestPostingList(
	fixedCells: FixedCell[],
	byPos: Int32Array[][]
): Int32Array | null {
	let shortest = byPos[fixedCells[0].pos][fixedCells[0].charCode];
	for (let k = 1; k < fixedCells.length; k++) {
		const list = byPos[fixedCells[k].pos][fixedCells[k].charCode];
		if (list.length < shortest.length) {
			shortest = list;
		}
		if (shortest.length === 0) return shortest;
	}
	return shortest;
}

function tryScoreAndInsertTerm(
	candidates: Candidate[],
	termId: number,
	slot: AxisSlot,
	direction: Direction,
	constraints: AxisConstraints,
	catalog: TermCatalog,
	seedScore: number,
	state: PuzzleState,
	minAcceptedScore: number
): number {
	const termPair = catalog.termPairs[termId];
	const word = termPair[0];
	if (state.usedTerms.has(word)) return minAcceptedScore;
	if (!matchesSlot(word, slot.startIdx, constraints)) return minAcceptedScore;

	const ref = catalog.refs[termId];
	const totalScore =
		seedScore + slot.staticBonus + computeLocalSimilarity(ref, slot.intersectedRefs);
	if (candidates.length >= NUM_CANDIDATES && totalScore <= minAcceptedScore) {
		return minAcceptedScore;
	}

	return insertCandidate(candidates, {
		score: totalScore,
		termId,
		termPair,
		ref,
		direction,
		startOffset: slot.startIdx - constraints.originOffset
	});
}

function searchAxisSlot(
	candidates: Candidate[],
	slot: AxisSlot,
	len: number,
	direction: Direction,
	constraints: AxisConstraints,
	catalog: TermCatalog,
	searchState: SeedSearchState,
	state: PuzzleState,
	minAcceptedScore: number
): number {
	const bucket = searchState.byLength[len];
	if (!bucket || bucket.length === 0) return minAcceptedScore;

	const slotMaxBonus = slot.staticBonus + slot.maxLocalBonus;
	const seedScores = searchState.seedScores;

	if (slot.fixedCells.length > 0) {
		const byPos = searchState.posIndex[len];
		if (!byPos) return minAcceptedScore;
		const postingList = pickShortestPostingList(slot.fixedCells, byPos);
		if (!postingList || postingList.length === 0) return minAcceptedScore;

		for (let k = 0; k < postingList.length; k++) {
			const termId = bucket[postingList[k]];
			const seedScore = seedScores[termId];
			if (candidates.length >= NUM_CANDIDATES && seedScore + slotMaxBonus <= minAcceptedScore) {
				break;
			}
			minAcceptedScore = tryScoreAndInsertTerm(
				candidates,
				termId,
				slot,
				direction,
				constraints,
				catalog,
				seedScore,
				state,
				minAcceptedScore
			);
		}
		return minAcceptedScore;
	}

	let start = searchState.startIndices[len];
	while (start < bucket.length && state.usedTerms.has(catalog.termPairs[bucket[start]][0])) {
		start++;
	}
	searchState.startIndices[len] = start;

	for (let i = start; i < bucket.length; i++) {
		const termId = bucket[i];
		const seedScore = seedScores[termId];
		if (candidates.length >= NUM_CANDIDATES && seedScore + slotMaxBonus <= minAcceptedScore) {
			break;
		}
		if ((catalog.letterMasks[termId] & constraints.originMask) === 0) continue;
		minAcceptedScore = tryScoreAndInsertTerm(
			candidates,
			termId,
			slot,
			direction,
			constraints,
			catalog,
			seedScore,
			state,
			minAcceptedScore
		);
	}

	return minAcceptedScore;
}

function findCandidatesAtPosition(
	x: number,
	y: number,
	catalog: TermCatalog,
	searchState: SeedSearchState,
	state: PuzzleState,
	validTerms: ValidTermsMap
): Candidate[] {
	const hConstraints = scanAxisConstraints(x, y, 'horizontal', state, validTerms);
	const vConstraints = scanAxisConstraints(x, y, 'vertical', state, validTerms);
	const maxSlotLen = Math.min(
		searchState.maxWordLength,
		Math.max(hConstraints.maxSlotLength, vConstraints.maxSlotLength)
	);
	if (maxSlotLen < MIN_WORD_LENGTH) {
		return [];
	}

	const candidates: Candidate[] = [];
	let minAcceptedScore = -Infinity;

	for (let len = maxSlotLen; len >= MIN_WORD_LENGTH; len--) {
		const bucket = searchState.byLength[len];
		if (!bucket || bucket.length === 0) continue;

		const hSlots = hConstraints.slotsByLength[len];
		if (hSlots) {
			for (let s = 0; s < hSlots.length; s++) {
				minAcceptedScore = searchAxisSlot(
					candidates,
					hSlots[s],
					len,
					'horizontal',
					hConstraints,
					catalog,
					searchState,
					state,
					minAcceptedScore
				);
			}
		}

		const vSlots = vConstraints.slotsByLength[len];
		if (vSlots) {
			for (let s = 0; s < vSlots.length; s++) {
				minAcceptedScore = searchAxisSlot(
					candidates,
					vSlots[s],
					len,
					'vertical',
					vConstraints,
					catalog,
					searchState,
					state,
					minAcceptedScore
				);
			}
		}
	}

	return candidates;
}

function placeCandidate(candidate: Candidate, x: number, y: number): PuzzleEntry {
	const newX = candidate.direction === 'horizontal' ? x + candidate.startOffset : x;
	const newY = candidate.direction === 'vertical' ? y + candidate.startOffset : y;
	return {
		termPair: candidate.termPair,
		ref: candidate.ref,
		position: [newX, newY],
		direction: candidate.direction
	};
}

function countOpenSteps(
	state: PuzzleState,
	x: number,
	y: number,
	stepX: number,
	stepY: number
): number {
	let open = 0;
	for (let d = 1; d < MAX_FILL_IN_LENGTH; d++) {
		if (isPositionBlocked(state, x + d * stepX, y + d * stepY)) break;
		open++;
	}
	return open;
}

function evaluateCrossingFreedom(
	candidate: Candidate,
	x: number,
	y: number,
	state: PuzzleState,
	searchState: SeedSearchState,
	validTerms: ValidTermsMap
): number {
	const entry = placeCandidate(candidate, x, y);
	const [startX, startY] = entry.position;
	const word = entry.termPair[0];
	const stepX = entry.direction === 'horizontal' ? 1 : 0;
	const stepY = entry.direction === 'vertical' ? 1 : 0;
	const perpX = stepY;
	const perpY = stepX;

	const logMaxPosting = Math.log1p(Math.max(1, searchState.maxPostingLen));
	let freedomSum = 0;
	let newCellCount = 0;
	let deadNeighbors = 0;

	for (let j = 0; j < word.length; j++) {
		const cx = startX + j * stepX;
		const cy = startY + j * stepY;
		if (state.cells.has(positionKey(cx, cy))) continue;

		newCellCount++;
		const charCode = word.charCodeAt(j) - CHAR_CODE_A;
		const negOpen = countOpenSteps(state, cx, cy, -perpX, -perpY);
		const posOpen = countOpenSteps(state, cx, cy, perpX, perpY);
		const span = negOpen + 1 + posOpen;

		if (span < MIN_WORD_LENGTH) {
			freedomSum -= UNCROSSABLE_CELL_PENALTY;
		} else {
			let sampleLen = Math.min(span, 7, searchState.maxWordLength);
			while (sampleLen >= MIN_WORD_LENGTH && !searchState.posIndex[sampleLen]) {
				sampleLen--;
			}
			if (sampleLen >= MIN_WORD_LENGTH) {
				const byPos = searchState.posIndex[sampleLen];
				const pos = Math.min(negOpen, sampleLen - 1);
				const count = byPos?.[pos]?.[charCode]?.length ?? 0;
				freedomSum += Math.log1p(count) / logMaxPosting;
			}
		}

		for (const sign of [-1, 1] as const) {
			const nx = cx + sign * perpX;
			const ny = cy + sign * perpY;
			const nKey = positionKey(nx, ny);
			if (state.blocked.has(nKey) || state.cells.has(nKey)) continue;

			const beyond = scanPerpSegment(state, nx, ny, sign * perpX, sign * perpY, sign < 0);
			if (beyond.length === 0) continue;

			const near =
				sign > 0
					? scanPerpSegment(state, cx, cy, -perpX, -perpY, true) + word[j]
					: word[j] + scanPerpSegment(state, cx, cy, perpX, perpY, false);
			const prefix = sign > 0 ? near : beyond;
			const suffix = sign > 0 ? beyond : near;
			if (computeCellAllowedMask(prefix, suffix, state, validTerms) === 0) {
				deadNeighbors++;
			}
		}
	}

	let reusedBlocks = 0;
	if (state.blocked.has(positionKey(startX - stepX, startY - stepY))) reusedBlocks++;
	if (state.blocked.has(positionKey(startX + word.length * stepX, startY + word.length * stepY))) {
		reusedBlocks++;
	}

	return (
		(newCellCount > 0 ? (freedomSum / newCellCount) * CROSSING_FREEDOM_WEIGHT : 0) +
		reusedBlocks * REUSED_BLOCK_BONUS -
		deadNeighbors * DEAD_NEIGHBOR_PENALTY
	);
}

function chooseBestCandidate(
	candidates: Candidate[],
	x: number,
	y: number,
	state: PuzzleState,
	searchState: SeedSearchState,
	validTerms: ValidTermsMap
): Candidate {
	if (candidates.length === 1) return candidates[0];

	let bestCandidate = candidates[0];
	let bestScore =
		bestCandidate.score +
		evaluateCrossingFreedom(bestCandidate, x, y, state, searchState, validTerms);

	for (let i = 1; i < candidates.length; i++) {
		const candidate = candidates[i];
		const total =
			candidate.score + evaluateCrossingFreedom(candidate, x, y, state, searchState, validTerms);
		if (total > bestScore) {
			bestScore = total;
			bestCandidate = candidate;
		}
	}

	return bestCandidate;
}

function collectFormedCrossWords(
	entry: PuzzleEntry,
	state: PuzzleState,
	validTerms: ValidTermsMap
): PuzzleEntry[] {
	const [x, y] = entry.position;
	const word = entry.termPair[0];
	const stepX = entry.direction === 'horizontal' ? 1 : 0;
	const stepY = entry.direction === 'vertical' ? 1 : 0;
	const perpDirection: Direction = entry.direction === 'horizontal' ? 'vertical' : 'horizontal';
	const perpX = stepY;
	const perpY = stepX;
	const crossEntries: PuzzleEntry[] = [];

	for (let i = 0; i < word.length; i++) {
		const cx = x + i * stepX;
		const cy = y + i * stepY;
		if (state.cells.has(positionKey(cx, cy))) continue;

		const prefix = scanPerpSegment(state, cx, cy, -perpX, -perpY, true);
		const suffix = scanPerpSegment(state, cx, cy, perpX, perpY, false);
		if (prefix.length === 0 && suffix.length === 0) continue;

		const crossWord = prefix + word[i] + suffix;
		const termInfo = validTerms.get(crossWord);
		if (!termInfo) continue;

		crossEntries.push({
			termPair: termInfo.termPair,
			ref: termInfo.ref,
			position: [cx - prefix.length * perpX, cy - prefix.length * perpY],
			direction: perpDirection
		});
	}

	return crossEntries;
}

function fillPosition(
	x: number,
	y: number,
	catalog: TermCatalog,
	searchState: SeedSearchState,
	state: PuzzleState,
	validTerms: ValidTermsMap
): void {
	const candidates = findCandidatesAtPosition(x, y, catalog, searchState, state, validTerms);
	if (candidates.length > 0) {
		const bestCandidate = chooseBestCandidate(candidates, x, y, state, searchState, validTerms);
		const mainEntry = placeCandidate(bestCandidate, x, y);
		const crossEntries = collectFormedCrossWords(mainEntry, state, validTerms);
		addEntryToPuzzle(state, mainEntry);
		for (const crossEntry of crossEntries) {
			addEntryToPuzzle(state, crossEntry);
		}
	} else {
		state.blocked.add(positionKey(x, y));
	}
}

function fillNearestOpenSpaces(
	origin: Position,
	startRadius: number,
	catalog: TermCatalog,
	searchState: SeedSearchState,
	state: PuzzleState,
	validTerms: ValidTermsMap
): number {
	let dr = startRadius;
	let found = false;
	while (!found) {
		dr++;
		forEachManhattanRing(origin, dr, (x, y) => {
			if (!isPositionAvailable(state, x, y)) return;
			found = true;
			fillPosition(x, y, catalog, searchState, state, validTerms);
		});
	}
	return dr;
}

function runFillInRounds(
	seedTerms: PuzzleTerm[],
	catalog: TermCatalog,
	state: PuzzleState,
	validTerms: ValidTermsMap,
	rounds: number
): void {
	console.log(
		`Indexing ${catalog.termPairs.length.toLocaleString()} unique terms for ${seedTerms.length} seeds...`
	);
	const searchStates: SeedSearchState[] = seedTerms.map((seed) =>
		buildSeedSearchState(catalog, seed.ref)
	);
	const lastRadii = seedTerms.map(() => 0);

	for (let round = 0; round < rounds; round++) {
		if (state.usedTerms.size >= validTerms.size) {
			console.log(`All ${validTerms.size} valid terms placed; stopping at round ${round + 1}.`);
			break;
		}
		console.log(
			`Round ${round + 1} of ${rounds} (${state.usedTerms.size}/${validTerms.size} terms, ${state.blocked.size} blocked)`
		);
		for (const index of seedTerms.keys()) {
			if (state.usedTerms.size >= validTerms.size) break;
			lastRadii[index] = fillNearestOpenSpaces(
				state.entries[index].position,
				lastRadii[index],
				catalog,
				searchStates[index],
				state,
				validTerms
			);
		}
	}
}

function coordToChunkIndex(coord: number, chunkSize: number, halfChunkSize: number): number {
	return Math.floor((coord + halfChunkSize) / chunkSize);
}

function formatChunkIndex(index: number): string {
	return index.toString().replace('-', 'm');
}

function createEmptyChunkGrid(size: number, blockChar: string): string[][] {
	return Array.from({ length: size }, () => Array.from({ length: size }, () => blockChar));
}

function bucketEntriesByChunk(
	entries: PuzzleEntry[],
	chunkSize: number,
	halfChunkSize: number
): Map<string, PuzzleEntry[]> {
	const buckets = new Map<string, PuzzleEntry[]>();

	for (const entry of entries) {
		const bounds = getEntryBounds(entry);
		const minCX = coordToChunkIndex(bounds.minX, chunkSize, halfChunkSize);
		const maxCX = coordToChunkIndex(bounds.maxX, chunkSize, halfChunkSize);
		const minCY = coordToChunkIndex(bounds.minY, chunkSize, halfChunkSize);
		const maxCY = coordToChunkIndex(bounds.maxY, chunkSize, halfChunkSize);

		for (let cy = minCY; cy <= maxCY; cy++) {
			for (let cx = minCX; cx <= maxCX; cx++) {
				const key = `${cx}_${cy}`;
				const bucket = buckets.get(key);
				if (bucket) {
					bucket.push(entry);
				} else {
					buckets.set(key, [entry]);
				}
			}
		}
	}

	return buckets;
}

function writeEntryToChunk(
	grid: string[][],
	entry: PuzzleEntry,
	chunkStartX: number,
	chunkStartY: number,
	chunkSize: number
): void {
	const chunkMaxX = chunkStartX + chunkSize - 1;
	const chunkMaxY = chunkStartY + chunkSize - 1;
	const [x, y] = entry.position;
	const word = entry.termPair[0];
	const startI =
		entry.direction === 'horizontal' ? Math.max(0, chunkStartX - x) : Math.max(0, chunkStartY - y);
	const endI =
		entry.direction === 'horizontal'
			? Math.min(word.length - 1, chunkMaxX - x)
			: Math.min(word.length - 1, chunkMaxY - y);

	for (let i = startI; i <= endI; i++) {
		const charX = entry.direction === 'horizontal' ? x + i : x;
		const charY = entry.direction === 'horizontal' ? y : y + i;
		grid[charY - chunkStartY][charX - chunkStartX] = word[i];
	}
}

function encodeChunkPreview(grid: string[][], blockChar: string, nonBlockChar: string): string {
	let preview = '';
	let block = false;
	let count = 0;

	for (const row of grid) {
		for (const char of row) {
			if (char === blockChar) {
				if (!block) {
					block = true;
					if (count > 0) preview += `${nonBlockChar}${count}`;
					count = 0;
				}
				count++;
			} else {
				if (block) {
					block = false;
					if (count > 0) preview += `${blockChar}${count}`;
					count = 0;
				}
				count++;
			}
		}
	}

	if (count > 0) {
		preview += `${block ? blockChar : nonBlockChar}${count}`;
	}

	return preview;
}

function serializeChunk(headerData: Header, grid: string[][]): string {
	const preview = encodeChunkPreview(grid, headerData.blockChar, headerData.nonBlockChar);
	return (
		JSON.stringify(headerData) + '\n' + preview + '\n' + grid.map((row) => row.join('')).join('\n')
	);
}

async function writePuzzleChunks(
	entries: PuzzleEntry[],
	chunkSize: number,
	halfChunkSize: number,
	outputDir: string
): Promise<void> {
	const { minX, maxX, minY, maxY } = getPuzzleBounds(entries);
	const firstChunkIndexX = coordToChunkIndex(minX, chunkSize, halfChunkSize);
	const firstChunkIndexY = coordToChunkIndex(minY, chunkSize, halfChunkSize);
	const lastChunkIndexX = coordToChunkIndex(maxX, chunkSize, halfChunkSize);
	const lastChunkIndexY = coordToChunkIndex(maxY, chunkSize, halfChunkSize);
	const buckets = bucketEntriesByChunk(entries, chunkSize, halfChunkSize);

	const baseHeaderData: Header = {
		version: 1,
		chunkSize,
		blockChar: '#', // black square
		nonBlockChar: '.', // cell (contains a letter)
		topLeft: [-(chunkSize - 1) / 2, -(chunkSize - 1) / 2]
	};

	const writePromises: Promise<void>[] = [];

	for (let chunkIndexY = firstChunkIndexY; chunkIndexY <= lastChunkIndexY; chunkIndexY++) {
		for (let chunkIndexX = firstChunkIndexX; chunkIndexX <= lastChunkIndexX; chunkIndexX++) {
			const chunkStartX = chunkIndexX * chunkSize - halfChunkSize;
			const chunkStartY = chunkIndexY * chunkSize - halfChunkSize;
			const headerData: Header = {
				...baseHeaderData,
				topLeft: [chunkStartX, chunkStartY]
			};

			const grid = createEmptyChunkGrid(chunkSize, headerData.blockChar);
			const chunkEntries = buckets.get(`${chunkIndexX}_${chunkIndexY}`) ?? [];
			for (const entry of chunkEntries) {
				writeEntryToChunk(grid, entry, chunkStartX, chunkStartY, chunkSize);
			}

			const data = serializeChunk(headerData, grid);
			const filename = `chunk_${formatChunkIndex(chunkIndexX)}_${formatChunkIndex(chunkIndexY)}`;
			writePromises.push(writeFile(`${outputDir}/${filename}`, data));
		}
	}

	await Promise.all(writePromises);
}

await mkdir(OUTPUT_DIR, { recursive: true });

const chunkSize = resolveChunkSize();
const halfChunkSize = Math.floor(chunkSize / 2);

const [primaryDictionaries, secondaryDictionaries] = await Promise.all([
	Promise.all(PRIMARY_DICTIONARIES.map((dictName) => loadDictionary(dictName))),
	Promise.all(SECONDARY_DICTIONARIES.map((dictName) => loadDictionary(dictName)))
]);

assertAllCompatibleEmbeddings(
	[...primaryDictionaries, ...secondaryDictionaries].map((dict) => dict.embeddings)
);

const taggedDictionaries: TaggedDictionary[] = [
	...primaryDictionaries.map((dict) => ({ dict, isPrimary: true })),
	...secondaryDictionaries.map((dict) => ({ dict, isPrimary: false }))
];

const validTerms = buildValidTermsMap(taggedDictionaries);
const catalog = buildTermCatalog(taggedDictionaries);
const seedTerms = selectSeedTerms(primaryDictionaries, N);
const state = placeSeedTermsInCircle(seedTerms, R);

runFillInRounds(seedTerms, catalog, state, validTerms, FILL_IN_ROUNDS);
await writePuzzleChunks(state.entries, chunkSize, halfChunkSize, OUTPUT_DIR);
await extractPreviews();
await extractWords();
