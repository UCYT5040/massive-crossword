import { getServerPreviewData } from '#lib/server/cache.ts';
import { error, type RequestHandler } from '@sveltejs/kit';

export const GET: RequestHandler = async ({ url }) => {
	const chunkX = parseFloat(url.searchParams.get('chunkX') || '0');
	const chunkY = parseFloat(url.searchParams.get('chunkY') || '0');
	const cameraWidth = parseFloat(url.searchParams.get('cameraWidth') || '0');
	const cameraHeight = parseFloat(url.searchParams.get('cameraHeight') || '0');

	const data = await getServerPreviewData(chunkX, chunkY, cameraWidth, cameraHeight);

	if (!data) {
		return error(404, 'Preview data not found for the specified chunk coordinates.');
	}

	return Response.json(data);
};
