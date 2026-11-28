<script lang="ts">
	import Crossword from '../lib/components/Crossword.svelte';

	const { data } = $props();
</script>

<Crossword chunks={[data]} />
