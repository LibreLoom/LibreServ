# Photo loading indicator drafts

Four options for the thumbnail loading indicator in the photo carousel. The
indicator appears only after the current pane has stayed on its thumbnail for
250 ms; moving to another photo resets the timer so quick swipes never flash
a loader.

Open `options.html` directly in a browser. It includes a small live carousel
that simulates the 250 ms dwell and a 1.8 s load, plus a quick-load test that
resolves before the dwell so no indicator appears.

| Option | Idea |
| --- | --- |
| A. Corner arc | A small pill with a thin rotating arc in the bottom-right corner. |
| B. Edge trace | A short stroke travels around the thumbnail's rounded edge. |
| C. Soft sheen | A low-opacity light band sweeps across a slightly dimmed thumbnail. |
| D. Bottom dots | Three small dots breathe in a pill near the bottom edge. |
| E. Perimeter line | One continuous rounded border around the photo, with a small gap traveling around the edge. |
| F. Perimeter spinner | A faint full border with one dark section traveling around the photo like a spinner. |
