import { getServerPreviewData } from '#lib/server/cache.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
	const preview = await getServerPreviewData(0, 0, 3, 3);

	return { preview };
};
