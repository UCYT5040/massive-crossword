import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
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
	position: Position;
	direction: Direction;
}

interface PuzzleState {
	entries: PuzzleEntry[];
	cells: Map<number, string>;
	blocked: Set<number>;
	usedTerms: Set<string>;
}

interface TaggedDictionary {
	dict: Dictionary;
	isPrimary: boolean;
}

interface ScoredTerm {
	termPair: [string, string];
	score: number;
	letterMask: number;
}

interface FixedCell {
	pos: number;
	charCode: number;
}

interface AxisSlot {
	startIdx: number;
	fixedCells: FixedCell[];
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
	termPair: [string, string];
	direction: Direction;
	startOffset: number;
}

interface Bounds {
	minX: number;
	maxX: number;
	minY: number;
	maxY: number;
}

const OUTPUT_DIR = './static/chunks';
const N = 10;
const R = 300;
const PRIMARY_DICTIONARIES = ['dictionary1'];
const SECONDARY_DICTIONARIES = ['dictionary2'];
const FILL_IN_ROUNDS = 1000; // TODO: make automatic
const MAX_FILL_IN_LENGTH = 16;
const MIN_WORD_LENGTH = 3;
const NUM_CANDIDATES = 10;
const COORD_OFFSET = 1_000_000;
const COORD_STRIDE = 2_000_000;
const CHAR_CODE_A = 97;
const ALL_LETTERS_MASK = (1 << 26) - 1;

function positionKey(x: number, y: number): number {
	return (x + COORD_OFFSET) * COORD_STRIDE + (y + COORD_OFFSET);
}

function resolveChunkSize(): number {
	const parsed = parseInt(process.env.CHUNK_SIZE ?? '') || 257;
	return parsed % 2 === 0 ? parsed + 1 : parsed;
}

function buildValidTermsMap(dictionaries: TaggedDictionary[]): Map<string, [string, string]> {
	const validTerms = new Map<string, [string, string]>();
	for (const { dict } of dictionaries) {
		for (let i = 0; i < dict.terms.length; i++) {
			const termPair = dict.terms[i];
			const word = termPair[0];
			if (word.length < MIN_WORD_LENGTH || validTerms.has(word)) continue;
			validTerms.set(word, termPair);
		}
	}
	return validTerms;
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

	// End-caps immediately before/after a word must remain blank/blocked so words never merge end-to-end
	state.blocked.add(positionKey(x - stepX, y - stepY));
	state.blocked.add(positionKey(x + word.length * stepX, y + word.length * stepY));

	for (let i = 0; i < word.length; i++) {
		state.cells.set(positionKey(x + i * stepX, y + i * stepY), word[i]);
	}
}

