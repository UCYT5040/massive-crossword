<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import {
		chunkIndexForCoord,
		getChunkKey,
		type ChunkFull,
		type ChunkPreview
	} from '#lib/chunk.ts';
	import { getClues, getFullChunks, getPreviews, getWordChunks } from '#lib/loading.ts';
	import {
		guessesFrom,
		readProgress,
		writeProgress,
		type CheckMode,
		type SavedProgress
	} from '#lib/progress.ts';
	import { bindSolvedKeys, creditSolved, pickNext } from '#lib/pick.ts';
	import { readWalk, sameStop, writeWalk, type WalkMode, type WalkStop } from '#lib/walk.ts';
	import {
		cellKey,
		clueKey,
		standardStep,
		WordIndex,
		type Direction,
		type WordEntry
	} from '#lib/words.ts';

	let { chunks = [], previews = [] }: { chunks?: ChunkFull[]; previews?: ChunkPreview[] } =
		$props();

	let canvas: HTMLCanvasElement;
	let ctx: CanvasRenderingContext2D | null = null;

	let width = $state(0);
	let height = $state(0);

	const index = new WordIndex();
	const clueCache: Record<string, Record<string, string>> = {};

	const walkModes: { id: WalkMode; label: string }[] = [
		{ id: 'standard', label: 'Standard' },
		{ id: 'personalized', label: 'Personalized' }
	];

	const checkModes: { id: CheckMode; label: string }[] = [
		{ id: 'word', label: 'Auto word' },
		{ id: 'cell', label: 'Auto cell' },
		{ id: 'off', label: 'No checks' }
	];

	const saved = readProgress();
	const pendingSolved = new SvelteSet(saved?.solved ?? []);
	const solvedNow = new SvelteSet<string>();
	bindSolvedKeys(() => {
		const keys: string[] = [];
		for (const key of pendingSolved) keys.push(key);
		for (const key of solvedNow) keys.push(key);
		return keys;
	});

	let cursor = $state<{ x: number; y: number; direction: Direction } | null>(saved?.cursor ?? null);
	let guesses = $state<Record<string, string>>(saved ? guessesFrom(saved.cells) : {});
	let wordVersion = $state(0);
	let clueTitle = $state('');
	let clueText = $state('Loading word…');
	let checkMode = $state<CheckMode>(saved?.mode ?? 'off');
	let walkMode = $state<WalkMode>(saved?.walk ?? 'standard');
	const walk = readWalk();
	let menuOpen = $state(false);
	let menuRoot = $state<HTMLDivElement | null>(null);

	let zoom = saved?.view.zoom ?? 1;
	let position = { x: saved?.view.x ?? 0, y: saved?.view.y ?? 0 };
	let isDragging = false;
	let dragMoved = false;
	let mousePos = { x: 0, y: 0 };
	let lastChunkX = 0;
	let lastChunkY = 0;
	let knownChunkSize = 0;
	let areaQueue: Promise<void> = Promise.resolve();

	const MIN_ZOOM = 0.05;
	const MAX_ZOOM = 10;
	const BASE_CELL_SIZE = 20;
	const MIN_CELL_SIZE = 5;

	if (zoom < MIN_ZOOM || zoom > MAX_ZOOM) zoom = 1;

	let saveTimer: number | undefined;
	let navEpoch = 0;
	let picking = false;

	let drawRequested = false;
	const previewCache = new WeakMap<ChunkPreview, HTMLCanvasElement[]>();

	function chunkSize(): number {
		return chunks[0]?.header.chunkSize || knownChunkSize;
	}

	function blockChar(): string {
		return chunks[0]?.header.blockChar ?? '#';
	}

	function activeWord(): WordEntry | undefined {
		if (!cursor || wordVersion < 0) return undefined;
		return index.wordAt(cursor.x, cursor.y, cursor.direction);
	}

	function cellAt(x: number, y: number): string | null {
		for (const chunk of chunks) {
			const localX = x - chunk.header.topLeft[0];
			const localY = y - chunk.header.topLeft[1];
			if (
				localY < 0 ||
				localX < 0 ||
				localY >= chunk.rows.length ||
				localX >= chunk.rows[localY].length
			) {
				continue;
			}
			return chunk.rows[localY][localX];
		}
		return null;
	}

	function isOpenCell(x: number, y: number): boolean {
		const char = cellAt(x, y);
		if (char !== null) return char !== blockChar() && char !== ' ';
		return index.wordsAt(x, y) !== undefined;
	}

	function solutionAt(x: number, y: number): string | null {
		const char = cellAt(x, y);
		if (char === null || char === blockChar() || char === ' ') return null;
		return char.toUpperCase();
	}

	function wordCell(word: WordEntry, offset: number): { x: number; y: number } {
		return word.direction === 'across'
			? { x: word.x + offset, y: word.y }
			: { x: word.x, y: word.y + offset };
	}

	function wordStatus(word: WordEntry): 'open' | 'wrong' | 'correct' {
		let correct = true;
		for (let offset = 0; offset < word.length; offset++) {
			const cell = wordCell(word, offset);
			const guess = guesses[cellKey(cell.x, cell.y)];
			const solution = solutionAt(cell.x, cell.y);
			if (!guess || !solution) return 'open';
			if (guess !== solution) correct = false;
		}
		return correct ? 'correct' : 'wrong';
	}

	function wordCheck(word: WordEntry): 'correct' | 'incorrect' | 'unknown' {
		let correct = true;
		for (let offset = 0; offset < word.length; offset++) {
			const cell = wordCell(word, offset);
			const solution = solutionAt(cell.x, cell.y);
			if (!solution) return 'unknown';
			if (guesses[cellKey(cell.x, cell.y)] !== solution) correct = false;
		}
		return correct ? 'correct' : 'incorrect';
	}

	function refreshSolvedAt(x: number, y: number, credit = false) {
		const slot = index.wordsAt(x, y);
		for (const word of [slot?.across, slot?.down]) {
			if (!word) continue;
			const key = clueKey(word);
			const state = wordCheck(word);
			if (state === 'correct') {
				const fresh = credit && !solvedNow.has(key);
				solvedNow.add(key);
				if (fresh) creditSolved(word);
			} else if (state === 'incorrect') solvedNow.delete(key);
		}
	}

	function expandSolved() {
		if (pendingSolved.size === 0) return;
		const next = { ...guesses };
		let changed = false;
		for (const key of [...pendingSolved]) {
			const word = index.wordByClue(key);
			if (!word) continue;
			const letters: { id: string; solution: string }[] = [];
			let ready = true;
			for (let offset = 0; offset < word.length; offset++) {
				const cell = wordCell(word, offset);
				const solution = solutionAt(cell.x, cell.y);
				if (!solution) {
					ready = false;
					break;
				}
				letters.push({ id: cellKey(cell.x, cell.y), solution });
			}
			if (!ready) continue;
			const conflict = letters.some((letter) => {
				const guess = next[letter.id];
				return guess !== undefined && guess !== letter.solution;
			});
			pendingSolved.delete(key);
			if (conflict) {
				refreshSolvedAt(word.x, word.y);
				continue;
			}
			for (const letter of letters) {
				if (next[letter.id] === letter.solution) continue;
				next[letter.id] = letter.solution;
				changed = true;
			}
			solvedNow.add(key);
		}
		if (changed) guesses = next;
	}

	function cellCoveredByCorrectWord(x: number, y: number): boolean {
		const slot = index.wordsAt(x, y);
		for (const word of [slot?.across, slot?.down]) {
			if (!word) continue;
			const key = clueKey(word);
			if (solvedNow.has(key) || pendingSolved.has(key)) return true;
		}
		return false;
	}

	function buildProgress(): SavedProgress {
		const solved = new SvelteSet(pendingSolved);
		for (const key of solvedNow) solved.add(key);
		const cells: [number, number, string][] = [];
		for (const [key, letter] of Object.entries(guesses)) {
			if (!/^[A-Z]$/.test(letter)) continue;
			const comma = key.indexOf(',');
			const x = Number(key.slice(0, comma));
			const y = Number(key.slice(comma + 1));
			if (!Number.isInteger(x) || !Number.isInteger(y)) continue;
			if (cellCoveredByCorrectWord(x, y)) continue;
			cells.push([x, y, letter]);
		}
		cells.sort((left, right) => left[1] - right[1] || left[0] - right[0]);
		return {
			v: 1,
			mode: checkMode,
			walk: walkMode,
			cursor,
			view: { zoom, x: position.x, y: position.y },
			solved: [...solved].sort(),
			cells
		};
	}

	function persistProgress() {
		if (typeof window === 'undefined') return;
		window.clearTimeout(saveTimer);
		saveTimer = undefined;
		writeProgress(buildProgress());
	}

	function scheduleSave() {
		if (typeof window === 'undefined') return;
		window.clearTimeout(saveTimer);
		saveTimer = window.setTimeout(persistProgress, 1000);
	}

	/** Black until checked. Blue is a correct letter and stays locked. */
	function letterTone(x: number, y: number): 'black' | 'blue' | 'red' {
		if (checkMode === 'off') return 'black';
		const guess = guesses[cellKey(x, y)];
		if (!guess) return 'black';

		if (checkMode === 'cell') {
			const solution = solutionAt(x, y);
			if (!solution) return 'black';
			return guess === solution ? 'blue' : 'red';
		}

		const slot = index.wordsAt(x, y);
		let wrong = false;
		for (const word of [slot?.across, slot?.down]) {
			if (!word) continue;
			const status = wordStatus(word);
			if (status === 'correct') return 'blue';
			if (status === 'wrong') wrong = true;
		}
		return wrong ? 'red' : 'black';
	}

	function isLocked(x: number, y: number): boolean {
		return letterTone(x, y) === 'blue';
	}

	function chooseCheckMode(mode: CheckMode) {
		checkMode = mode;
		menuOpen = false;
	}

	function chooseWalkMode(mode: WalkMode) {
		walkMode = mode;
		menuOpen = false;
	}

	function onPointerDown(event: PointerEvent) {
		if (!menuOpen || !menuRoot) return;
		const target = event.target;
		if (target instanceof Node && menuRoot.contains(target)) return;
		menuOpen = false;
	}

	function areaReady(chunkX: number, chunkY: number): boolean {
		for (let x = chunkX - 1; x <= chunkX + 1; x++) {
			for (let y = chunkY - 1; y <= chunkY + 1; y++) {
				if (!index.hasChunk(getChunkKey(x, y))) return false;
			}
		}
		return true;
	}

	function loadArea(
		cameraX: number,
		cameraY: number,
		cameraWidth: number,
		cameraHeight: number
	): Promise<void> {
		areaQueue = areaQueue.then(() => loadAreaNow(cameraX, cameraY, cameraWidth, cameraHeight));
		return areaQueue;
	}

	async function loadAreaNow(
		cameraX: number,
		cameraY: number,
		cameraWidth: number,
		cameraHeight: number
	): Promise<void> {
		const [newChunks, newPreviews, newWords] = await Promise.all([
			getFullChunks(
				fetch,
				cameraX,
				cameraY,
				cameraWidth,
				cameraHeight,
				chunks.map((chunk) => chunk.key)
			),
			getPreviews(
				fetch,
				cameraX,
				cameraY,
				cameraWidth,
				cameraHeight,
				previews.map((preview) => preview.key)
			),
			getWordChunks(fetch, cameraX, cameraY, cameraWidth, cameraHeight, index.loadedKeys())
		]);

		if (newChunks.length > 0) {
			chunks = [...chunks, ...newChunks];
			for (const key of Object.keys(guesses)) {
				const comma = key.indexOf(',');
				refreshSolvedAt(Number(key.slice(0, comma)), Number(key.slice(comma + 1)));
			}
		}
		if (newPreviews.length > 0) previews = [...previews, ...newPreviews];
		if (newWords.length > 0) {
			for (const file of newWords) {
				index.add(file.key, file.words);
				for (const word of file.words) {
					if (guesses[cellKey(word.x, word.y)]) refreshSolvedAt(word.x, word.y);
				}
			}
			wordVersion += 1;
		}
		if (!cursor) {
			const nearest = index.nearest(0, 0);
			if (nearest) {
				cursor = { x: nearest.x, y: nearest.y, direction: nearest.direction };
				ensureVisible(nearest.x, nearest.y);
			}
		}
		requestDraw();
	}

	function ensureVisible(x: number, y: number) {
		const size = chunkSize();
		const cellSize = BASE_CELL_SIZE * zoom;
		if (width > 0 && height > 0 && cellSize > 0) {
			const screenX = x * cellSize + position.x;
			const screenY = y * cellSize + position.y;
			if (
				screenX < cellSize ||
				screenY < cellSize ||
				screenX > width - cellSize * 2 ||
				screenY > height - cellSize * 2
			) {
				position = {
					x: width / 2 - (x + 0.5) * cellSize,
					y: height / 2 - (y + 0.5) * cellSize
				};
			}
		}
		if (!size) return;
		const chunkX = chunkIndexForCoord(x, size);
		const chunkY = chunkIndexForCoord(y, size);
		if (!areaReady(chunkX, chunkY)) void loadArea(chunkX, chunkY, 1, 1);
		requestDraw();
	}

	function selectCell(x: number, y: number) {
		navEpoch++;
		if (!isOpenCell(x, y)) return;
		const slot = index.wordsAt(x, y);
		let direction: Direction = cursor?.direction ?? 'across';
		if (cursor && cursor.x === x && cursor.y === y) {
			direction = direction === 'across' ? 'down' : 'across';
		}
		if (slot) {
			if (direction === 'across' && !slot.across) direction = 'down';
			if (direction === 'down' && !slot.down) direction = 'across';
		}
		cursor = { x, y, direction };
		ensureVisible(x, y);
	}

	function moveCursor(stepX: number, stepY: number) {
		navEpoch++;
		if (!cursor) return;
		const x = cursor.x + stepX;
		const y = cursor.y + stepY;
		if (!isOpenCell(x, y)) return;
		cursor = { x, y, direction: stepX !== 0 ? 'across' : 'down' };
		ensureVisible(x, y);
	}

	function goToStop(stop: WalkStop) {
		cursor = { x: stop.x, y: stop.y, direction: stop.direction };
		ensureVisible(stop.x, stop.y);
	}

	/**
	 * Keep the word on screen in this session's list, then move.
	 * Next in the middle of the list returns to the word already chosen.
	 * A new word is chosen from the topic buckets, preferring the primary dictionary.
	 */
	function adoptStop(here: WalkStop) {
		if (walk.words.length === 0) {
			walk.words.push(here);
			walk.index = 0;
			return;
		}
		if (sameStop(walk.words[walk.index], here)) return;
		for (let i = walk.words.length - 1; i >= 0; i--) {
			if (!sameStop(walk.words[i], here)) continue;
			walk.index = i;
			return;
		}
		walk.words.splice(walk.index + 1, 0, here);
		walk.index += 1;
	}

	async function stepPersonalized(word: WordEntry, delta: -1 | 1, epoch: number) {
		if (picking) return;
		adoptStop({ x: word.x, y: word.y, direction: word.direction });

		if (delta < 0) {
			if (walk.index > 0) walk.index -= 1;
		} else if (walk.index < walk.words.length - 1) {
			walk.index += 1;
		} else {
			picking = true;
			try {
				const solved: string[] = [];
				for (const key of pendingSolved) solved.push(key);
				for (const key of solvedNow) solved.push(key);
				const picked = await pickNext({
					current: word,
					solved,
					blocked: (x, y, direction) =>
						walk.words.some((stop) => sameStop(stop, { x, y, direction }))
				});
				if (epoch !== navEpoch) return;
				const next = picked ?? standardStep(word, 1);
				const stop: WalkStop = { x: next.x, y: next.y, direction: next.direction };
				if (!sameStop(walk.words[walk.index], stop)) {
					walk.words.push(stop);
					walk.index = walk.words.length - 1;
				}
			} finally {
				picking = false;
			}
		}

		if (epoch !== navEpoch) return;
		writeWalk(walk);
		goToStop(walk.words[walk.index]);
	}

	function stepWord(delta: -1 | 1) {
		const word = activeWord();
		if (!word) return;
		if (walkMode === 'personalized') {
			if (picking) return;
			navEpoch++;
			void stepPersonalized(word, delta, navEpoch);
			return;
		}
		navEpoch++;
		const next = standardStep(word, delta);
		goToStop(next);
	}

	function typeLetter(letter: string) {
		const word = activeWord();
		if (!cursor || !word) return;
		let offset = cursor.direction === 'across' ? cursor.x - word.x : cursor.y - word.y;
		while (offset < word.length) {
			const cell = wordCell(word, offset);
			if (!isLocked(cell.x, cell.y)) break;
			offset++;
		}
		if (offset >= word.length) return;

		const cell = wordCell(word, offset);
		guesses = { ...guesses, [cellKey(cell.x, cell.y)]: letter };
		refreshSolvedAt(cell.x, cell.y, true);
		if (offset + 1 >= word.length) {
			cursor = { x: cell.x, y: cell.y, direction: cursor.direction };
			ensureVisible(cell.x, cell.y);
			return;
		}
		const next = wordCell(word, offset + 1);
		cursor = { x: next.x, y: next.y, direction: cursor.direction };
		ensureVisible(next.x, next.y);
	}

	function erase() {
		if (!cursor) return;
		const key = cellKey(cursor.x, cursor.y);
		if (guesses[key] && !isLocked(cursor.x, cursor.y)) {
			const next = { ...guesses };
			delete next[key];
			guesses = next;
			refreshSolvedAt(cursor.x, cursor.y);
			requestDraw();
			return;
		}
		const word = activeWord();
		if (!word) return;
		const offset = cursor.direction === 'across' ? cursor.x - word.x : cursor.y - word.y;
		if (offset <= 0) return;
		const previous = wordCell(word, offset - 1);
		if (!isLocked(previous.x, previous.y)) {
			const next = { ...guesses };
			delete next[cellKey(previous.x, previous.y)];
			guesses = next;
			refreshSolvedAt(previous.x, previous.y);
		}
		cursor = { x: previous.x, y: previous.y, direction: cursor.direction };
		ensureVisible(previous.x, previous.y);
	}

	function handleKey(event: KeyboardEvent) {
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		if (event.key === 'Escape') {
			menuOpen = false;
			return;
		}
		if (event.key === 'ArrowLeft') {
			event.preventDefault();
			moveCursor(-1, 0);
		} else if (event.key === 'ArrowRight') {
			event.preventDefault();
			moveCursor(1, 0);
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			moveCursor(0, -1);
		} else if (event.key === 'ArrowDown') {
			event.preventDefault();
			moveCursor(0, 1);
		} else if (event.key === 'PageDown') {
			event.preventDefault();
			stepWord(1);
		} else if (event.key === 'PageUp') {
			event.preventDefault();
			stepWord(-1);
		} else if (event.key === 'Backspace') {
			event.preventDefault();
			erase();
		} else if (/^[a-zA-Z]$/.test(event.key)) {
			event.preventDefault();
			typeLetter(event.key.toUpperCase());
		}
	}

	function resize() {
		width = canvas.clientWidth;
		height = canvas.clientHeight;
		const dpr = window.devicePixelRatio || 1;
		canvas.width = Math.floor(width * dpr);
		canvas.height = Math.floor(height * dpr);
		ctx?.scale(dpr, dpr);
		requestDraw();
	}

	onMount(() => {
		ctx = canvas.getContext('2d');
		resize();
		window.addEventListener('resize', resize);
		window.addEventListener('keydown', handleKey);
		window.addEventListener('pagehide', persistProgress);
		void loadArea(0, 0, 3, 3).then(() => {
			if (!cursor) return;
			const size = chunkSize();
			if (!size) return;
			const chunkX = chunkIndexForCoord(cursor.x, size);
			const chunkY = chunkIndexForCoord(cursor.y, size);
			if (!areaReady(chunkX, chunkY)) void loadArea(chunkX, chunkY, 1, 1);
		});
		return () => {
			window.removeEventListener('resize', resize);
			window.removeEventListener('keydown', handleKey);
			window.removeEventListener('pagehide', persistProgress);
			window.clearTimeout(saveTimer);
			persistProgress();
		};
	});

	$effect(() => {
		const word = activeWord();
		if (!word) {
			clueTitle = '';
			clueText = 'Loading word…';
			return;
		}

		clueTitle = `${word.number} ${word.direction === 'across' ? 'Across' : 'Down'}`;
		const size = chunkSize();
		if (!size) {
			clueText = 'Loading clue…';
			return;
		}

		const chunkX = chunkIndexForCoord(word.x, size);
		const chunkY = chunkIndexForCoord(word.y, size);
		const key = getChunkKey(chunkX, chunkY);
		const cached = clueCache[key];
		if (cached) {
			clueText = cached[clueKey(word)] ?? 'No clue.';
			return;
		}

		clueText = 'Loading clue…';
		let cancelled = false;
		void getClues(fetch, chunkX, chunkY).then((file) => {
			if (cancelled) return;
			clueCache[key] = file;
			clueText = file[clueKey(word)] ?? 'No clue.';
		});
		return () => {
			cancelled = true;
		};
	});

	function getPreviewMipmaps(chunk: ChunkPreview): HTMLCanvasElement[] {
		const cached = previewCache.get(chunk);
		if (cached) return cached;

		const { header, preview } = chunk;
		const size = header.chunkSize;
		knownChunkSize = size;
		const base = document.createElement('canvas');
		base.width = size;
		base.height = size;

		const baseCtx = base.getContext('2d');
		if (baseCtx) {
			const img = baseCtx.createImageData(size, size);
			const data = img.data;
			const totalPixels = size * size;
			let pixel = 0;
			let i = 0;

			while (i < preview.length && pixel < totalPixels) {
				const isBlock = preview[i++] === header.blockChar;
				let count = 0;
				while (i < preview.length) {
					const code = preview.charCodeAt(i);
					if (code < 48 || code > 57) break;
					count = count * 10 + (code - 48);
					i++;
				}
				if (count === 0) count = 1;

				const color = isBlock ? 0 : 255;
				const end = Math.min(pixel + count, totalPixels);
				for (; pixel < end; pixel++) {
					const offset = pixel * 4;
					data[offset] = color;
					data[offset + 1] = color;
					data[offset + 2] = color;
					data[offset + 3] = 255;
				}
			}

			baseCtx.putImageData(img, 0, 0);
		}

		const mipmaps: HTMLCanvasElement[] = [base];
		let prev = base;
		while (prev.width > 1 || prev.height > 1) {
			const nextW = Math.max(1, Math.floor(prev.width / 2));
			const nextH = Math.max(1, Math.floor(prev.height / 2));
			const next = document.createElement('canvas');
			next.width = nextW;
			next.height = nextH;
			const nextCtx = next.getContext('2d');
			if (!nextCtx) break;
			nextCtx.drawImage(prev, 0, 0, nextW, nextH);
			mipmaps.push(next);
			prev = next;
		}

		previewCache.set(chunk, mipmaps);
		return mipmaps;
	}

	function requestDraw() {
		if (!drawRequested) {
			drawRequested = true;
			requestAnimationFrame(() => {
				draw();
				drawRequested = false;
			});
		}
	}

	$effect(() => {
		const mark =
			wordVersion +
			previews.length +
			chunks.length +
			(cursor?.x ?? 0) +
			(cursor?.y ?? 0) +
			(cursor ? cursor.direction.length : 0) +
			(guesses ? 1 : 0) +
			(checkMode === 'word' ? 1 : checkMode === 'cell' ? 2 : 3);
		if (ctx && Number.isFinite(mark)) requestDraw();
	});

	$effect(() => {
		const ready = wordVersion + chunks.length;
		if (ready < 0) return;
		untrack(() => expandSolved());
	});

	$effect(() => {
		const mark =
			wordVersion +
			(cursor?.x ?? 0) +
			(cursor?.y ?? 0) +
			(cursor ? cursor.direction.length : 0) +
			(guesses ? 1 : 0) +
			(checkMode === 'word' ? 1 : checkMode === 'cell' ? 2 : 3) +
			(walkMode === 'personalized' ? 4 : 0);
		if (Number.isFinite(mark)) scheduleSave();
	});

	function drawGridLines(
		startRow: number,
		endRow: number,
		startCol: number,
		endCol: number,
		cellSize: number
	) {
		if (!ctx || cellSize < MIN_CELL_SIZE || startRow >= endRow || startCol >= endCol) return;

		const gridLeft = Math.max(0, startCol * cellSize + position.x);
		const gridRight = Math.min(width, endCol * cellSize + position.x);
		const gridTop = Math.max(0, startRow * cellSize + position.y);
		const gridBottom = Math.min(height, endRow * cellSize + position.y);

		ctx.beginPath();
		for (let row = startRow; row <= endRow; row++) {
			const y = row * cellSize + position.y;
			ctx.moveTo(gridLeft, y);
			ctx.lineTo(gridRight, y);
		}
		for (let col = startCol; col <= endCol; col++) {
			const x = col * cellSize + position.x;
			ctx.moveTo(x, gridTop);
			ctx.lineTo(x, gridBottom);
		}
		ctx.stroke();
	}

	function drawPreviewChunk(
		previewChunk: ChunkPreview,
		cellSize: number,
		minX: number,
		maxX: number,
		minY: number,
		maxY: number
	) {
		if (!ctx) return;

		const { header } = previewChunk;
		const size = header.chunkSize;
		const chunkLeft = header.topLeft[0];
		const chunkTop = header.topLeft[1];

		if (chunkLeft + size < minX || chunkLeft > maxX || chunkTop + size < minY || chunkTop > maxY) {
			return;
		}

		const mipmaps = getPreviewMipmaps(previewChunk);

		if (cellSize < MIN_CELL_SIZE) {
			const level =
				cellSize >= 1 ? 0 : Math.min(mipmaps.length - 1, Math.floor(-Math.log2(cellSize)));
			const mip = mipmaps[level];
			const x = Math.round(chunkLeft * cellSize + position.x);
			const y = Math.round(chunkTop * cellSize + position.y);
			const drawSize = Math.round(size * cellSize);
			ctx.save();
			ctx.imageSmoothingEnabled = cellSize < 1;
			ctx.drawImage(mip, x, y, drawSize, drawSize);
			ctx.restore();
			return;
		}

		const x = chunkLeft * cellSize + position.x;
		const y = chunkTop * cellSize + position.y;
		const drawSize = size * cellSize;
		ctx.save();
		ctx.imageSmoothingEnabled = false;
		ctx.drawImage(mipmaps[0], x, y, drawSize, drawSize);
		ctx.restore();

		const startRow = Math.max(chunkTop, minY);
		const endRow = Math.min(chunkTop + size, maxY);
		const startCol = Math.max(chunkLeft, minX);
		const endCol = Math.min(chunkLeft + size, maxX);
		drawGridLines(startRow, endRow, startCol, endCol, cellSize);
	}

	function visibleChunkBounds(
		chunk: ChunkFull,
		minX: number,
		minY: number,
		maxX: number,
		maxY: number
	) {
		const { header, rows } = chunk;
		if (
			header.topLeft[0] + rows[0].length < minX ||
			header.topLeft[0] > maxX ||
			header.topLeft[1] + rows.length < minY ||
			header.topLeft[1] > maxY
		) {
			return null;
		}
		return {
			startRow: Math.max(header.topLeft[1], minY),
			endRow: Math.min(header.topLeft[1] + rows.length, maxY),
			startCol: Math.max(header.topLeft[0], minX),
			endCol: Math.min(header.topLeft[0] + rows[0].length, maxX)
		};
	}

	function draw() {
		if (!ctx) return;

		ctx.clearRect(0, 0, width, height);
		ctx.strokeStyle = '#444';

		const cellSize = BASE_CELL_SIZE * zoom;
		const minX = Math.floor(-position.x / cellSize);
		const minY = Math.floor(-position.y / cellSize);
		const maxX = Math.ceil((width - position.x) / cellSize);
		const maxY = Math.ceil((height - position.y) / cellSize);

		if (cellSize < MIN_CELL_SIZE) {
			for (const previewChunk of previews) {
				drawPreviewChunk(previewChunk, cellSize, minX, maxX, minY, maxY);
			}
			return;
		}

		const fullChunkKeys = new SvelteSet<string>();
		for (const chunk of chunks) {
			fullChunkKeys.add(`${chunk.header.topLeft[0]}_${chunk.header.topLeft[1]}`);
		}

		for (const previewChunk of previews) {
			const [left, top] = previewChunk.header.topLeft;
			if (fullChunkKeys.has(`${left}_${top}`)) continue;
			drawPreviewChunk(previewChunk, cellSize, minX, maxX, minY, maxY);
		}

		const filled = blockChar();
		for (const chunk of chunks) {
			const bounds = visibleChunkBounds(chunk, minX, minY, maxX, maxY);
			if (!bounds) continue;
			const { header, rows } = chunk;
			for (let row = bounds.startRow; row < bounds.endRow; row++) {
				for (let col = bounds.startCol; col < bounds.endCol; col++) {
					const cell = rows[row - header.topLeft[1]][col - header.topLeft[0]];
					ctx.fillStyle = cell === filled ? 'black' : 'white';
					ctx.fillRect(
						col * cellSize + position.x,
						row * cellSize + position.y,
						cellSize,
						cellSize
					);
				}
			}
		}

		const word = cursor ? index.wordAt(cursor.x, cursor.y, cursor.direction) : undefined;
		if (word) {
			ctx.fillStyle = '#c5daf8';
			const stepX = word.direction === 'across' ? 1 : 0;
			const stepY = word.direction === 'down' ? 1 : 0;
			for (let i = 0; i < word.length; i++) {
				const col = word.x + stepX * i;
				const row = word.y + stepY * i;
				ctx.fillRect(col * cellSize + position.x, row * cellSize + position.y, cellSize, cellSize);
			}
		}
		if (cursor) {
			ctx.fillStyle = '#f6d365';
			ctx.fillRect(
				cursor.x * cellSize + position.x,
				cursor.y * cellSize + position.y,
				cellSize,
				cellSize
			);
		}

		for (const chunk of chunks) {
			const bounds = visibleChunkBounds(chunk, minX, minY, maxX, maxY);
			if (!bounds) continue;
			drawGridLines(bounds.startRow, bounds.endRow, bounds.startCol, bounds.endCol, cellSize);
		}

		drawLettersAndNumbers(minX, minY, maxX, maxY, cellSize);
	}

	function drawLettersAndNumbers(
		minX: number,
		minY: number,
		maxX: number,
		maxY: number,
		cellSize: number
	) {
		if (!ctx) return;

		const dpr = window.devicePixelRatio || 1;
		const snap = (value: number) => Math.round(value * dpr) / dpr;
		const showNumbers = cellSize >= 16;
		// Same size and baseline in every cell. A clue number must not shrink the letter.
		const letterSize = Math.max(1, Math.floor(cellSize * 0.58));
		const letterY = cellSize * 0.58;

		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		ctx.font = `700 ${letterSize}px system-ui, sans-serif`;

		for (let row = minY; row < maxY; row++) {
			for (let col = minX; col < maxX; col++) {
				const guess = guesses[cellKey(col, row)];
				if (!guess) continue;
				const tone = letterTone(col, row);
				ctx.fillStyle = tone === 'blue' ? '#1d4ed8' : tone === 'red' ? '#dc2626' : '#111';
				ctx.fillText(
					guess,
					snap(col * cellSize + position.x + cellSize / 2),
					snap(row * cellSize + position.y + letterY)
				);
			}
		}

		if (!showNumbers) return;

		ctx.fillStyle = '#333';
		ctx.textAlign = 'left';
		ctx.textBaseline = 'top';

		for (let row = minY; row < maxY; row++) {
			for (let col = minX; col < maxX; col++) {
				const slot = index.wordsAt(col, row);
				const numbered =
					slot?.across && slot.across.x === col && slot.across.y === row
						? slot.across
						: slot?.down && slot.down.x === col && slot.down.y === row
							? slot.down
							: undefined;
				if (!numbered) continue;

				const label = String(numbered.number);
				const numberSize = Math.floor(
					Math.min(cellSize * 0.24, (cellSize - 2) / (label.length * 0.62))
				);
				if (numberSize < 6) continue;

				ctx.font = `${numberSize}px sans-serif`;
				ctx.fillText(
					label,
					snap(col * cellSize + position.x + 1),
					snap(row * cellSize + position.y + 1)
				);
			}
		}
	}

	function canvasPoint(event: { clientX: number; clientY: number }) {
		const rect = canvas.getBoundingClientRect();
		return { x: event.clientX - rect.left, y: event.clientY - rect.top };
	}

	function handleWheel(event: WheelEvent) {
		event.preventDefault();
		const zoomFactor = 0.1;
		const newZoom = Math.max(
			MIN_ZOOM,
			Math.min(MAX_ZOOM, zoom - (event.deltaY * zoomFactor) / 100)
		);
		if (newZoom === zoom) return;

		const { x: mouseX, y: mouseY } = canvasPoint(event);
		const worldX = (mouseX - position.x) / zoom;
		const worldY = (mouseY - position.y) / zoom;
		position = { x: mouseX - worldX * newZoom, y: mouseY - worldY * newZoom };
		zoom = newZoom;
		requestDraw();
		scheduleSave();
	}

	function handleMouseDown(event: MouseEvent) {
		isDragging = true;
		dragMoved = false;
		mousePos = { x: event.clientX, y: event.clientY };
	}

	async function maybeLoadData() {
		const size = chunkSize();
		if (!size) return;
		const cameraX = -position.x / size;
		const cameraY = -position.y / size;

		if (
			Math.floor(cameraX) === Math.floor(lastChunkX) &&
			Math.floor(cameraY) === Math.floor(lastChunkY)
		) {
			return;
		}

		lastChunkX = cameraX;
		lastChunkY = cameraY;
		await loadArea(cameraX, cameraY, width / size, height / size);
	}

	function handleMouseMove(event: MouseEvent) {
		if (!isDragging) return;
		const dx = event.clientX - mousePos.x;
		const dy = event.clientY - mousePos.y;
		if (!dragMoved && dx * dx + dy * dy < 16) return;
		dragMoved = true;
		position = { x: position.x + dx, y: position.y + dy };
		mousePos = { x: event.clientX, y: event.clientY };
		requestDraw();
	}

	function handleMouseUp(event: MouseEvent) {
		const wasDrag = dragMoved;
		isDragging = false;
		if (!wasDrag) {
			const { x: mouseX, y: mouseY } = canvasPoint(event);
			const cellSize = BASE_CELL_SIZE * zoom;
			if (cellSize > 0) {
				selectCell(
					Math.floor((mouseX - position.x) / cellSize),
					Math.floor((mouseY - position.y) / cellSize)
				);
			}
		}
		void maybeLoadData();
		scheduleSave();
	}
