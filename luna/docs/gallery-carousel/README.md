# Gallery carousel animation drafts

Four single-file HTML drafts for the Luna Photos viewer carousel. Each file embeds its ten sample photos as data URIs, so it opens offline with no build step or server.

| File | Idea | What moves |
| --- | --- | --- |
| `option-a-peek.html` | Peek rail | Every photo sits on one horizontal rail with a small gap. The current photo is centered and its neighbors stay visible at both edges. Drag tracks the rail 1:1; release settles on an underdamped spatial spring. |
| `option-b-deck.html` | Depth deck | Photos sit as prints in a shallow fan. The center print is full size; neighbors recede, tilt and fade behind a page-colored veil. Dragging fans the whole deck continuously; the incoming print rises to the front as the outgoing one drops back. |
| `option-c-filmstrip.html` | Filmstrip swap | The stage holds one photo and the strip below holds every photo. A page change grows the incoming photo out of its thumbnail while the outgoing photo folds back into its slot, and the strip slides to keep the active thumbnail in view. |
| `option-d-minimal.html` | Minimal | The current single-photo stage with plain ghost left and right chevrons and square photo corners. No neighbors, strip or deck: paging is a short directional slide and soft crossfade, and a drag moves only the current photo. Closest to the viewer as it looks today. |

## Trying them

- The viewer opens on load. Close it with Escape or the Close button to see the library page, then pick any photo to replay the shared-element grow into the stage and the return trip on close.
- Drag the stage, click a visible neighbor or filmstrip thumbnail (drafts A to C), or use Left and Right to page.
- Space starts and stops the slideshow. Escape closes the details popover first, then the viewer.
- The theme button in the library header switches the Simplex Mono light and dark tokens.
- Favorite toggles. The other action-bar buttons are visual placeholders.

## Motion notes

- All four use the same Expressive-style spatial and effects springs, the pill action bar, and the `surface-primary` / `surface-secondary` token pairs from the Luna web UI. Drafts A to C round photos at 24px; draft D keeps the current square corners and ghost chevrons.
- Opening and closing animate a clone from the clicked grid thumbnail to the stage photo and back. Closing mid-animation cancels cleanly.
- `prefers-reduced-motion: reduce` skips the clone, fan and spring travel and switches pages immediately.
- The shared chrome (header, filmstrip where present, action bar, info popover, tooltips) is identical across the files so the carousel motion is the only variable.