function placeSeedTermsInCircle(seedTerms: PuzzleTerm[], radius: number): PuzzleState {
	const state: PuzzleState = {
		entries: [],
		cells: new Map(),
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

interface SeedSearchState {
	byLength: ScoredTerm[][];
	posIndex: number[][][][];
	startIndices: number[];
	maxWordLength: number;
}

interface AxisRayScan {
	chars: string[];
	masks: number[];
	prefixes: string[];
	suffixes: string[];
	hasPerpConstraints: boolean;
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

function computeCellAllowedMask(
	prefix: string,
	suffix: string,
	state: PuzzleState,
	validTerms: Map<string, [string, string]>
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
	validTerms: Map<string, [string, string]>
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
	line: string,
	originOffset: number,
	allowedMasks: Int32Array,
	hasLetterBeforeStart: boolean,
	hasLetterAfterEnd: boolean
): { slotsByLength: AxisSlot[][]; maxSlotLength: number } {
	const slotsByLength: AxisSlot[][] = [];
	let maxSlotLength = 0;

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
			for (let j = 0; j < len; j++) {
				const m = allowedMasks[startIdx + j];
				if ((m & (m - 1)) === 0) {
					fixedCells.push({ pos: j, charCode: 31 - Math.clz32(m) });
				}
			}
			slots.push({ startIdx, fixedCells });
		}

		if (slots.length > 0) {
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
	validTerms: Map<string, [string, string]>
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
	const hasLetterBeforeStart = state.cells.has(
		positionKey(x - (originOffset + 1) * stepX, y - (originOffset + 1) * stepY)
	);
	const hasLetterAfterEnd = state.cells.has(
		positionKey(x + pos.chars.length * stepX, y + pos.chars.length * stepY)
	);
	const { slotsByLength, maxSlotLength } = buildAxisSlots(
		line,
		originOffset,
		allowedMasks,
		hasLetterBeforeStart,
		hasLetterAfterEnd
	);

	return {
		line,
		originOffset,
		allowedMasks,
		originMask: allowedMasks[originOffset],
		hasLetterBeforeStart,
		hasLetterAfterEnd,
		hasPerpConstraints: neg.hasPerpConstraints || pos.hasPerpConstraints,
		perpPrefixes: neg.prefixes.concat(pos.prefixes),
		perpSuffixes: neg.suffixes.concat(pos.suffixes),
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

/* Scoring:
- Primary dictionaries receive a bonus
- Very slight bonus for longer words
- Cosine similarity to the seed term bonus
*/
function buildSeedSearchState(
	dictionaries: TaggedDictionary[],
	seedRef: EmbeddingRef
): SeedSearchState {
	const seedVector = seedRef.embeddings.getVector(seedRef.index);
	const seedNormalized = seedRef.embeddings.meta.normalized;
	const bestByWord = new Map<string, ScoredTerm>();

	for (const { dict, isPrimary } of dictionaries) {
		const baseBonus = isPrimary ? 10 : 0;
		const bothNormalized = seedNormalized && dict.embeddings.meta.normalized;
		const terms = dict.terms;
		for (let i = 0; i < terms.length; i++) {
			const termPair = terms[i];
			const word = termPair[0];
			if (word.length < MIN_WORD_LENGTH) continue;

			const letterMask = computeLetterMask(word);
			if (letterMask === 0) continue;

			const score =
				baseBonus +
				word.length * 0.1 +
				cosineSimilarityVectors(seedVector, dict.embeddings.getVector(i), bothNormalized);

			const prev = bestByWord.get(word);
			if (!prev || score > prev.score) {
				bestByWord.set(word, { termPair, score, letterMask });
			}
		}
	}

	const byLength: ScoredTerm[][] = [];
	let maxWordLength = 0;
	for (const scoredTerm of bestByWord.values()) {
		const len = scoredTerm.termPair[0].length;
		if (len > maxWordLength) maxWordLength = len;
		let bucket = byLength[len];
		if (!bucket) {
			bucket = [];
			byLength[len] = bucket;
		}
		bucket.push(scoredTerm);
	}

	const posIndex: number[][][][] = [];
	for (let len = MIN_WORD_LENGTH; len <= maxWordLength; len++) {
		const bucket = byLength[len];
		if (!bucket) continue;
		bucket.sort((a, b) => b.score - a.score);

		const byPos: number[][][] = Array.from({ length: len }, () =>
			Array.from({ length: 26 }, () => [])
		);
		for (let i = 0; i < bucket.length; i++) {
			const word = bucket[i].termPair[0];
			for (let pos = 0; pos < len; pos++) {
				byPos[pos][word.charCodeAt(pos) - CHAR_CODE_A].push(i);
			}
		}
		posIndex[len] = byPos;
	}

	return {
		byLength,
		posIndex,
		startIndices: new Array<number>(maxWordLength + 1).fill(0),
		maxWordLength
	};
}

function insertCandidate(candidates: Candidate[], candidate: Candidate): number {
	let insertAt = candidates.length;
	while (insertAt > 0 && candidates[insertAt - 1].score < candidate.score) {
		insertAt--;
	}
	if (insertAt < NUM_CANDIDATES) {
		candidates.splice(insertAt, 0, candidate);
		if (candidates.length > NUM_CANDIDATES) {
			candidates.pop();
		}
	}
	return candidates.length >= NUM_CANDIDATES ? candidates[candidates.length - 1].score : -Infinity;
}

function pickShortestPostingList(fixedCells: FixedCell[], byPos: number[][][]): number[] | null {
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

function searchAxisSlot(
	candidates: Candidate[],
	slot: AxisSlot,
	len: number,
	direction: Direction,
	constraints: AxisConstraints,
	searchState: SeedSearchState,
	state: PuzzleState,
	minAcceptedScore: number
): number {
	const bucket = searchState.byLength[len];
	if (!bucket || bucket.length === 0) return minAcceptedScore;

	if (slot.fixedCells.length > 0) {
		const postingList = pickShortestPostingList(slot.fixedCells, searchState.posIndex[len]);
		if (!postingList || postingList.length === 0) return minAcceptedScore;

		for (let k = 0; k < postingList.length; k++) {
			const scoredTerm = bucket[postingList[k]];
			if (candidates.length >= NUM_CANDIDATES && scoredTerm.score <= minAcceptedScore) {
				break;
			}
			const word = scoredTerm.termPair[0];
			if (state.usedTerms.has(word)) continue;
			if (!matchesSlot(word, slot.startIdx, constraints)) continue;

			minAcceptedScore = insertCandidate(candidates, {
				score: scoredTerm.score,
				termPair: scoredTerm.termPair,
				direction,
				startOffset: slot.startIdx - constraints.originOffset
			});
		}
		return minAcceptedScore;
	}

	let start = searchState.startIndices[len];
	while (start < bucket.length && state.usedTerms.has(bucket[start].termPair[0])) {
		start++;
	}
	searchState.startIndices[len] = start;

	for (let i = start; i < bucket.length; i++) {
		const scoredTerm = bucket[i];
		if (candidates.length >= NUM_CANDIDATES && scoredTerm.score <= minAcceptedScore) {
			break;
		}
		if ((scoredTerm.letterMask & constraints.originMask) === 0) continue;
		const word = scoredTerm.termPair[0];
		if (state.usedTerms.has(word)) continue;
		if (!matchesSlot(word, slot.startIdx, constraints)) continue;

		minAcceptedScore = insertCandidate(candidates, {
			score: scoredTerm.score,
			termPair: scoredTerm.termPair,
			direction,
			startOffset: slot.startIdx - constraints.originOffset
		});
	}

	return minAcceptedScore;
}

function findCandidatesAtPosition(
	x: number,
	y: number,
	searchState: SeedSearchState,
	state: PuzzleState,
	validTerms: Map<string, [string, string]>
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
		position: [newX, newY],
		direction: candidate.direction
	};
}

function collectFormedCrossWords(
	entry: PuzzleEntry,
	state: PuzzleState,
	validTerms: Map<string, [string, string]>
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
		const termPair = validTerms.get(crossWord);
		if (!termPair) continue;

		crossEntries.push({
			termPair,
			position: [cx - prefix.length * perpX, cy - prefix.length * perpY],
			direction: perpDirection
		});
	}

	return crossEntries;
}

function fillPosition(
	x: number,
	y: number,
	searchState: SeedSearchState,
	state: PuzzleState,
	validTerms: Map<string, [string, string]>
): void {
	const candidates = findCandidatesAtPosition(x, y, searchState, state, validTerms);
	// Later, we will determine subcandidates. But for now, just pick the best candidate and place it
	if (candidates.length > 0) {
		const mainEntry = placeCandidate(candidates[0], x, y);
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
	searchState: SeedSearchState,
	state: PuzzleState,
	validTerms: Map<string, [string, string]>
): number {
	let dr = startRadius;
	let found = false;
	while (!found) {
		dr++;
		forEachManhattanRing(origin, dr, (x, y) => {
			if (!isPositionAvailable(state, x, y)) return;
			found = true;
			fillPosition(x, y, searchState, state, validTerms);
		});
	}
	return dr;
}

function runFillInRounds(
	seedTerms: PuzzleTerm[],
	dictionaries: TaggedDictionary[],
	state: PuzzleState,
	validTerms: Map<string, [string, string]>,
	rounds: number
): void {
	const searchStates: SeedSearchState[] = seedTerms.map((seed) =>
		buildSeedSearchState(dictionaries, seed.ref)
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
const seedTerms = selectSeedTerms(primaryDictionaries, N);
const state = placeSeedTermsInCircle(seedTerms, R);

runFillInRounds(seedTerms, taggedDictionaries, state, validTerms, FILL_IN_ROUNDS);
await writePuzzleChunks(state.entries, chunkSize, halfChunkSize, OUTPUT_DIR);
