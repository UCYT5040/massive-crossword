# Massive Crossword

This is a crossword generator that can create a massive crossword puzzle.

Terms are vector embedded so that similar terms are placed near each other in the crossword.

## Current Limitations

1. Generation is slow.
2. Clues from `dictionary2` are very low quality: I will work to generate better clues in the future. The player sees the first listed definition.
3. Generation can cause weird patterns (based on how the algorithm works).
4. Personalized mode does not work on the Vercel deployment. This is simply a limitation with using a serverless environment, so there's not really much I can do about it.

This project is a work in progress.

I do also plan implementing multiplayer/co-op solving in the future (because the puzzle is far too large for a single person to solve, LOL).

## Generation

First, dictionaries are processed:

- `dictionary1`, the primary dictionary, is already ready to use.
- `dictionary2` is processed through `npm run process-dictionaries`.

You then need to vector embed the dictionaries using `npm run embed-dictionaries`.

Embedding is slow. I recommend using a GPU. I personally used Google Colab: a `sync-drive` script is provided for easy syncing of the dictionaries to Google Drive.

After embedding, you can generate a crossword using `npm run generate-crossword`. This will create a crossword in the `crosswords` directory. Again, this is slow, although this step runs on the CPU. I found this only takes ~5GB of RAM and took ~15 minutes to generate a 1111 step crossword on Colab's CPU runtime.

## Serving

Once generation is complete, this is just a SvelteKit app. You can run it with `npm run dev`. The crossword is served at `http://localhost:5173/`.

Zoomed-out previews are the first two lines of each chunk (the header and a run-length-encoded grid). `npm run dev`, `npm run build`, and `npm run generate` copy those lines into `static/previews`. The browser requests each preview as its own static file. That works on serverless hosts, which serve `static/` from a CDN and do not put those files on the function filesystem.

The same commands build `static/words`. Each chunk file lists the words that start there (number, position, length, and the previous and next word). Clues are resolved from the dictionaries at that time and stored beside the geometry. Those clue files are checked in. A build whose dictionary checkout is still a Git LFS pointer keeps those files. While you play, the browser fetches the clue file for the chunk you are on. The dictionary itself is not sent to the browser or to the serverless function.

## AI Disclaimer

I made use of quite a bit of AI to create this project:

- I usually have inline completions enabled
- The original crossword generation algorithm was written by me
- Later iterations (primarily performance improvements) were written by an LLM
- The middle portion of the application was partially written by myself and partially written by an LLM (e.g., I wrote the base Crossword component, but had an LLM implement a few updates to it)
- The final touches (the interface, checking, etc.) were fully LLM.

In the end, I would not consider this to be a "slop" project: in fact, I think the generation shortcomings are more due to my poor algorithm design than LLM use.
