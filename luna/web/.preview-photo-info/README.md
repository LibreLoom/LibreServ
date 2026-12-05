# Photo details panel height - before and after

Screenshots of the real Luna web lightbox against the state gallery's fake
lunad (`gallery/lightbox-first`), with the details panel open on `IMG_0001.jpg`.
Reduced motion is on and the dev-only fake badge and toolbar are hidden.

Before, the action strip was a sibling of the details row, so the panel stopped
at the top of the strip. After, the strip sits under the photo, and the panel
runs from the header to the bottom of the screen. The strip no longer spans the
panel, and the panel gains 78 px of height at every desktop/tablet size.

| Viewport | Before | After |
| --- | --- | --- |
| Desktop 1440x900 (16:10) | ![Before at 1440x900](before-desktop-1440x900.png) | ![After at 1440x900](after-desktop-1440x900.png) |
| Desktop 1280x1024 (5:4) | ![Before at 1280x1024](before-desktop-1280x1024.png) | ![After at 1280x1024](after-desktop-1280x1024.png) |
| Tablet 1024x768 (4:3) | ![Before at 1024x768](before-tablet-1024x768.png) | ![After at 1024x768](after-tablet-1024x768.png) |
| Tablet 820x1180 (portrait) | ![Before at 820x1180](before-tablet-820x1180.png) | ![After at 820x1180](after-tablet-820x1180.png) |
| Phone 390x844 (portrait) | ![Before at 390x844](before-phone-390x844.png) | ![After at 390x844](after-phone-390x844.png) |

On phone widths the panel is a modal, so both states are unchanged there; it is
included to show the fix does not affect the mobile layout.

Panel bottom edge (viewport height minus the 78 px action strip before, viewport
height after):

| Viewport | Before | After |
| --- | --- | --- |
| 1440x900 | 822 px | 900 px |
| 1280x1024 | 946 px | 1024 px |
| 1024x768 | 690 px | 768 px |
| 820x1180 | 1102 px | 1180 px |
