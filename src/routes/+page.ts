import type { Header } from '#lib/header.ts';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ fetch }) => {
	const chunk = await fetch('/chunks/chunk_0_0').then((res) => res.text());

	const [header, preview, ...rows] = chunk.split('\n');

	const headerData = JSON.parse(header) as Header;

	return {
		header: headerData,
        preview: preview,
		rows
	};
};
