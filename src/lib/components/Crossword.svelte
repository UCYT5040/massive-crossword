<script lang="ts">
	import { onMount } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import type { ChunkPreview, ChunkFull } from '#lib/chunk.ts';
	import { getPreviews, getFullChunks } from '#lib/loading.ts';

	let { chunks = [], previews = [] }: { chunks?: ChunkFull[]; previews?: ChunkPreview[] } =
		$props();

	let canvas: HTMLCanvasElement;
	let ctx: CanvasRenderingContext2D | null = null;

	let fontAtlasCanvas: HTMLCanvasElement;

	let width = $state(0);
	let height = $state(0);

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

		// The canvas only paints in the browser. Load the opening window here so
		// the first zoomed-out view does not depend on a server filesystem.
		if (previews.length === 0) {
			void getPreviews(fetch, 0, 0, 3, 3).then((loaded) => {
				previews = loaded;
				requestDraw();
			});
		}

		return () => {
			window.removeEventListener('resize', resize);
		};
	});

	const MIN_ZOOM = 0.05;
	const MAX_ZOOM = 10;

	let zoom = 1;
	let position = { x: 0, y: 0 };
	let isDragging = false;
	let mousePos = { x: 0, y: 0 };

	let atlasDrawn = false;

	const ATLAS_FONT_SIZE = 16;
	const ATLAS_PADDING = 2;
	const ATLAS_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

	function tryDrawAtlas() {
		if (atlasDrawn) return;

		fontAtlasCanvas.width = ATLAS_CHARS.length * (ATLAS_FONT_SIZE + ATLAS_PADDING);
		fontAtlasCanvas.height = ATLAS_FONT_SIZE;

		const atlasCtx = fontAtlasCanvas.getContext('2d');
		if (!atlasCtx) return;

		atlasCtx.font = `${ATLAS_FONT_SIZE}px monospace`;
		atlasCtx.fillStyle = 'black';

		for (let i = 0; i < ATLAS_CHARS.length; i++) {
			const char = ATLAS_CHARS[i];
			const x = i * (ATLAS_FONT_SIZE + ATLAS_PADDING);
			atlasCtx.fillText(char, x, ATLAS_FONT_SIZE);
		}

		atlasDrawn = true;
	}

	function drawAtlasChar(char: string, x: number, y: number, cellSize: number) {
		tryDrawAtlas();

		if (!atlasDrawn || !ctx) return;

		const index = ATLAS_CHARS.indexOf(char.toUpperCase());
		if (index === -1) return;

		const sx = index * (ATLAS_FONT_SIZE + ATLAS_PADDING);
		const sy = 0;
		const sw = ATLAS_FONT_SIZE;
		const sh = ATLAS_FONT_SIZE;

		ctx.drawImage(fontAtlasCanvas, sx, sy, sw, sh, x, y, cellSize, cellSize);
	}

	const BASE_CELL_SIZE = 20;
	const MIN_CELL_SIZE = 5; // Minimum cell size to draw grid lines

	let drawRequested = false;
	const previewCache = new WeakMap<ChunkPreview, HTMLCanvasElement[]>();

	function getPreviewMipmaps(chunk: ChunkPreview): HTMLCanvasElement[] {
		const cached = previewCache.get(chunk);
		if (cached) return cached;

		const { header, preview } = chunk;
		const size = header.chunkSize;
		knownChunkSize = size; // Update known chunk size based on the first preview chunk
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
		if (previews.length >= 0 && chunks.length >= 0 && ctx) {
			requestDraw();
		}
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

		for (const chunk of chunks) {
			const { header, rows } = chunk;

			if (
				header.topLeft[0] + rows[0].length < minX ||
				header.topLeft[0] > maxX ||
				header.topLeft[1] + rows.length < minY ||
				header.topLeft[1] > maxY
			) {
				continue; // Skip drawing this chunk if it's outside the visible area
			}

			const startRow = Math.max(header.topLeft[1], minY);
			const endRow = Math.min(header.topLeft[1] + rows.length, maxY);
			const startCol = Math.max(header.topLeft[0], minX);
			const endCol = Math.min(header.topLeft[0] + rows[0].length, maxX);

			for (let row = startRow; row < endRow; row++) {
				for (let col = startCol; col < endCol; col++) {
					const cell = rows[row - header.topLeft[1]][col - header.topLeft[0]];
					const x = col * cellSize + position.x;
					const y = row * cellSize + position.y;

					ctx.fillStyle = cell === header.blockChar ? 'black' : 'white';
					ctx.fillRect(x, y, cellSize, cellSize);

					if (cell !== header.blockChar && cell !== ' ') {
						drawAtlasChar(cell, x, y, cellSize);
					}
				}
			}

			drawGridLines(startRow, endRow, startCol, endCol, cellSize);
		}
	}

	function handleWheel(event: WheelEvent) {
		event.preventDefault();
		const zoomFactor = 0.1;
		const newZoom = Math.max(
			MIN_ZOOM,
			Math.min(MAX_ZOOM, zoom - (event.deltaY * zoomFactor) / 100)
		);
		if (newZoom === zoom) return;

		const mouseX = event.clientX;
		const mouseY = event.clientY;
		const worldX = (mouseX - position.x) / zoom;
		const worldY = (mouseY - position.y) / zoom;

		position.x = mouseX - worldX * newZoom;
		position.y = mouseY - worldY * newZoom;

		zoom = newZoom;
		requestDraw();
	}

	function handleMouseDown(event: MouseEvent) {
		isDragging = true;
		mousePos = { x: event.clientX, y: event.clientY };
		requestDraw();
	}

	// These are floats
	let lastChunkX = 0;
	let lastChunkY = 0;
	let knownChunkSize = 0;

	// This does not care about zoom
	async function maybeLoadData() {
		// Get current camera position in chunk coordinates
		const cameraX = -position.x / knownChunkSize;
		const cameraY = -position.y / knownChunkSize;

		if (
			Math.floor(cameraX) !== Math.floor(lastChunkX) ||
			Math.floor(cameraY) !== Math.floor(lastChunkY)
		) {
			// Camera has moved to a new chunk, load new data
			lastChunkX = cameraX;
			lastChunkY = cameraY;

			const cameraWidth = width / knownChunkSize;
			const cameraHeight = height / knownChunkSize;

			// TODO: Pass existing chunks here to prevent reloading chunks we already have
			await Promise.all([
				getFullChunks(
					fetch,
					cameraX,
					cameraY,
					cameraWidth,
					cameraHeight,
					chunks.map((c) => c.key)
				),
				getPreviews(
					fetch,
					cameraX,
					cameraY,
					cameraWidth,
					cameraHeight,
					previews.map((preview) => preview.key)
				)
			]).then(([newChunks, newPreviews]) => {
				chunks = [...chunks, ...newChunks];
				previews = [...previews, ...newPreviews];
				requestDraw();
			});
		}
	}

	function handleMouseMove(event: MouseEvent) {
		if (isDragging) {
			const dx = event.clientX - mousePos.x;
			const dy = event.clientY - mousePos.y;
			position = { x: position.x + dx, y: position.y + dy };
			mousePos = { x: event.clientX, y: event.clientY };
			requestDraw();
		}
	}

	function handleMouseUpOrLeave() {
		isDragging = false;
		void maybeLoadData();
	}
</script>

<canvas
	id="crosswordCanvas"
	bind:this={canvas}
	onwheel={handleWheel}
	onmousedown={handleMouseDown}
	onmousemove={handleMouseMove}
	onmouseup={handleMouseUpOrLeave}
	onmouseleave={handleMouseUpOrLeave}
></canvas>

<canvas id="fontAtlasCanvas" bind:this={fontAtlasCanvas}></canvas>

<style>
	#crosswordCanvas {
		width: 100%;
		height: 100%;
	}

	#fontAtlasCanvas {
		display: none;
	}
</style>
