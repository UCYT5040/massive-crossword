import { readFile } from 'node:fs/promises';
import path from 'node:path';

export interface EmbeddingMeta {
	version: number;
	sourceFile: string;
	sourceSha256: string;
	model: string;
	dimensions: number;
	dtype: 'float32';
	endianness: 'little';
	normalized: boolean;
	textFormat: string;
	totalRows: number;
	embeddedRows: number;
	complete: boolean;
}

export interface DictionaryEmbeddings {
	meta: EmbeddingMeta;
	vectors: Float32Array;
	getVector: (rowIndex: number) => Float32Array;
	cosineSimilarity: (indexA: number, indexB: number) => number;
}

export interface EmbeddingRef {
	embeddings: DictionaryEmbeddings;
	index: number;
}

export function assertCompatibleEmbeddings(a: EmbeddingMeta, b: EmbeddingMeta): void {
	if (a.model !== b.model) {
		throw new Error(
			`Incompatible embedding models: '${a.model}' (${a.sourceFile}) vs '${b.model}' (${b.sourceFile})`
		);
	}
	if (a.dimensions !== b.dimensions) {
		throw new Error(
			`Incompatible embedding dimensions: ${a.dimensions} (${a.sourceFile}) vs ${b.dimensions} (${b.sourceFile})`
		);
	}
	if (a.textFormat !== b.textFormat) {
		throw new Error(
			`Incompatible embedding text formats: '${a.textFormat}' (${a.sourceFile}) vs '${b.textFormat}' (${b.sourceFile})`
		);
	}
}

export function assertAllCompatibleEmbeddings(list: DictionaryEmbeddings[]): void {
	for (let i = 1; i < list.length; i++) {
		assertCompatibleEmbeddings(list[0].meta, list[i].meta);
	}
}

export function cosineSimilarityVectors(
	vecA: Float32Array,
	vecB: Float32Array,
	normalized = false
): number {
	if (vecA.length !== vecB.length) {
		throw new Error(`Vector dimension mismatch: ${vecA.length} vs ${vecB.length}`);
	}
	let dot = 0;
	if (normalized) {
		for (let i = 0; i < vecA.length; i++) {
			dot += vecA[i] * vecB[i];
		}
		return dot;
	}
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < vecA.length; i++) {
		const a = vecA[i];
		const b = vecB[i];
		dot += a * b;
		normA += a * a;
		normB += b * b;
	}
	const denom = Math.sqrt(normA) * Math.sqrt(normB);
	return denom === 0 ? 0 : dot / denom;
}

export function cosineSimilarityBetween(a: EmbeddingRef, b: EmbeddingRef): number {
	if (a.embeddings !== b.embeddings) {
		assertCompatibleEmbeddings(a.embeddings.meta, b.embeddings.meta);
	}
	return cosineSimilarityVectors(
		a.embeddings.getVector(a.index),
		b.embeddings.getVector(b.index),
		a.embeddings.meta.normalized && b.embeddings.meta.normalized
	);
}

function isEmbeddingMeta(value: unknown): value is EmbeddingMeta {
	if (typeof value !== 'object' || value === null) return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.version === 'number' &&
		typeof record.sourceFile === 'string' &&
		typeof record.sourceSha256 === 'string' &&
		typeof record.model === 'string' &&
		typeof record.dimensions === 'number' &&
		record.dtype === 'float32' &&
		record.endianness === 'little' &&
		typeof record.normalized === 'boolean' &&
		typeof record.textFormat === 'string' &&
		typeof record.totalRows === 'number' &&
		typeof record.embeddedRows === 'number' &&
		typeof record.complete === 'boolean'
	);
}

export async function loadDictionaryEmbeddings(
	dictionaryName: string,
	dictionariesDir = './dictionaries'
): Promise<DictionaryEmbeddings> {
	const stem = dictionaryName.endsWith('.csv') ? dictionaryName.slice(0, -4) : dictionaryName;
	const metaPath = path.join(dictionariesDir, `${stem}.embeddings.meta.json`);
	const binPath = path.join(dictionariesDir, `${stem}.embeddings.bin`);

	const [metaRaw, binBuf] = await Promise.all([readFile(metaPath, 'utf-8'), readFile(binPath)]);
	const parsed: unknown = JSON.parse(metaRaw);
	if (!isEmbeddingMeta(parsed)) {
		throw new Error(`Invalid embedding metadata in ${metaPath}`);
	}
	const meta = parsed;

	if (meta.version !== 1 || meta.dtype !== 'float32' || meta.endianness !== 'little') {
		throw new Error(`Unsupported embedding format in ${metaPath}`);
	}
	if (!meta.complete) {
		throw new Error(
			`Embeddings for '${stem}' are incomplete (${meta.embeddedRows}/${meta.totalRows} rows)`
		);
	}

	const expectedBytes = meta.totalRows * meta.dimensions * 4;
	if (binBuf.byteLength !== expectedBytes) {
		throw new Error(
			`Embedding binary size mismatch for '${stem}': expected ${expectedBytes} bytes, got ${binBuf.byteLength}`
		);
	}

	let vectors: Float32Array;
	if (binBuf.byteOffset % 4 === 0) {
		vectors = new Float32Array(binBuf.buffer, binBuf.byteOffset, meta.totalRows * meta.dimensions);
	} else {
		const aligned = new Uint8Array(binBuf);
		vectors = new Float32Array(aligned.buffer, 0, meta.totalRows * meta.dimensions);
	}

	const dims = meta.dimensions;
	const totalRows = meta.totalRows;

	function getVector(rowIndex: number): Float32Array {
		if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= totalRows) {
			throw new RangeError(`Row index ${rowIndex} out of bounds [0, ${totalRows})`);
		}
		const start = rowIndex * dims;
		return vectors.subarray(start, start + dims);
	}

	function cosineSimilarity(indexA: number, indexB: number): number {
		return cosineSimilarityVectors(getVector(indexA), getVector(indexB), meta.normalized);
	}

	return {
		meta,
		vectors,
		getVector,
		cosineSimilarity
	};
}
