<script lang="ts">
	import Crossword from '../lib/components/Crossword.svelte';
	import type { PageProps } from './$types';

	const { data }: PageProps = $props();
</script>

<Crossword chunks={data.chunks} previews={data.preview} />
