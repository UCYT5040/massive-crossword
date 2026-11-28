<script lang="ts">
	import { onMount } from 'svelte';
	import type { Chunk } from '../chunk';

	let { chunks }: { chunks: Chunk[] } = $props();

	let canvas: HTMLCanvasElement;
	let ctx: CanvasRenderingContext2D | null = null;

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
		return () => {
			window.removeEventListener('resize', resize);
		};
	});

	let zoom = 1;
	let position = { x: 0, y: 0 };
	let isDragging = false;
	let mousePos = { x: 0, y: 0 };

	const BASE_CELL_SIZE = 20;

	let drawRequested = false;

	function requestDraw() {
		if (!drawRequested) {
			drawRequested = true;
			requestAnimationFrame(() => {
				draw();
				drawRequested = false;
			});
		}
	}

	function draw() {
		if (!ctx) return;

		ctx.strokeStyle = '#444';

		const cellSize = BASE_CELL_SIZE * zoom;

		const minX = Math.floor(-position.x / cellSize);
		const minY = Math.floor(-position.y / cellSize);
		const maxX = Math.ceil((width - position.x) / cellSize);
		const maxY = Math.ceil((height - position.y) / cellSize);

		const MIN_CELL_SIZE_FOR_GRID_LINES = 5; // Minimum cell size to draw grid lines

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

			for (let row = header.topLeft[1]; row < header.topLeft[1] + rows.length; row++) {
				if (row < minY || row > maxY) continue; // Skip rows outside the visible area

				// Draw grid lines
				if (cellSize >= MIN_CELL_SIZE_FOR_GRID_LINES) {
					const y = row * cellSize + position.y;
					ctx.beginPath();
					ctx.moveTo(position.x, y);
					ctx.lineTo(width, y);
					ctx.stroke();
				}

				for (let col = header.topLeft[0]; col < header.topLeft[0] + rows[0].length; col++) {
					if (col < minX || col > maxX) continue; // Skip columns outside the visible area

					const cell = rows[row - header.topLeft[1]][col - header.topLeft[0]];
					const x = col * cellSize + position.x;
					const y = row * cellSize + position.y;

					ctx.fillStyle = cell === header.blockChar ? 'black' : 'white';
					ctx.fillRect(x, y, cellSize, cellSize);
				}
			}

			// Draw vertical grid lines
			if (cellSize >= MIN_CELL_SIZE_FOR_GRID_LINES) {
				for (let col = header.topLeft[0]; col < header.topLeft[0] + rows[0].length; col++) {
					if (col < minX || col > maxX) continue; // Skip columns outside the visible area
					const x = col * cellSize + position.x;
					ctx.beginPath();
					ctx.moveTo(x, position.y);
					ctx.lineTo(x, height);
					ctx.stroke();
				}
			}
		}
	}

	function handleWheel(event: WheelEvent) {
		event.preventDefault();
		const zoomFactor = 0.1;
		const newZoom = Math.max(0.1, zoom - (event.deltaY * zoomFactor) / 100);
		zoom = newZoom;
		requestDraw();
	}

	function handleMouseDown(event: MouseEvent) {
		isDragging = true;
		mousePos = { x: event.clientX, y: event.clientY };
		requestDraw();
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
	}
</script>

<canvas
	bind:this={canvas}
	onwheel={handleWheel}
	onmousedown={handleMouseDown}
	onmousemove={handleMouseMove}
	onmouseup={handleMouseUpOrLeave}
	onmouseleave={handleMouseUpOrLeave}
></canvas>

<style>
	canvas {
		width: 100%;
		height: 100%;
	}
</style>
