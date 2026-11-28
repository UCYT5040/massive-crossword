import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { type DictionaryEmbeddings, loadDictionaryEmbeddings } from './embeddings';
import { parse } from 'csv-parse/sync';

export interface Dictionary {
	terms: [string, string][];
	embeddings: DictionaryEmbeddings;
}

export async function loadDictionary(
	dictionaryName: string,
	dictionariesDir = './dictionaries'
): Promise<Dictionary> {
	const stem = dictionaryName.endsWith('.csv') ? dictionaryName.slice(0, -4) : dictionaryName;
	const csvPath = path.join(dictionariesDir, `${stem}.csv`);

	const [csvRaw, embeddings] = await Promise.all([
		readFile(csvPath, 'utf-8'),
		loadDictionaryEmbeddings(dictionaryName, dictionariesDir)
	]);

	const records = parse(csvRaw, {
		skip_empty_lines: true
	});

	const terms: [string, string][] = records.map((record) => [record[0], record[1]]);

	return {
		terms,
		embeddings
	};
}
