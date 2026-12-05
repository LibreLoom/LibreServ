# Third-party: mail-parser

`mail-parser` is a pure-Rust email (MIME) parsing library by Stalwart Labs LLC.
Luna links it into `lunad` and uses it to parse every raw message that goes into
a `.lunamailbak` backup (`crates/lunad/src/mailbak/mime.rs`). It adds no
separate program, service, or data file: the parser is part of the daemon
binary, and nothing of it is served to a browser.

- Version: `1.0.3`, pinned in `luna/Cargo.lock` (workspace dependency in
  `luna/Cargo.toml`)
- Copyright: Copyright (C) 2020, Stalwart Labs LLC
- Source: <https://github.com/stalwartlabs/mail-parser>
- Licence: Apache-2.0 OR MIT; Luna uses the MIT option
- Changes: none; Luna builds the crate from crates.io unmodified

## MIT licence

Copyright (C) 2020, Stalwart Labs LLC

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## If you redistribute Luna

MIT terms are met by keeping this notice, copyright line included, with binary
distributions of `lunad` that include `mail-parser`, for example in an image or
package's licence folder. Luna takes the MIT option, so the Apache-2.0 `NOTICE`
requirements do not apply.

## Why it is a dependency

MIME is large and mail in the wild is malformed: charsets, encodings, broken
boundaries. `mail-parser` is pure Rust with no C library and no helper process,
so it keeps the rule that a dependency must not add a program or service to
ship. Its own dependencies (`encodify`, `hashify`, `memchr`, `simdutf8`) are
MIT or Apache-2.0/MIT as well. It reads no data files at runtime, so the rootfs
grows only by parser code; a release image build still has to confirm the
2,048 MiB OS slot fits (`LUNA_SLOT_SIZE_MIB` in `luna/os/lib/disk.sh`).