</script>

<div class="shell">
	<canvas
		id="crosswordCanvas"
		bind:this={canvas}
		onwheel={handleWheel}
		onmousedown={handleMouseDown}
		onmousemove={handleMouseMove}
		onmouseup={handleMouseUp}
		onmouseleave={() => {
			if (!isDragging) return;
			isDragging = false;
			void maybeLoadData();
		}}
	></canvas>

	<div class="cluebar">
		<button type="button" onclick={() => stepWord(-1)}>Prev</button>
		<p>
			{#if clueTitle}
				<strong>{clueTitle}</strong>
				{clueText}
			{:else}
				{clueText}
			{/if}
		</p>
		<button type="button" onclick={() => stepWord(1)}>Next</button>
		<div class="menu" bind:this={menuRoot}>
			<button
				type="button"
				aria-label="Options"
				aria-haspopup="menu"
				aria-expanded={menuOpen}
				onclick={() => (menuOpen = !menuOpen)}
			>
				…
			</button>
			{#if menuOpen}
				<div class="menu-panel" role="menu">
					{#each walkModes as mode (mode.id)}
						<button
							type="button"
							role="menuitemradio"
							aria-checked={walkMode === mode.id}
							class:selected={walkMode === mode.id}
							onclick={() => chooseWalkMode(mode.id)}
						>
							{mode.label}
						</button>
					{/each}
					<div class="menu-divider" role="separator"></div>
					{#each checkModes as mode (mode.id)}
						<button
							type="button"
							role="menuitemradio"
							aria-checked={checkMode === mode.id}
							class:selected={checkMode === mode.id}
							onclick={() => chooseCheckMode(mode.id)}
						>
							{mode.label}
						</button>
					{/each}
				</div>
			{/if}
		</div>
	</div>
</div>

<svelte:window onpointerdown={onPointerDown} />

<style>
	.shell {
		display: flex;
		flex-direction: column;
		height: 100%;
		background: #c8c8c8;
		user-select: none;
	}

	.cluebar {
		display: flex;
		gap: 12px;
		align-items: center;
		padding: 8px 12px;
		background: #000;
		color: #fff;
		font:
			16px/1.35 system-ui,
			sans-serif;
	}

	.cluebar p {
		flex: 1;
		margin: 0;
		min-width: 0;
	}

	.cluebar button {
		background: none;
		border: none;
		color: inherit;
		font: inherit;
		padding: 6px 12px;
		cursor: pointer;
	}

	.menu {
		position: relative;
	}

	.menu-panel {
		position: absolute;
		right: 0;
		bottom: calc(100% + 8px);
		z-index: 2;
		display: flex;
		flex-direction: column;
		min-width: 160px;
		padding: 4px 0;
		background: #000;
		border: 1px solid #444;
	}

	.menu-divider {
		height: 1px;
		margin: 4px 0;
		background: #444;
	}

	.menu-panel button {
		text-align: left;
		white-space: nowrap;
	}

	.menu-panel button::before {
		content: '';
		display: inline-block;
		width: 1.25em;
	}

	.menu-panel button.selected {
		color: #f6d365;
	}

	.menu-panel button.selected::before {
		content: '✓';
	}

	#crosswordCanvas {
		flex: 1;
		width: 100%;
		min-height: 0;
	}
</style>
