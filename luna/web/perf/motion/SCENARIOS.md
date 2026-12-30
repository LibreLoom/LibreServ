# Scenarios for the animation pass

Generated from `src/dev/scenarios/*.scenarios.js`. Start a case with the
`url` listed (the harness appends `__mock=<id>`), then drive it.

| Area | Scenario id | Start at | What it is |
|---|---|---|---|
| 404 | `notfound/phone` | `/nope` | 404 on a phone, dark |
| 404 | `notfound/signed-in` | `/no/such/page` | Page that doesn't exist |
| 404 | `notfound/signed-out` | `/no/such/page` | Unknown address while signed out |
| Dashboard | `dashboard/albums-many` | `/` | Shared albums: none, then many |
| Dashboard | `dashboard/backup-failed` | `/` | Needs you: backup failed |
| Dashboard | `dashboard/backup-stale` | `/` | Needs you: backup not copied in a day |
| Dashboard | `dashboard/calm` | `/` | Nothing needs you |
| Dashboard | `dashboard/check-overdue` | `/` | Needs you: recovery phrase check is overdue |
| Dashboard | `dashboard/check-paste-file` | `/` | Recovery phrase check: pasting the downloaded file |
| Dashboard | `dashboard/cloud-check-problem` | `/` | Needs you: cloud backup check found a problem |
| Dashboard | `dashboard/connect-403` | `/` | Connect status refuses (403) |
| Dashboard | `dashboard/connect-revoked` | `/` | Needs you: Connect access revoked |
| Dashboard | `dashboard/drive-full` | `/` | Needs you: drive almost full |
| Dashboard | `dashboard/drive-hot` | `/` | Drive running hot |
| Dashboard | `dashboard/drive-readonly` | `/` | Drive is read-only |
| Dashboard | `dashboard/drive-unhealthy` | `/` | Needs you: drive health warning and error |
| Dashboard | `dashboard/drive-unmounted` | `/` | Drive unplugged (not mounted) |
| Dashboard | `dashboard/drives-fail` | `/` | The drive list fails to load |
| Dashboard | `dashboard/everything-wrong` | `/` | Needs you: every problem at once |
| Dashboard | `dashboard/long-names` | `/` | Very long and unusual names |
| Dashboard | `dashboard/many-drives` | `/` | Eight drives |
| Dashboard | `dashboard/member-calm` | `/` | Member, nothing wrong |
| Dashboard | `dashboard/member-with-problems` | `/` | Member while the Luna has problems |
| Dashboard | `dashboard/network-error` | `/` | Network status fails (500) |
| Dashboard | `dashboard/new-drive-found` | `/` | A new, unrecognised drive was plugged in |
| Dashboard | `dashboard/no-drives` | `/` | No drives at all |
| Dashboard | `dashboard/no-internet` | `/` | Needs you: Luna can't reach the internet |
| Dashboard | `dashboard/phone-dark` | `/` | Dashboard on a phone, dark mode, with problems |
| Dashboard | `dashboard/recents-many` | `/` | Lots of recent files |
| Dashboard | `dashboard/recents-none` | `/` | Nothing opened recently |
| Dashboard | `dashboard/slow` | `/` | Everything is slow |
| Dashboard | `dashboard/system-check-failed` | `/` | System checks failed and warned |
| Dashboard | `dashboard/update-applying` | `/` | Luna is restarting after an update |
| Dashboard | `dashboard/update-available` | `/settings#about` | Update available |
| Dashboard | `dashboard/update-failed` | `/` | System update failed earlier |
| Drive erase | `format/drive-with-files` | `/__flow/format?device=sdb` | USB stick with files: 30 second wait |
| Drive erase | `format/empty-drive` | `/files` | Blank USB stick: no wait |
| Drive erase | `format/erase-registered` | `/__flow/format` | Erase a drive Luna already has |
| Drive erase | `format/fails-before-erasing` | `/__flow/format?device=sdb` | The erase fails before anything is touched |
| Drive erase | `format/failure-mid-run` | `/__flow/format?device=sdb` | The erase fails while writing |
| Drive erase | `format/preview-states` | `/__flow/format` | Unreadable, locked, installer and mixed drives |
| Drive erase | `format/refresh-mid-erase` | `/files` | Reload while a drive Luna has is being erased |
| Drive erase | `format/refresh-mid-format` | `/files` | Reload while a new drive is being erased |
| Drive erase | `format/start-refused` | `/__flow/format?device=sdb` | Start refused (old preview, wrong drive, busy) |
| Drive erase | `format/with-password` | `/__flow/format?device=sdb&password=correct%20horse%2042` | Erase with a password (as the encryption sheet will) |
| Edit user | `settings/edit-user` | `/settings#users` | Editing another person |
| Edit user | `settings/edit-user-phone` | `/settings#users` | Editing a person on a phone |
| Edit user | `settings/edit-user-save-fails` | `/settings#users` | Saving a person fails |
| Edit user | `settings/edit-user-self` | `/settings#users` | Editing yourself |
| Encryption | `encryption/add-blank-protect` | `/files` | Blank drive: protect it while adding |
| Encryption | `encryption/add-encrypted` | `/files` | Unlock and add a protected stick Luna hasn't added |
| Encryption | `encryption/add-encrypted-forgotten` | `/files` | Forgot the password: erase and start over |
| Encryption | `encryption/add-readable-no-protect` | `/files` | A readable drive is added as it is |
| Encryption | `encryption/backup-to-disconnected-refused` | `/files` | Back up to a disconnected drive |
| Encryption | `encryption/backup-to-plain-refused` | `/files` | Back up a protected drive to a plain one |
| Encryption | `encryption/backup-waiting-disconnected` | `/files` | Backup list while its drive is disconnected |
| Encryption | `encryption/change-password` | `/files` | Change the password |
| Encryption | `encryption/dashboard-disconnected` | `/` | Dashboard: a protected drive is not connected |
| Encryption | `encryption/dashboard-two-disconnected` | `/` | Dashboard: two protected drives disconnected, backup untouched |
| Encryption | `encryption/lock-busy` | `/files` | Lock refused: files are open |
| Encryption | `encryption/locked-card` | `/files` | A locked stick on the Files page (Admin) |
| Encryption | `encryption/locked-card-dark` | `/files` | A locked stick's card, dark |
| Encryption | `encryption/locked-file-page` | `/files/d1` | Open a disconnected protected drive straight from a link |
| Encryption | `encryption/locked-member` | `/files` | A Member whose shared drive is disconnected |
| Encryption | `encryption/locked-member-dashboard` | `/` | Dashboard for a Member: protected drive not connected |
| Encryption | `encryption/locked-section` | `/files` | An added locked stick and one Luna hasn't added |
| Encryption | `encryption/locked-unplugged` | `/files` | The stick is unplugged: a remembered drive, no password prompt |
| Encryption | `encryption/member-cannot-manage` | `/files` | A Member can't lock or change protection |
| Encryption | `encryption/protect-plain-drive` | `/files` | Protect a plain drive with a password |
| Encryption | `encryption/remove-protection` | `/files` | Remove protection (erases the drive) |
| Encryption | `encryption/sheet-disconnected` | `/files` | Sheet on a disconnected protected drive |
| Encryption | `encryption/sheet-plain` | `/files` | Sheet on a drive with no password |
| Encryption | `encryption/sheet-unlocked` | `/files` | Sheet on a protected, unlocked drive |
| Encryption | `encryption/sheet-unplugged` | `/files` | Sheet on an unplugged protected drive |
| Encryption | `encryption/too-many-tries` | `/files` | Already locked out after wrong tries |
| Encryption | `encryption/unlock-busy` | `/files` | Unlock refused: Luna is working on the stick |
| Encryption | `encryption/wrong-password` | `/files` | Wrong password |
| Files | `files/backups-browse` | `/files/d2` | Browse a backup drive's Backups folder |
| Files | `files/backups-no-versions` | `/files/d2` | Backed up file with no older versions |
| Files | `files/backups-restore-fails` | `/files/d2` | Restoring a version fails |
| Files | `files/copy-fails-drive-full` | `/files/d1?path=Photos` | Copy runs out of space on the other drive |
| Files | `files/copy-job` | `/files/d1?path=Photos` | Copy a folder to another drive |
| Files | `files/copy-to-full-drive` | `/files/d1?path=Photos` | Copy to a drive with no room at all |
| Files | `files/create-collision` | `/files/d1?path=Documents` | New folder / file with a name already taken |
| Files | `files/deep-nesting` | `/files/d1?path=level1%2Flevel2%2Flevel3%2Flevel4%2Flevel5%2Flevel6%2Flevel7%2Flevel8%2Flevel9%2Flevel10%2Flevel11%2Flevel12%2Flevel13%2Flevel14%2Flevel15%2Flevel16%2Flevel17%2Flevel18%2Flevel19%2Flevel20%2Flevel21%2Flevel22%2Flevel23%2Flevel24%2Flevel25` | Folders nested 25 deep |
| Files | `files/delete-to-trash` | `/files/d1?path=Documents` | Delete a file, then find it in Trash |
| Files | `files/drive-database-missing` | `/files/d1` | Drive plugged in but Luna's database for it is gone |
| Files | `files/drive-encrypted` | `/files` | Locked encrypted stick |
| Files | `files/drive-healthy-details` | `/files/d1` | Healthy drive, a little warm |
| Files | `files/drive-needs-setup` | `/files` | Plugged-in drive Luna can't use yet (blank or installer) |
| Files | `files/drive-rescan` | `/files` | Rescan one drive from its actions |
| Files | `files/edit-collab-socket` | `/files/d1?path=Viewers&file=notes.txt` | Text file when live editing can't connect |
| Files | `files/edit-diagram` (real lunad only) | `/files/d1?path=Viewers&file=sketch.drawio` | Open a diagram (draw.io) |
| Files | `files/edit-form` | `/files/d1?path=Viewers&file=rsvp.lunaform` | Edit a form |
| Files | `files/edit-form-collab` (real lunad only) | `/files/d1?path=Viewers&file=rsvp.lunaform` | Two people editing one form |
| Files | `files/edit-markdown` | `/files/d1?path=Viewers&file=readme.md` | Edit markdown with preview |
| Files | `files/edit-office` (real lunad only) | `/files/d1?path=Viewers&file=report.docx` | Open a Word document |
| Files | `files/edit-spreadsheet` (real lunad only) | `/files/d1?path=Viewers&file=sheet.xlsx` | Open a spreadsheet |
| Files | `files/edit-text-conflict` | `/files/d1?path=Viewers&file=notes.txt` | Save conflict (file changed meanwhile) |
| Files | `files/edit-text-readonly-drive` | `/files/d1?path=Viewers&file=notes.txt` | Open a text file on a read-only drive |
| Files | `files/edit-text-save` | `/files/d1?path=Viewers&file=notes.txt` | Edit and save a text file |
| Files | `files/edit-text-save-error` | `/files/d1?path=Viewers&file=notes.txt` | Save fails (server error) |
| Files | `files/edit-text-save-full` | `/files/d1?path=Viewers&file=notes.txt` | Save on a full drive |
| Files | `files/edit-whiteboard-collab` (real lunad only) | `/files/d1?path=Viewers&file=board.whiteboard` | Whiteboard with two people |
| Files | `files/empty-drive` | `/files/d1` | Drive with nothing on it |
| Files | `files/exfat-case-clash` | `/files/d1?path=Holiday` | New file that differs only in capitals (exFAT drive) |
| Files | `files/exfat-rename-character` | `/files/d1?path=Holiday` | Rename a file to include a question mark (exFAT drive) |
| Files | `files/exfat-reserved-character` | `/files/d1` | New folder named with a colon (exFAT drive) |
| Files | `files/exfat-trailing-dot` | `/files/d1?path=Holiday` | Rename a file to end with a dot (exFAT drive) |
| Files | `files/ext4-takes-colons` | `/files/d1` | Colon in a folder name (ext4 drive) |
| Files | `files/failing-drive` | `/files/d1` | Drive reports it is failing |
| Files | `files/full-drive` | `/files/d1` | Drive with no space left |
| Files | `files/health-unknown` | `/files/d1` | Drive gives no health report |
| Files | `files/hidden-files` | `/files/d1` | Hidden (dot) files |
| Files | `files/job-server-error` | `/files/d1?path=Photos` | Starting a copy fails |
| Files | `files/listing-error` | `/files/d1` | Listing fails with a server error |
| Files | `files/listing-slow` | `/files/d1` | Folder takes ages to open |
| Files | `files/long-names` | `/files/d1?path=Long` | Very long file names |
| Files | `files/look-dark` | `/files/d1?path=Documents` | Dark mode file list |
| Files | `files/look-phone` | `/files/d1?path=Documents` | Browsing on a phone |
| Files | `files/look-phone-trash` | `/files/d1?path=.luna-trash` | Trash on a phone |
| Files | `files/look-phone-viewer` | `/files/d1?path=Viewers&file=readme.md` | Viewing a file on a phone |
| Files | `files/look-tablet` | `/files/d1?path=Documents` | Browsing on a tablet |
| Files | `files/member-deep-link` | `/files/d1?path=Photos` | Member opens a link above their folder |
| Files | `files/member-file-only` | `/files/d1?path=Documents%2Fnotes.txt` | Member shared a single file |
| Files | `files/member-full` | `/files` | Member with full access to Documents |
| Files | `files/member-no-grant` | `/files/d1` | Member with no access to this drive |
| Files | `files/member-upload-only` | `/files/d1?path=Documents` | Member with a drop box (upload only) |
| Files | `files/member-view-only` | `/files/d1?path=Documents` | Member who can only look |
| Files | `files/missing-folder` | `/files/d1?path=Gone%2FForever` | Link to a folder that no longer exists |
| Files | `files/move-fails-partway` | `/files/d1?path=Photos` | Move fails halfway through |
| Files | `files/move-into-itself` | `/files/d1` | Move a folder into itself |
| Files | `files/move-job` | `/files/d1?path=Photos` | Move a folder to another drive |
| Files | `files/move-name-clash` | `/files/d1?path=Documents` | Copy onto a name that exists |
| Files | `files/move-readonly-dest` | `/files/d1?path=Photos` | Move to a read-only drive |
| Files | `files/moved-link` | `/files/d1?path=Old%20place` | Old link to a moved folder |
| Files | `files/one-file` | `/files/d1` | Exactly one file |
| Files | `files/open-close-speed` | `/files/d1?path=Big` | Opening and closing a file in a huge folder |
| Files | `files/overview` | `/files` | Normal drive, a few folders |
| Files | `files/private-move-out` | `/files/d1?path=Diary` | Move something out of a private folder |
| Files | `files/private-orphaned` | `/settings#users` | Private folders of a removed person |
| Files | `files/private-orphaned-readonly` | `/settings#users` | Orphaned private folders on a read-only drive |
| Files | `files/private-others` | `/files/d1` | Someone else's private folder (I'm an Admin) |
| Files | `files/private-own` | `/files/d1` | My own private folder |
| Files | `files/private-ownerless` | `/settings#users` | Private folders that belong to nobody |
| Files | `files/protect-cloud-no-card` | `/files/d1` | Cloud backup, no payment card |
| Files | `files/protect-cloud-no-phrase` | `/files/d1` | Cloud backup before any recovery phrase |
| Files | `files/protect-cloud-off` | `/files/d1` | Cloud backup without Luna Connect |
| Files | `files/protect-cloud-on` | `/files/d1` | Cloud backup with Luna Connect on |
| Files | `files/protect-covered-by-parent` | `/files/d1` | Folder already held by a bigger folder's backup |
| Files | `files/protect-inside-private` | `/files/d1` | Protect a folder inside your private one |
| Files | `files/protect-new` | `/files/d1` | Protect a folder for the first time |
| Files | `files/protect-one-drive` | `/files/d1` | Protect with only one drive |
| Files | `files/protect-private-own` | `/files/d1` | Protect my private folder |
| Files | `files/protect-problem` | `/files/d1` | A backup reports a problem |
| Files | `files/readonly-drive` | `/files/d1` | Read-only drive |
| Files | `files/rename-collision` | `/files/d1?path=Documents` | Rename onto an existing name |
| Files | `files/rename-while-open` | `/files/d1?path=Documents&file=notes.txt` | Rename a file, old link still works |
| Files | `files/restore-backup-slow` | `/files/d2` | Restoring a folder from a backup takes a while |
| Files | `files/search-drive-unplugged` | `/files` | Search with one drive unplugged |
| Files | `files/search-error` | `/files` | Search fails |
| Files | `files/search-index-failed` | `/files` | Drive scan failed, shown in the universal search status chip |
| Files | `files/search-indexing` | `/files` | Search while drives are still being scanned |
| Files | `files/search-many` | `/files` | Search with thousands of matches |
| Files | `files/search-none` | `/files` | Search finds nothing |
| Files | `files/search-private` | `/files` | Search and private folders |
| Files | `files/search-results` | `/files` | Search finds a few files |
| Files | `files/search-slow` | `/files` | Search is slow |
| Files | `files/session-dies-in-files` | `/files/d1?path=Documents` | Session ends while browsing files |
| Files | `files/thousands` | `/files/d1?path=Big` | 5,000 files in one folder |
| Files | `files/trash-empty` | `/files/d1?path=.luna-trash` | Trash with nothing in it |
| Files | `files/trash-empty-all` | `/files/d1?path=.luna-trash` | Empty the whole trash |
| Files | `files/trash-empty-slow` | `/files/d1?path=.luna-trash` | Emptying a big trash takes a while |
| Files | `files/trash-restore-conflict` | `/files/d1?path=.luna-trash` | Restore when the name is taken again |
| Files | `files/trash-restore-folder-gone` | `/files/d1?path=.luna-trash` | Restore into a folder that was deleted |
| Files | `files/trash-with-items` | `/files/d1?path=.luna-trash` | Trash with files and a folder |
| Files | `files/unicode-emoji` | `/files/d1?path=Odd` | Unicode, emoji and odd characters |
| Files | `files/unplugged-at-start` | `/files/d1` | Drive is unplugged |
| Files | `files/unplugged-mid-browse` | `/files/d1?path=Documents` | Drive pulled out while browsing |
| Files | `files/upload-duplicate` | `/files/d1?path=Documents` | Upload a file that already exists |
| Files | `files/upload-fails` | `/files/d1?path=Documents` | Upload fails (server error) |
| Files | `files/upload-folder` | `/files/d1?path=Documents` | Upload a whole folder |
| Files | `files/upload-folder-mixed` | `/files/d1?path=Documents` | Upload a folder with clashes and a refused name |
| Files | `files/upload-huge` | `/files/d1?path=Documents` | Huge file (over 32 MB, goes in pieces) |
| Files | `files/upload-huge-flaky` | `/files/d1?path=Documents` | Huge upload, connection drops once |
| Files | `files/upload-into-readonly` | `/files/d1` | Upload into a read-only drive |
| Files | `files/upload-many-clashes` | `/files/d1?path=Documents` | Upload 15 files whose names are taken |
| Files | `files/upload-no-space-huge` | `/files/d1?path=Documents` | Huge upload that can't fit |
| Files | `files/upload-offline` | `/files/d1?path=Documents` | Go offline during an upload |
| Files | `files/upload-ok` | `/files/d1?path=Documents` | Upload a few files |
| Files | `files/upload-slow` | `/files/d1?path=Documents` | Upload crawls |
| Files | `files/view-audio` | `/files/d1?path=Viewers&file=song.mp3` | Open an audio file |
| Files | `files/view-csv` | `/files/d1?path=Viewers&file=table.csv` | Open a CSV table |
| Files | `files/view-epub` | `/files/d1?path=Viewers&file=novel.epub` | Open an e-book (epub) |
| Files | `files/view-garbled` | `/files/d1?path=Viewers&file=photo.png` | Image bytes that aren't an image |
| Files | `files/view-image` | `/files/d1?path=Viewers&file=photo.png` | Open an image |
| Files | `files/view-json` | `/files/d1?path=Viewers&file=config.json` | Open a JSON file |
| Files | `files/view-load-error` | `/files/d1?path=Viewers&file=notes.txt` | File contents fail to load |
| Files | `files/view-load-slow` | `/files/d1?path=Viewers&file=notes.txt` | File contents load slowly |
| Files | `files/view-markdown` | `/files/d1?path=Viewers&file=readme.md` | Open a markdown file |
| Files | `files/view-missing` | `/files/d1?path=Documents&file=ghost.txt` | Open a file that was just deleted |
| Files | `files/view-pdf` | `/files/d1?path=Viewers&file=paper.pdf` | Open a PDF |
| Files | `files/view-text` | `/files/d1?path=Viewers&file=notes.txt` | Open a text file |
| Files | `files/view-unknown` | `/files/d1?path=Viewers&file=mystery.dat` | Open a file Luna can't preview |
| Files | `files/view-video` | `/files/d1?path=Viewers&file=clip.mp4` | Open a video |
| Forms | `forms/closed` | `/s/tokclosed` | Form that stopped collecting answers |
| Forms | `forms/password` | `/s/tokformpw` | Form link with a password |
| Forms | `forms/payment` | `/s/tokpay` | Form that asks for a payment |
| Forms | `forms/respond-link` | `/s/tokform` | Answering a form from a link |
| Forms | `forms/sections-routing` | `/s/toksections` | Form with pages that route by answer |
| Forms | `forms/send-fails` | `/s/tokform` | Sending answers fails |
| Photos | `gallery/album-add-fails-partway` | `/photos` | Adding to albums fails halfway |
| Photos | `gallery/album-deleted-while-open` | `/photos#albums` | Album deleted while you have it open |
| Photos | `gallery/album-huge` | `/photos#albums` | Album with thousands of photos |
| Photos | `gallery/album-member-view` | `/photos#albums` | Member opens an album shared with them |
| Photos | `gallery/albums-mixed` | `/photos#albums` | Albums: empty, big, shared, long name |
| Photos | `gallery/albums-none` | `/photos#albums` | Albums tab with no albums |
| Photos | `gallery/broken-thumbs` | `/photos` | Thumbnails that will not load |
| Photos | `gallery/bulk-favorite-fails-partway` | `/photos` | Bulk favorite fails halfway |
| Photos | `gallery/download` | `/photos` | Download selected photos |
| Photos | `gallery/duplicates` | `/photos` | Duplicate photos |
| Photos | `gallery/duplicates-none` | `/photos` | No duplicates |
| Photos | `gallery/empty` | `/photos` | Empty library |
| Photos | `gallery/extreme-sizes` | `/photos` | Huge and tiny images |
| Photos | `gallery/filters-facets-fail` | `/photos` | Filter sheet cannot load cameras |
| Photos | `gallery/huge-library` | `/photos` | 30,000 photos |
| Photos | `gallery/lightbox-deep-link` | `/photos#library?p=d1|Photos%2FIMG_0001.jpg` | Reload on an open photo (link in the address) |
| Photos | `gallery/lightbox-first` | `/photos` | Large view on the first photo |
| Photos | `gallery/lightbox-last` | `/photos` | Large view on the last photo |
| Photos | `gallery/member-with-drive-share` | `/photos` | Member: no Rescan, no admin tools |
| Photos | `gallery/no-drives-member` | `/photos` | Member with no drives and no albums |
| Photos | `gallery/normal` | `/photos` | Ordinary library (60 photos) |
| Photos | `gallery/odd-exif` | `/photos` | Missing and odd dates, cameras and sizes |
| Photos | `gallery/offline` | `/photos` | Photos while offline |
| Photos | `gallery/on-this-day` | `/photos` | On this day memories |
| Photos | `gallery/phone` | `/photos` | Photos on a phone |
| Photos | `gallery/places-fails` (real lunad only) | `/photos#places` | Places cannot load |
| Photos | `gallery/places-many` | `/photos#places` | Places with thousands of pins |
| Photos | `gallery/places-none` | `/photos#places` | Places with no located photos |
| Photos | `gallery/scan-failed` | `/photos` | Last scan failed |
| Photos | `gallery/scan-fails-at-end` | `/photos` | Background scan fails near the end |
| Photos | `gallery/scan-finishes` | `/photos` | Background scan runs, then finishes |
| Photos | `gallery/scan-running` | `/photos` | Still looking for photos (scan running) |
| Photos | `gallery/scan-running-with-photos` | `/photos` | Scan running while photos already show |
| Photos | `gallery/search-no-results` | `/photos` | Search and filters with no results |
| Photos | `gallery/segment-motion` | `/photos` | Moving between the photo pages |
| Photos | `gallery/segment-motion-slow` | `/photos` | Moving between the photo pages while photos load slowly |
| Photos | `gallery/server-error` | `/photos` | Library request fails (500) |
| Photos | `gallery/slow-load` | `/photos` | Library answers slowly, then fails |
| Photos | `gallery/tablet-dark` | `/photos` | Photos on a tablet, dark |
| Photos | `gallery/trash-fails` | `/photos` | Moving a photo to Trash fails |
| Photos | `gallery/videos` | `/photos` | Library full of videos |
| Public link | `public/album` | `/s/tokalbum` | Album link |
| Public link | `public/album-empty` | `/s/tokempty` | Empty album link |
| Public link | `public/disabled` | `/s/tokoff` | Link switched off |
| Public link | `public/download-limit` | `/s/toklimit` | Link that hit its download limit |
| Public link | `public/dropbox` | `/s/tokdrop` | Upload-only link (drop box) |
| Public link | `public/expired` | `/s/tokold` | Expired link |
| Public link | `public/file` | `/s/tokfile` | Single file link |
| Public link | `public/file-edit` (real lunad only) | `/s/tokfileedit` | Single text file link with edit |
| Public link | `public/folder` | `/s/tokfolder` | Folder link, view only |
| Public link | `public/folder-edit` | `/s/tokedit` | Folder link with upload |
| Public link | `public/invalid-token` | `/s/!!%20not%20a%20real%20link` | Nonsense address |
| Public link | `public/offline` | `/s/tokfolder` | Opening a link with no connection |
| Public link | `public/password` | `/s/tokpw` | Link with a password (right is 'secret') |
| Public link | `public/phone` | `/s/tokalbum` | Public album on a phone |
| Public link | `public/revoked` | `/s/tokgone` | Link that was removed |
| Public link | `public/signed-in-visitor` | `/s/tokfolder` | Link opened by someone signed in |
| Public link | `public/slow` | `/s/tokfolder` | Link opens slowly |
| Public link | `public/upload-fails` | `/s/tokfail` | Upload on a link fails |
| Recovery | `recovery/bound` | `/recover` | Recovery file with Luna Connect on |
| Recovery | `recovery/create` | `/recover` | Create a password recovery file |
| Recovery | `recovery/pairing` | `/recover` | Recovery file while Luna is pairing |
| Recovery | `recovery/phone-dark` | `/recover` | Recovery file page on a phone, dark |
| Recovery | `recovery/revoked` | `/recover` | Recovery file after Luna Connect revocation |
| Settings: About | `settings/about-versions` | `/settings#about` | About, system checks and updates |
| Settings: About | `settings/factory-reset` | `/settings#about` | Erase and start over |
| Settings: About | `settings/factory-reset-fails` | `/settings#about` | Reset fails |
| Settings: About | `settings/update-source` | `/settings#about` | Update source |
| Settings: About | `settings/update-source-fails` | `/settings#about` | Saving the update source fails |
| Settings: About | `settings/update-source-lan-feed` | `/settings#about` | Update source on a network address |
| Settings: About | `settings/updates-from-new-source` | `/settings#about` | Updates after changing the update source |
| Settings: Appearance | `settings/appearance` | `/settings#appearance` | Appearance, light and dark |
| Settings: Appearance | `settings/appearance-phone` | `/settings#appearance` | Appearance on a phone |
| Settings: Devices | `settings/devices-create-fails` | `/settings#devices` | Adding an app with a blank name |
| Settings: Devices | `settings/devices-empty` | `/settings#devices` | No devices yet |
| Settings: Devices | `settings/devices-list` | `/settings#devices` | Devices: connected, connecting, needs sign in, long name |
| Settings: Devices | `settings/devices-load-fails` | `/settings#devices` | Devices can't load |
| Settings: Devices | `settings/devices-sign-out` | `/settings#devices` | Sign out all apps and devices |
| Settings: Luna Connect | `settings/cloud-backups` | `/settings#luna_connect` | Cloud backups: ok, source missing, check problem |
| Settings: Luna Connect | `settings/cloud-no-card` | `/settings#luna_connect` | Connect on but no payment card |
| Settings: Luna Connect | `settings/cloud-run-fails` | `/settings#luna_connect` | Running a cloud backup fails |
| Settings: Luna Connect | `settings/connect-off` | `/settings` | Luna Connect is off |
| Settings: Luna Connect | `settings/luna-connect-admin` | `/settings#luna_connect` | Luna Connect for an Admin |
| Settings: Luna Connect | `settings/phrase-24-words` | `/settings#luna_connect` | Recovery phrase check for a 24-word phrase |
| Settings: Luna Connect | `settings/phrase-change` | `/settings#luna_connect` | Changing the phrase with the wrong old phrase |
| Settings: Luna Connect | `settings/phrase-change-exposed` | `/settings#luna_connect` | Changing the phrase because someone may have it |
| Settings: Luna Connect | `settings/phrase-check-wrong` | `/settings#luna_connect` | Recovery phrase check with the wrong words |
| Settings: Luna Connect | `settings/phrase-lost` | `/settings#luna_connect` | Lost phrase, nobody else has it |
| Settings: Luna Connect | `settings/phrase-lost-exposed` | `/settings#luna_connect` | Lost phrase that may have been found |
| Settings: Luna Connect | `settings/phrase-moving` | `/settings#luna_connect` | Cloud backups moving to the new phrase in the background |
| Settings: Luna Connect | `settings/phrase-moving-full` | `/settings#luna_connect` | Move paused because Connect storage is full |
| Settings: Luna Connect | `settings/phrase-not-set` | `/settings#luna_connect` | No recovery phrase yet |
| Settings: Luna Connect | `settings/phrase-resealing` | `/settings#luna_connect` | Cloud backups still moving to the new phrase |
| Settings: Luna Connect | `settings/phrase-set-check-due` | `/settings#luna_connect` | Recovery phrase check is due |
| Settings: Luna Connect | `settings/remote-off` | `/settings#luna_connect` | Remote access off |
| Settings: Luna Connect | `settings/remote-on` | `/settings#luna_connect` | Remote access on |
| Settings: Luna Connect | `settings/remote-revoked` | `/settings#luna_connect` | Connect revoked this Luna |
| Settings: Security | `settings/security-account` | `/settings#security` | Change name and password |
| Settings: Security | `settings/security-member` | `/settings#security` | Member in Security |
| Settings: Security | `settings/security-sessions` | `/settings#security` | Sign out of every browser |
| Settings: Users | `settings/invite-invalid` | `/invite/used-or-expired` | Invitation link is no longer valid |
| Settings: Users | `settings/users-delete-fails` | `/settings#users` | Removing a person fails |
| Settings: Users | `settings/users-invites` | `/settings#users` | Invitation links |
| Settings: Users | `settings/users-last-admin` | `/settings#users` | Your own row is not editable |
| Settings: Users | `settings/users-load-fails` | `/settings#users` | User list can't load |
| Settings: Users | `settings/users-many` | `/settings#users` | Several people, add and remove |
| Settings: Users | `settings/users-orphans` | `/settings#users` | Private folders left by removed people |
| Settings: Users | `settings/users-private-folders` | `/settings#users` | Removing someone who has private folders |
| Settings | `settings/all-slow-phone-dark` | `/settings#security` | Slow network, phone, dark |
| Settings | `settings/member-categories` | `/settings` | Member sees fewer categories |
| Settings | `settings/search` | `/settings` | Settings search |
| Settings | `settings/session-dies` | `/settings#security` | Session ends while editing settings |
| Setup | `setup/account-exists-signed-out` | `/setup` | Account made, but signed out mid-setup |
| Setup | `setup/already-complete` | `/setup` | Opening /setup on a finished Luna |
| Setup | `setup/device-token-fragment` | `/setup#token=7K4M-2Q9X-R8N3-6T5W-1PZH` | Setup link fills the device token |
| Setup | `setup/device-token-step` | `/setup?token=query-only` | Off the home network: Account step asks for the device token |
| Setup | `setup/finish-fails` | `/setup` | Last step: finishing fails |
| Setup | `setup/finish-without-phrase` | `/setup` | Finishing setup with no recovery phrase |
| Setup | `setup/full-walkthrough` | `/setup` | Whole wizard, everything goes right |
| Setup | `setup/home-network-no-token` | `/setup` | On the home network: no device token asked |
| Setup | `setup/phone-dark` | `/setup` | Wizard on a phone, dark mode |
| Setup | `setup/preflight-failed` | `/setup` | System check: failed |
| Setup | `setup/preflight-fails-then-passes` | `/setup` | System check: fails, then passes on retry |
| Setup | `setup/preflight-slow` | `/setup` | System check: very slow |
| Setup | `setup/preflight-unreachable` | `/setup` | System check: Luna doesn't answer |
| Setup | `setup/preflight-warning` | `/setup` | System check: a warning only |
| Setup | `setup/progress-save-fails` | `/setup` | Saving progress fails between steps |
| Setup | `setup/refresh-mid-account` | `/setup` | Refreshed on the account step |
| Setup | `setup/refresh-mid-name` | `/setup` | Refreshed on the naming step |
| Setup | `setup/register-fails` | `/setup` | Account step: creating the account fails |
| Setup | `setup/username-taken` | `/setup` | Account step: username already used |
| Shared | `shared/empty-admin` | `/shared` | Nothing shared yet (Admin) |
| Shared | `shared/empty-member` | `/shared` | Nothing shared with a member |
| Shared | `shared/leave-fails` | `/shared` | Leaving a share fails |
| Shared | `shared/load-fails` | `/shared` | Shared page cannot load |
| Shared | `shared/loading` | `/shared` | Shared page is slow to load |
| Shared | `shared/many` | `/shared` | Lots of shared items |
| Shared | `shared/with-me-states` | `/shared` | Shared with you: gone items, leaving |
| Sharing sheet | `share/add-person-fails` | `/shared` | Adding a person fails |
| Sharing sheet | `share/add-person-flow` | `/shared` | Add, change and remove a person |
| Sharing sheet | `share/album-sheet` | `/photos#albums` | Sharing an album |
| Sharing sheet | `share/cannot-load` | `/shared` | Sheet cannot load the sharing details |
| Sharing sheet | `share/create-link` | `/shared` | Make a link |
| Sharing sheet | `share/create-link-fails` | `/shared` | Making a link fails |
| Sharing sheet | `share/inherited` | `/shared` | Access that comes from a folder above |
| Sharing sheet | `share/links-all-states` | `/shared` | Links: open, password, expired, soon, never |
| Sharing sheet | `share/many-people` | `/shared` | Sheet with dozens of people and links |
| Sharing sheet | `share/no-other-users` | `/shared` | Nobody else on this Luna |
| Sharing sheet | `share/phone` | `/shared` | Sharing on a phone |
| Sharing sheet | `share/private-folder` | `/shared` | Private folder sheet |
| Sharing sheet | `share/remove-link-fails` | `/shared` | Removing a link fails |
| Sharing sheet | `share/upload-only-folder` | `/shared` | Upload-only (drop box) folder |
| Sharing sheet | `share/view-only-member` | `/shared` | Opening the sheet without the right to share |
| Sharing sheet | `share/write-member-links` | `/shared` | A Write member manages links someone else made |
| Sign-in | `auth/fresh-box` | `/files` | Brand new Luna, no accounts |
| Sign-in | `auth/member` | `/` | Member (not Admin) |
| Sign-in | `auth/member-needs-phrase` | `/settings#luna_connect` | Member signed in without a recovery phrase |
| Sign-in | `auth/session-dies-mid-use` | `/` | Session dies while using the app |
| Sign-in | `auth/signed-in-admin` | `/` | Admin, everything normal |
| Sign-in | `auth/signed-out` | `/` | Signed out (an account exists) |
| Sign-in | `auth/signed-out-deep-link` | `/files` | Signed out, opened a deep link |
