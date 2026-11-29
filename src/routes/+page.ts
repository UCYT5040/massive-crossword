import { getFullChunks } from '#lib/loading.ts';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ fetch, data }) => {
	const chunks = await getFullChunks(fetch, 0, 0, 3, 3);
	return {
		...data,
		chunks
	};
};
