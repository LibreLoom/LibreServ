use super::*;

/// Give a test drive root a `.luna-<uuid>` marker so drive_db opens.
/// Idempotent — reuses the existing prefix when already adopted.
fn adopt(root: &Path, id: &str) {
    if crate::drives::drive_db::prefix_for(root).is_none() {
        let prefix = luna_core::marker::pick_prefix(root).unwrap();
        crate::drives::drive_db::create(root, &luna_core::marker::Marker::new(id, "Test"), &prefix)
            .unwrap();
    }
}

/// Central DB with the album tables for tests that do not create albums.
fn test_central() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::ensure_album_schema(&conn).unwrap();
    conn
}

/// Compatibility wrapper: most photo tests exercise no albums, so they get a
/// fresh empty central database. Album tests call `super::list_photos`
/// directly with their shared connection.
#[allow(dead_code)]
fn list_photos(
    mounts: &[(String, PathBuf)],
    drive_id: Option<&str>,
    filter: &ListFilter,
    limit: u32,
    offset: u32,
) -> anyhow::Result<PhotosPage> {
    let central = test_central();
    super::list_photos(&central, mounts, drive_id, filter, limit, offset)
}

/// Adopt-then-scan shorthand for tests.
fn scan(drive_id: &str, root: &Path) -> anyhow::Result<ScanReport> {
    adopt(root, drive_id);
    scan_drive(drive_id, root)
}

#[test]
fn thumbnails_png_and_reuses_cached() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("photo.png");
    let img = image::RgbaImage::from_pixel(800, 600, image::Rgba([120, 120, 120, 255]));
    img.save(&src).unwrap();
    let dest = dir.path().join("thumb.jpg");

    let (w, h, made) = ensure_thumb(&src, &dest, "image").unwrap();
    assert_eq!((w, h), (800, 600));
    assert!(made && dest.exists());

    let (_, _, made_again) = ensure_thumb(&src, &dest, "image").unwrap();
    assert!(!made_again, "cached thumbs are not regenerated");
}

#[test]
fn scan_sweeps_thumbnails_from_old_recipes() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    adopt(root, "d1");
    let thumbs = thumbs_dir(root).unwrap();
    std::fs::create_dir_all(&thumbs).unwrap();
    let g = THUMB_GEN;
    let keep = [format!("a.v{g}.jpg"), format!("a.s.v{g}.webp")];
    let gone = [
        format!("a.v{}.jpg", g - 1),
        format!("a.s.v{g}.jpg"),
        format!("a.s.v{}.webp", g - 1),
    ];
    for name in keep.iter().chain(&gone) {
        std::fs::write(thumbs.join(name), b"x").unwrap();
    }
    scan_drive("d1", root).unwrap();
    for name in &keep {
        assert!(thumbs.join(name).exists(), "{name} is the current recipe");
    }
    for name in &gone {
        assert!(!thumbs.join(name).exists(), "{name} is an old recipe");
    }
}

#[test]
fn reconcile_never_prunes_from_an_incomplete_scan_and_checks_identity() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("drive");
    std::fs::create_dir(&root).unwrap();
    adopt(&root, "d1");
    let png = image::RgbaImage::from_pixel(8, 8, image::Rgba([20, 40, 60, 255]));
    png.save(root.join("a.png")).unwrap();
    let conn = open_drive_db(&root).unwrap();
    crate::files::index::scan_tree(&conn, "d1", &root, "", false, &mut || true).unwrap();

    let (first, _, _) = reconcile_drive("d1", &root, true, &|| true).unwrap();
    assert_eq!(first.found, 1);
    let count = |conn: &Connection| -> i64 {
        conn.query_row("SELECT COUNT(*) FROM photos", [], |r| r.get(0))
            .unwrap()
    };
    assert_eq!(count(&conn), 1);

    // The same catalog with a complete marker is a cache hit: no decode.
    let (again, _, _) = reconcile_drive("d1", &root, true, &|| true).unwrap();
    assert_eq!(again.found, 1);
    assert_eq!(again.thumbnailed, 0);

    // A different drive at the same path is refused before any write.
    assert!(reconcile_drive("d2", &root, true, &|| true).is_err());
    assert_eq!(count(&conn), 1);

    // File vanished and the name index caught up: without a complete scan the
    // photo row (and its favorite) must survive.
    std::fs::remove_file(root.join("a.png")).unwrap();
    crate::files::index::scan_tree(&conn, "d1", &root, "", true, &mut || true).unwrap();
    let (partial, _, _) = reconcile_drive("d1", &root, false, &|| true).unwrap();
    assert_eq!(partial.pruned, 0);
    assert_eq!(count(&conn), 1);

    // Only a complete pass prunes it.
    let (complete, _, pruned) = reconcile_drive("d1", &root, true, &|| true).unwrap();
    assert_eq!(complete.pruned, 1);
    assert_eq!(pruned, ["a.png"]);
    assert_eq!(count(&conn), 0);
}

#[test]
fn photo_folder_marker_is_discovered_and_applied_by_reconcile() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("drive");
    std::fs::create_dir_all(root.join("Photos")).unwrap();
    adopt(&root, "d1");
    let png = image::RgbaImage::from_pixel(8, 8, image::Rgba([20, 40, 60, 255]));
    png.save(root.join("Photos/a.png")).unwrap();
    let conn = open_drive_db(&root).unwrap();
    crate::files::index::scan_tree(&conn, "d1", &root, "", false, &mut || true).unwrap();
    let (found, _, _) = reconcile_drive("d1", &root, true, &|| true).unwrap();
    assert_eq!(found.found, 1);

    // Adding `.nomedia` is seen by the catalog (the hidden marker row) and a
    // folder policy drops existing photos without a full tree walk.
    std::fs::write(root.join("Photos").join(NO_MEDIA_MARKER), b"").unwrap();
    crate::files::index::scan_tree(&conn, "d1", &root, "", false, &mut || true).unwrap();
    let pruned = apply_folder_policy("d1", &root, "Photos", &|| true).unwrap();
    assert_eq!(pruned, ["Photos/a.png"]);
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM photos", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );

    // Removing it makes the same file eligible again on reconcile.
    std::fs::remove_file(root.join("Photos").join(NO_MEDIA_MARKER)).unwrap();
    crate::files::index::scan_tree(&conn, "d1", &root, "", false, &mut || true).unwrap();
    let (back, _, _) = reconcile_drive("d1", &root, true, &|| true).unwrap();
    assert_eq!(back.found, 1);
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM photos", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn image_and_video_extension_detection() {
    assert!(is_image(Path::new("photo.JPG")));
    assert!(is_image(Path::new("a/b/photo.png")));
    assert!(is_image(Path::new("IMG_0001.HEIC")));
    assert!(is_video(Path::new("clip.mp4")));
    assert!(is_media(Path::new("clip.MOV")));
    assert!(!is_image(Path::new("video.mp4")));
    assert!(!is_media(Path::new("notes.txt")));
}

#[test]
fn video_thumb_temp_path_uses_jpg_extension() {
    let dest = PathBuf::from("/drive/.luna-3f6a8c1e-9b2d-4a7c-8e5f-1a2b3c4d5e6f-thumbs/abc.jpg");
    let tmp = dest.with_extension("vidtmp.jpg");
    assert_eq!(
        tmp.extension().and_then(|e| e.to_str()),
        Some("jpg"),
        "ffmpeg needs a real image extension to pick a muxer"
    );
    // The old `with_extension("vid.jpg.tmp")` produced `abc.vid.jpg.tmp`.
    let broken = dest.with_extension("vid.jpg.tmp");
    assert_eq!(
        broken.extension().and_then(|e| e.to_str()),
        Some("tmp"),
        "regression guard: .tmp must not be the final extension"
    );
}

#[test]
fn thumbnails_video_with_ffmpeg_when_available() {
    let Some(ffmpeg) = which_ffmpeg() else {
        eprintln!("skip: ffmpeg not on PATH");
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("clip.mp4");
    let status = std::process::Command::new(&ffmpeg)
        .args([
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=red:s=320x240:d=1",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
        ])
        .arg(&src)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .expect("spawn ffmpeg to build fixture");
    if !status.success() || !src.exists() {
        eprintln!("skip: could not encode fixture mp4 with this ffmpeg");
        return;
    }

    let dest = dir.path().join("thumb.jpg");
    let (_w, _h, made) = ensure_thumb(&src, &dest, "video").expect("video thumb");
    assert!(made && dest.exists());
    let bytes = std::fs::read(&dest).unwrap();
    assert!(
        bytes.len() > 32,
        "expected a non-trivial JPEG preview, got {} bytes",
        bytes.len()
    );
    // JPEG SOI marker
    assert_eq!(&bytes[0..2], &[0xff, 0xd8]);

    let (_, _, made_again) = ensure_thumb(&src, &dest, "video").unwrap();
    assert!(!made_again, "cached video thumbs are not regenerated");
}

#[test]
fn scan_writes_index_on_drive_not_emmc() {
    let dir = tempfile::tempdir().unwrap();
    let photos_dir = dir.path().join("photos");
    let os_data = dir.path().join("os-data");
    std::fs::create_dir(&photos_dir).unwrap();
    std::fs::create_dir(&os_data).unwrap();
    let src = photos_dir.join("same.png");
    let png = image::RgbaImage::from_pixel(16, 16, image::Rgba([9, 9, 9, 255]));
    png.save(&src).unwrap();

    let prefix = luna_core::marker::pick_prefix(&photos_dir).unwrap();
    crate::drives::drive_db::create(
        &photos_dir,
        &luna_core::marker::Marker::new("d1", "Photos"),
        &prefix,
    )
    .unwrap();

    let first = scan("d1", &photos_dir).unwrap();
    assert_eq!(first.found, 1);
    assert_eq!(first.thumbnailed, 0, "scanning never decodes thumbnails");
    assert!(photos_db_path(&photos_dir).is_some());
    let thumb = thumb_path(&photos_dir, "d1", "same.png").unwrap();
    assert!(
        !thumb.exists(),
        "no thumbnail file is written until it is requested"
    );
    assert!(
        thumbs_dir(&photos_dir)
            .unwrap()
            .read_dir()
            .unwrap()
            .next()
            .is_none(),
        "thumbs folder stays empty after a metadata-only scan"
    );
    assert!(
        std::fs::read_dir(&os_data).unwrap().next().is_none(),
        "photos DB must not land under OS data dir"
    );
    let conn = open_drive_db(&photos_dir).unwrap();
    let (w, h, has_thumb): (i64, i64, i64) = conn
        .query_row(
            "SELECT width, height, has_thumb FROM photos WHERE path = 'same.png'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!((w, h), (16, 16), "dimensions come from the header");
    assert_eq!(has_thumb, THUMB_NONE);

    let second = scan("d1", &photos_dir).unwrap();
    assert_eq!(second.found, 1);
    assert_eq!(second.thumbnailed, 0);

    let mounts = vec![("d1".into(), photos_dir.clone())];
    let page = list_photos(&mounts, None, &ListFilter::default(), 10, 0).unwrap();
    assert_eq!(page.items.len(), 1);
    assert!(!page.has_more);
    assert!(
        !page.items[0].thumb.is_empty(),
        "a photo without a thumbnail still gets an on-demand thumb URL"
    );
}

#[test]
fn scan_sorts_by_exif_not_mtime() {
    let dir = tempfile::tempdir().unwrap();
    let photos_dir = dir.path().join("photos");
    std::fs::create_dir(&photos_dir).unwrap();
    let recent = photos_dir.join("recent.png");
    let dated = photos_dir.join("from-phone.jpg");
    std::fs::write(
        &dated,
        crate::photos::exif::jpeg_with_datetime_original("2010:01:01 00:00:00"),
    )
    .unwrap();
    let png = image::RgbaImage::from_pixel(8, 8, image::Rgba([1, 2, 3, 255]));
    png.save(&recent).unwrap();

    scan("d1", &photos_dir).unwrap();
    let mounts = vec![("d1".into(), photos_dir)];
    let page = list_photos(&mounts, Some("d1"), &ListFilter::default(), 10, 0).unwrap();
    assert_eq!(page.items.len(), 2);
    assert_eq!(page.items[0].name, "recent.png");
    assert_eq!(page.items[1].name, "from-phone.jpg");
    assert_eq!(
        page.items[1].taken_at,
        crate::photos::exif::parse_exif_datetime("2010:01:01 00:00:00").unwrap()
    );
}

#[test]
fn prune_removes_deleted_files() {
    let dir = tempfile::tempdir().unwrap();
    let photos_dir = dir.path().join("photos");
    std::fs::create_dir(&photos_dir).unwrap();
    let a = photos_dir.join("a.png");
    let b = photos_dir.join("b.png");
    let png = image::RgbaImage::from_pixel(4, 4, image::Rgba([1, 1, 1, 255]));
    png.save(&a).unwrap();
    png.save(&b).unwrap();
    scan("d1", &photos_dir).unwrap();
    let b_thumb = thumb_path(&photos_dir, "d1", "b.png").unwrap();
    ensure_thumb(&b, &b_thumb, "image").unwrap();
    assert!(b_thumb.exists());
    std::fs::remove_file(&b).unwrap();
    let report = scan("d1", &photos_dir).unwrap();
    assert_eq!(report.pruned, 1);
    assert!(
        !b_thumb.exists(),
        "a photo deleted while Luna was off must not keep its preview"
    );
    let mounts = vec![("d1".into(), photos_dir)];
    let page = list_photos(&mounts, None, &ListFilter::default(), 10, 0).unwrap();
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].name, "a.png");
}

#[cfg(unix)]
#[test]
fn scan_refuses_a_symlinked_thumbs_folder() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("photos");
    std::fs::create_dir(&root).unwrap();
    adopt(&root, "d1");
    // A tampered drive: `{prefix}-thumbs` points at an unrelated directory.
    // Following it would let a scan delete every `.jpg` there and write
    // thumbnails into it as root.
    let outside = dir.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("precious.jpg"), b"keep me").unwrap();
    let thumbs = thumbs_dir(&root).unwrap();
    std::os::unix::fs::symlink(&outside, &thumbs).unwrap();

    assert!(
        scan_drive("d1", &root).is_err(),
        "a scan must refuse a thumbnails folder that is a symlink"
    );
    assert!(
        outside.join("precious.jpg").exists(),
        "a scan must never delete files outside the drive"
    );
    assert!(
        thumb_path(&root, "d1", "a.jpg").is_none(),
        "a symlinked thumbnails folder is never a cache location"
    );
}

#[test]
fn deleting_a_folder_drops_the_previews_under_it() {
    let dir = tempfile::tempdir().unwrap();
    let photos_dir = dir.path().join("photos");
    std::fs::create_dir(&photos_dir).unwrap();
    std::fs::create_dir(photos_dir.join("Trip")).unwrap();
    let png = image::RgbaImage::from_pixel(4, 4, image::Rgba([3, 3, 3, 255]));
    png.save(photos_dir.join("Trip/a.png")).unwrap();
    png.save(photos_dir.join("Trip/b.png")).unwrap();
    png.save(photos_dir.join("keep.png")).unwrap();
    scan("d1", &photos_dir).unwrap();
    let inside: Vec<_> = ["Trip/a.png", "Trip/b.png"]
        .iter()
        .map(|rel| {
            let src = photos_dir.join(rel);
            let dest = thumb_path(&photos_dir, "d1", rel).unwrap();
            ensure_thumb(&src, &dest, "image").unwrap();
            dest
        })
        .collect();
    let keep = thumb_path(&photos_dir, "d1", "keep.png").unwrap();
    ensure_thumb(&photos_dir.join("keep.png"), &keep, "image").unwrap();
    assert!(inside.iter().all(|p| p.exists()) && keep.exists());

    remove_previews_under(&photos_dir, "d1", "Trip");
    assert!(inside.iter().all(|p| !p.exists()));
    assert!(keep.exists(), "another folder's previews are untouched");
}

#[test]
fn favorites_and_albums_live_on_drive() {
    let dir = tempfile::tempdir().unwrap();
    let photos_dir = dir.path().join("photos");
    std::fs::create_dir(&photos_dir).unwrap();
    let png = image::RgbaImage::from_pixel(4, 4, image::Rgba([2, 2, 2, 255]));
    png.save(photos_dir.join("x.png")).unwrap();
    scan("d1", &photos_dir).unwrap();

    set_favorite(&photos_dir, "u1", "x.png", true).unwrap();
    let mounts = vec![("d1".into(), photos_dir.clone())];
    let central = test_central();
    let filter = ListFilter {
        favorites_user: Some("u1".into()),
        user_id: Some("u1".into()),
        ..Default::default()
    };
    let page = list_photos(&mounts, None, &filter, 10, 0).unwrap();
    assert_eq!(page.items.len(), 1);
    assert!(page.items[0].favorited);

    let album = create_album(&central, "d1", "u1", "Trip").unwrap();
    add_album_items(&central, &album.id, &[("d1".into(), "x.png".into())]).unwrap();
    let empty_members = std::collections::HashMap::new();
    let albums = list_albums(&central, "u1", &empty_members, false).unwrap();
    assert_eq!(albums.len(), 1);
    assert_eq!(albums[0].item_count, 1);

    let in_album = super::list_photos(
        &central,
        &mounts,
        None,
        &ListFilter {
            album_membership: Some("any".into()),
            ..Default::default()
        },
        10,
        0,
    )
    .unwrap();
    assert_eq!(in_album.items.len(), 1);
    assert_eq!(in_album.items[0].path, "x.png");

    let not_in_album = super::list_photos(
        &central,
        &mounts,
        None,
        &ListFilter {
            album_membership: Some("none".into()),
            ..Default::default()
        },
        10,
        0,
    )
    .unwrap();
    assert!(not_in_album.items.is_empty());
}

#[test]
fn list_duplicates_groups_same_name_and_size() {
    let dir = tempfile::tempdir().unwrap();
    let photos_dir = dir.path().join("photos");
    std::fs::create_dir(&photos_dir).unwrap();
    let png = image::RgbaImage::from_pixel(4, 4, image::Rgba([2, 2, 2, 255]));
    png.save(photos_dir.join("copy.png")).unwrap();
    std::fs::create_dir(photos_dir.join("other")).unwrap();
    png.save(photos_dir.join("other/copy.png")).unwrap();
    let other = image::RgbaImage::from_pixel(4, 4, image::Rgba([9, 9, 9, 255]));
    other.save(photos_dir.join("unique.png")).unwrap();
    scan("d1", &photos_dir).unwrap();
    let mounts = vec![("d1".into(), photos_dir)];
    let groups = list_duplicates(&mounts, 50).unwrap();
    assert!(
        groups
            .iter()
            .any(|g| g.name == "copy.png" && g.items.len() == 2),
        "expected copy.png duplicate group, got {:?}",
        groups
    );
    assert!(!groups.iter().any(|g| g.name == "unique.png"));
}

#[test]
fn oversized_source_is_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("huge.bin.jpg");
    std::fs::write(&src, vec![0u8; 64]).unwrap();
    assert!(read_capped(&src, 10).is_err());
    assert!(read_capped(&src, 64).is_ok());
}

#[test]
fn merge_lists_across_drives() {
    let dir = tempfile::tempdir().unwrap();
    let a = dir.path().join("a");
    let b = dir.path().join("b");
    std::fs::create_dir(&a).unwrap();
    std::fs::create_dir(&b).unwrap();
    let png = image::RgbaImage::from_pixel(4, 4, image::Rgba([3, 3, 3, 255]));
    png.save(a.join("a.png")).unwrap();
    png.save(b.join("b.png")).unwrap();
    scan("da", &a).unwrap();
    scan("db", &b).unwrap();
    let mounts = vec![("da".into(), a), ("db".into(), b)];
    let page = list_photos(&mounts, None, &ListFilter::default(), 10, 0).unwrap();
    assert_eq!(page.items.len(), 2);
}

#[test]
fn paged_merge_across_drives_matches_one_full_sort() {
    let dir = tempfile::tempdir().unwrap();
    let mut mounts = Vec::new();
    // (path, mtime, taken_at): ties on the effective date and the same path
    // on both drives, so the per-drive LIMIT has to agree with the merge.
    let rows: [&[(&str, i64, i64)]; 2] = [
        &[
            ("a.jpg", 50, 0),
            ("b.jpg", 10, 40),
            ("c.jpg", 30, 0),
            ("same.jpg", 20, 0),
            ("d.jpg", 5, 20),
        ],
        &[
            ("e.jpg", 60, 0),
            ("same.jpg", 20, 0),
            ("f.jpg", 1, 30),
            ("g.jpg", 20, 0),
        ],
    ];
    for (i, drive_rows) in rows.iter().enumerate() {
        let id = format!("d{i}");
        let root = dir.path().join(&id);
        std::fs::create_dir(&root).unwrap();
        adopt(&root, &id);
        let conn = open_drive_db(&root).unwrap();
        for (path, mtime, taken) in drive_rows.iter() {
            conn.execute(
                "INSERT INTO photos (path, name, size, mtime, taken_at, kind)
                 VALUES (?1, ?1, 1, ?2, ?3, 'image')",
                params![path, mtime, taken],
            )
            .unwrap();
        }
        mounts.push((id, root));
    }
    let key = |p: &Photo| (p.drive_id.clone(), p.path.clone());
    let all = list_photos(&mounts, None, &ListFilter::default(), 100, 0).unwrap();
    assert_eq!(all.items.len(), 9);
    assert!(!all.has_more);
    let expected: Vec<_> = all.items.iter().map(key).collect();
    assert_eq!(
        expected.iter().map(|(_, p)| p.as_str()).collect::<Vec<_>>(),
        [
            "e.jpg", "a.jpg", "b.jpg", "c.jpg", "f.jpg", "d.jpg", "g.jpg", "same.jpg", "same.jpg"
        ]
    );
    for limit in 1..=4u32 {
        let mut got = Vec::new();
        let mut offset = 0;
        loop {
            let page = list_photos(&mounts, None, &ListFilter::default(), limit, offset).unwrap();
            got.extend(page.items.iter().map(key));
            assert_eq!(page.has_more, (page.next_offset as usize) < expected.len());
            if !page.has_more {
                break;
            }
            offset = page.next_offset;
        }
        assert_eq!(got, expected, "limit {limit}");
    }
}

#[test]
fn camera_make_model_indexed_and_filtered() {
    let dir = tempfile::tempdir().unwrap();
    let photos_dir = dir.path().join("photos");
    std::fs::create_dir(&photos_dir).unwrap();
    std::fs::write(
        photos_dir.join("canon.jpg"),
        crate::photos::exif::jpeg_with_exif("2020:01:02 03:04:05", Some("Canon"), Some("EOS R5")),
    )
    .unwrap();
    std::fs::write(
        photos_dir.join("nikon.jpg"),
        crate::photos::exif::jpeg_with_exif(
            "2020:02:03 04:05:06",
            Some("NIKON CORPORATION"),
            Some("NIKON D850"),
        ),
    )
    .unwrap();
    let png = image::RgbaImage::from_pixel(4, 4, image::Rgba([4, 4, 4, 255]));
    png.save(photos_dir.join("plain.png")).unwrap();
    scan("d1", &photos_dir).unwrap();
    let mounts = vec![("d1".into(), photos_dir.clone())];

    let cameras = list_cameras(&mounts, None, &|_, _| true).unwrap();
    assert!(
        cameras
            .iter()
            .any(|c| c.make == "Canon" && c.model == "EOS R5" && c.count >= 1),
        "expected Canon EOS R5 in {cameras:?}"
    );
    assert!(
        cameras
            .iter()
            .any(|c| c.make == "NIKON CORPORATION" && c.model == "NIKON D850" && c.count >= 1),
        "expected Nikon in {cameras:?}"
    );

    let filtered = list_photos(
        &mounts,
        None,
        &ListFilter {
            camera_make: Some("canon".into()),
            camera_model: Some("eos r5".into()),
            ..Default::default()
        },
        10,
        0,
    )
    .unwrap();
    assert_eq!(filtered.items.len(), 1);
    assert_eq!(filtered.items[0].name, "canon.jpg");
    assert_eq!(filtered.items[0].camera_make, "Canon");
    assert_eq!(filtered.items[0].camera_model, "EOS R5");

    let by_q = list_photos(
        &mounts,
        None,
        &ListFilter {
            q: Some("nikon".into()),
            ..Default::default()
        },
        10,
        0,
    )
    .unwrap();
    assert_eq!(by_q.items.len(), 1);
    assert_eq!(by_q.items[0].name, "nikon.jpg");
}

#[test]
fn list_cameras_respects_path_grants() {
    let dir = tempfile::tempdir().unwrap();
    let photos_dir = dir.path().join("photos");
    std::fs::create_dir_all(photos_dir.join("shared")).unwrap();
    std::fs::create_dir_all(photos_dir.join("secret")).unwrap();
    std::fs::write(
        photos_dir.join("shared/canon.jpg"),
        crate::photos::exif::jpeg_with_exif("2020:01:02 03:04:05", Some("Canon"), Some("EOS R5")),
    )
    .unwrap();
    std::fs::write(
        photos_dir.join("secret/nikon.jpg"),
        crate::photos::exif::jpeg_with_exif(
            "2020:02:03 04:05:06",
            Some("NIKON CORPORATION"),
            Some("NIKON D850"),
        ),
    )
    .unwrap();
    scan("d1", &photos_dir).unwrap();
    let mounts = vec![("d1".into(), photos_dir.clone())];
    let mut grants = std::collections::HashMap::new();
    grants.insert("d1".into(), vec!["shared".into()]);
    let cameras = list_cameras(&mounts, Some(&grants), &|_, _| true).unwrap();
    assert!(
        cameras
            .iter()
            .any(|c| c.make == "Canon" && c.model == "EOS R5"),
        "expected Canon under grant: {cameras:?}"
    );
    assert!(
        cameras
            .iter()
            .all(|c| !(c.make == "NIKON CORPORATION" && c.model == "NIKON D850")),
        "Nikon outside grant must not appear: {cameras:?}"
    );
}

#[test]
fn list_cameras_member_missing_drive_key_denies_all() {
    let dir = tempfile::tempdir().unwrap();
    let photos_dir = dir.path().join("photos");
    std::fs::create_dir(&photos_dir).unwrap();
    std::fs::write(
        photos_dir.join("canon.jpg"),
        crate::photos::exif::jpeg_with_exif("2020:01:02 03:04:05", Some("Canon"), Some("EOS R5")),
    )
    .unwrap();
    scan("d1", &photos_dir).unwrap();
    let mounts = vec![("d1".into(), photos_dir)];
    // Member map present but this drive has no entry — must not equal Admin None.
    let grants = std::collections::HashMap::new();
    let cameras = list_cameras(&mounts, Some(&grants), &|_, _| true).unwrap();
    assert!(
        cameras.is_empty(),
        "missing drive key under Some(grants) must deny: {cameras:?}"
    );
    let admin = list_cameras(&mounts, None, &|_, _| true).unwrap();
    assert!(
        admin
            .iter()
            .any(|c| c.make == "Canon" && c.model == "EOS R5"),
        "Admin None still sees cameras: {admin:?}"
    );
}

#[test]
fn list_albums_include_all_returns_every_album() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    adopt(root, "home");
    let central = test_central();
    let a = create_album(&central, "home", "u1", "Mine").unwrap();
    let b = create_album(&central, "home", "u2", "Theirs").unwrap();
    let empty = std::collections::HashMap::new();
    let member_view = list_albums(&central, "u1", &empty, false).unwrap();
    assert_eq!(member_view.len(), 1);
    assert_eq!(member_view[0].id, a.id);
    let admin_view = list_albums(&central, "u1", &empty, true).unwrap();
    assert_eq!(admin_view.len(), 2);
    assert!(admin_view.iter().any(|x| x.id == a.id));
    assert!(admin_view.iter().any(|x| x.id == b.id));

    // An access-member row on the other album makes it visible to u1.
    let mut member_ids = std::collections::HashMap::new();
    member_ids.insert(
        "home".to_string(),
        std::collections::HashSet::from([b.id.clone()]),
    );
    let joined = list_albums(&central, "u1", &member_ids, false).unwrap();
    assert_eq!(joined.len(), 2);
}

#[test]
fn list_photos_album_id_without_home_does_not_list_library() {
    let dir = tempfile::tempdir().unwrap();
    let photos_dir = dir.path().join("photos");
    std::fs::create_dir(&photos_dir).unwrap();
    let png = image::RgbaImage::from_pixel(4, 4, image::Rgba([3, 3, 3, 255]));
    png.save(photos_dir.join("private.png")).unwrap();
    png.save(photos_dir.join("shared.png")).unwrap();
    scan("d1", &photos_dir).unwrap();
    let central = test_central();
    let album = create_album(&central, "d1", "owner", "Shared").unwrap();
    add_album_items(&central, &album.id, &[("d1".into(), "shared.png".into())]).unwrap();
    let mounts = vec![("d1".into(), photos_dir)];

    let leaked = super::list_photos(
        &central,
        &mounts,
        None,
        &ListFilter {
            album_id: Some(album.id.clone()),
            album_home_drive: None,
            ..Default::default()
        },
        10,
        0,
    )
    .unwrap();
    assert!(
        leaked.items.is_empty(),
        "album_id without album home must not return the unfiltered library"
    );

    let scoped = super::list_photos(
        &central,
        &mounts,
        None,
        &ListFilter {
            album_id: Some(album.id.clone()),
            album_home_drive: Some("d1".into()),
            ..Default::default()
        },
        10,
        0,
    )
    .unwrap();
    assert_eq!(scoped.items.len(), 1);
    assert_eq!(scoped.items[0].path, "shared.png");
}

#[test]
fn rich_exif_filters_and_facets() {
    let dir = tempfile::tempdir().unwrap();
    let photos_dir = dir.path().join("photos");
    std::fs::create_dir(&photos_dir).unwrap();
    std::fs::write(
        photos_dir.join("canon.jpg"),
        crate::photos::exif::jpeg_with_rich_exif(crate::photos::exif::RichExifOpts {
            datetime: "2020:01:02 15:04:05",
            make: Some("Canon"),
            model: Some("EOS R5"),
            lens: Some("RF50mm F1.2 L USM"),
            iso: Some(800),
            focal_num: Some(50),
            focal_den: Some(1),
            flash: Some(1),
        }),
    )
    .unwrap();
    std::fs::write(
        photos_dir.join("phone.jpg"),
        crate::photos::exif::jpeg_with_exif("2020:03:04 05:06:07", Some("Apple"), Some("iPhone")),
    )
    .unwrap();
    let wide = image::RgbaImage::from_pixel(200, 100, image::Rgba([5, 5, 5, 255]));
    wide.save(photos_dir.join("wide.png")).unwrap();

    scan("d1", &photos_dir).unwrap();
    let mounts = vec![("d1".into(), photos_dir.clone())];

    let facets = list_filter_facets(&mounts, None, &|_, _| true).unwrap();
    assert!(
        facets
            .lenses
            .iter()
            .any(|l| l.lens.contains("RF50mm") && l.count >= 1),
        "expected lens facet in {:?}",
        facets.lenses
    );
    assert!(
        facets
            .formats
            .iter()
            .any(|f| f.ext == "jpg" && f.count >= 1),
        "expected jpg format in {:?}",
        facets.formats
    );
    assert!(
        facets
            .formats
            .iter()
            .any(|f| f.ext == "png" && f.count >= 1),
        "expected png format in {:?}",
        facets.formats
    );
    let iso = facets.iso_range.expect("iso_range");
    assert!(iso.min <= 800.0 && iso.max >= 800.0);
    let focal = facets.focal_range.expect("focal_range");
    assert!((focal.min - 50.0).abs() < 0.01);

    let by_lens = list_photos(
        &mounts,
        None,
        &ListFilter {
            lens: Some("RF50mm F1.2 L USM".into()),
            ..Default::default()
        },
        10,
        0,
    )
    .unwrap();
    assert_eq!(by_lens.items.len(), 1);
    assert_eq!(by_lens.items[0].iso, 800);
    assert!((by_lens.items[0].focal_mm - 50.0).abs() < 0.01);
    assert_eq!(by_lens.items[0].flash, 1);

    let by_iso = list_photos(
        &mounts,
        None,
        &ListFilter {
            iso_min: Some(400),
            iso_max: Some(1600),
            ..Default::default()
        },
        10,
        0,
    )
    .unwrap();
    assert_eq!(by_iso.items.len(), 1);

    let by_flash = list_photos(
        &mounts,
        None,
        &ListFilter {
            flash: Some(1),
            ..Default::default()
        },
        10,
        0,
    )
    .unwrap();
    assert_eq!(by_flash.items.len(), 1);

    let landscape = list_photos(
        &mounts,
        None,
        &ListFilter {
            orientation: Some("landscape".into()),
            ..Default::default()
        },
        10,
        0,
    )
    .unwrap();
    assert!(
        landscape.items.iter().any(|p| p.name == "wide.png"),
        "landscape filter missed wide.png: {:?}",
        landscape.items.iter().map(|p| &p.name).collect::<Vec<_>>()
    );

    let pngs = list_photos(
        &mounts,
        None,
        &ListFilter {
            format: Some("png".into()),
            ..Default::default()
        },
        10,
        0,
    )
    .unwrap();
    assert_eq!(pngs.items.len(), 1);
    assert_eq!(pngs.items[0].name, "wide.png");

    let afternoon = list_photos(
        &mounts,
        None,
        &ListFilter {
            hour_from: Some(14),
            hour_to: Some(16),
            ..Default::default()
        },
        10,
        0,
    )
    .unwrap();
    assert!(
        afternoon.items.iter().any(|p| p.name == "canon.jpg"),
        "hour filter missed canon.jpg"
    );

    let undated = list_photos(
        &mounts,
        None,
        &ListFilter {
            undated: Some(true),
            ..Default::default()
        },
        10,
        0,
    )
    .unwrap();
    assert!(
        undated.items.iter().any(|p| p.name == "wide.png"),
        "undated should include PNG without EXIF date"
    );
}

#[test]
fn allocate_contrib_dir_avoids_collisions_and_persists() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    adopt(root, "d1");
    let central = test_central();
    let album1 = create_album(&central, "d1", "user1", "Trip to Paris").unwrap();
    assert!(album1.contrib_path.is_empty(), "starts empty");

    // 1. Initial allocation creates "Shared Photos/Trip to Paris"
    let p1 = allocate_contrib_dir(root, &central, &album1.id, &album1.name).unwrap();
    assert_eq!(p1, "Shared Photos/Trip to Paris");
    assert!(root.join(&p1).is_dir());

    // Calling again reuses the existing path
    let p1_again = allocate_contrib_dir(root, &central, &album1.id, &album1.name).unwrap();
    assert_eq!(p1_again, p1);

    // 2. Pre-create a folder "Shared Photos/Summer Fun" by a user before album2 allocates it
    std::fs::create_dir_all(root.join("Shared Photos/Summer Fun")).unwrap();
    let album2 = create_album(&central, "d1", "user1", "Summer Fun").unwrap();
    let p2 = allocate_contrib_dir(root, &central, &album2.id, &album2.name).unwrap();
    assert_eq!(
        p2, "Shared Photos/Summer Fun (2)",
        "must not hijack pre-existing user folder"
    );
    assert!(root.join(&p2).is_dir());

    // 3. Pre-create modifier (3), so album3 jumps to (4)
    std::fs::create_dir_all(root.join("Shared Photos/Summer Fun (3)")).unwrap();
    let album3 = create_album(&central, "d1", "user1", "Summer Fun").unwrap();
    let p3 = allocate_contrib_dir(root, &central, &album3.id, &album3.name).unwrap();
    assert_eq!(p3, "Shared Photos/Summer Fun (4)");
    assert!(root.join(&p3).is_dir());
}

#[test]
#[cfg(unix)]
fn allocate_contrib_dir_never_writes_through_symlinks() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    adopt(root, "d1");
    let central = test_central();
    let album = create_album(&central, "d1", "user1", "Trip").unwrap();

    // A planted symlink where a path component should be: "Shared
    // Photos" points outside the contrib namespace. Allocation must
    // refuse to create inside the target rather than follow the link.
    let outside = dir.path().join("elsewhere");
    std::fs::create_dir_all(&outside).unwrap();
    std::os::unix::fs::symlink(&outside, root.join("Shared Photos")).unwrap();
    let err = allocate_contrib_dir(root, &central, &album.id, &album.name)
        .expect_err("symlinked contrib parent must not be followed");
    let _ = err; // any refusal is correct — the target must stay empty
    assert!(
        std::fs::read_dir(&outside).unwrap().next().is_none(),
        "nothing may be created through the planted symlink"
    );

    // A stored contrib path later replaced by a symlink is refused too.
    std::fs::remove_file(root.join("Shared Photos")).unwrap();
    let path = allocate_contrib_dir(root, &central, &album.id, &album.name).unwrap();
    let legit = root.join(&path);
    std::fs::remove_dir_all(&legit).unwrap();
    let hijack = dir.path().join("hijack");
    std::fs::create_dir_all(&hijack).unwrap();
    std::os::unix::fs::symlink(&hijack, &legit).unwrap();
    assert!(
        allocate_contrib_dir(root, &central, &album.id, &album.name).is_err(),
        "contrib dir swapped for a symlink must not be reused"
    );
}

#[test]
fn sniff_media_file_tells_real_media_from_markup() {
    let dir = tempfile::tempdir().unwrap();
    let jpg = dir.path().join("a.jpg");
    std::fs::write(&jpg, [0xFF, 0xD8, 0xFF, 0xE0, 0x00]).unwrap();
    assert!(sniff_media_file(&jpg));

    // HTML bytes named like a photo — the extension lies.
    let fake = dir.path().join("party.jpg");
    std::fs::write(&fake, b"<html><body>not a photo</body></html>").unwrap();
    assert!(!sniff_media_file(&fake));

    let mp4 = dir.path().join("clip.mp4");
    std::fs::write(&mp4, b"\x00\x00\x00\x18ftypisom\x00\x00\x00\x00").unwrap();
    assert!(sniff_media_file(&mp4));

    assert!(!sniff_media_file(&dir.path().join("missing.jpg")));
}

#[test]
fn index_one_rejects_markup_named_as_media() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    adopt(root, "d1");
    // A contribution upload that is really markup must not index.
    std::fs::write(root.join("party.jpg"), b"<html><body>x</body></html>").unwrap();
    assert!(
        index_one("d1", root, "party.jpg").unwrap().is_none(),
        "renamed markup must not be accepted as a photo"
    );
    // A real image still indexes.
    let img = image::RgbImage::from_pixel(4, 4, image::Rgb([1, 2, 3]));
    img.save(root.join("ok.jpg")).unwrap();
    assert!(index_one("d1", root, "ok.jpg").unwrap().is_some());
}

#[test]
fn write_items_zip_dedupes_names_and_skips_luna_files() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let a = root.join("a");
    let b = root.join("b");
    std::fs::create_dir_all(&a).unwrap();
    std::fs::create_dir_all(&b).unwrap();
    std::fs::write(a.join("same.jpg"), b"aaa").unwrap();
    std::fs::write(b.join("same.jpg"), b"bbbb").unwrap();
    // A file sitting inside Luna's namespace — never pack it.
    let prefix = luna_core::marker::pick_prefix(root).unwrap();
    let internal_dir = root.join(format!("{prefix}-trash/entry"));
    std::fs::create_dir_all(&internal_dir).unwrap();
    let private = internal_dir.join("private.jpg");
    std::fs::write(&private, b"secret").unwrap();

    let zip_path = root.join("out.zip");
    let file = std::fs::File::create(&zip_path).unwrap();
    let n = write_items_zip(
        &[
            ("same.jpg".into(), a.join("same.jpg")),
            ("same.jpg".into(), b.join("same.jpg")),
            ("private.jpg".into(), private),
        ],
        file,
        10,
    )
    .unwrap();
    assert_eq!(n, 2, "the file inside Luna's namespace must be skipped");

    let archive = std::fs::File::open(&zip_path).unwrap();
    let mut zip = zip::ZipArchive::new(archive).unwrap();
    let names: Vec<String> = (0..zip.len())
        .map(|i| {
            zip.by_index(i)
                .unwrap()
                .name()
                .expect("ZIP entry name is valid UTF-8")
                .to_string()
        })
        .collect();
    assert!(names.contains(&"same.jpg".to_string()));
    assert!(
        names
            .iter()
            .any(|n| n.starts_with("same (") && n.ends_with(").jpg")),
        "duplicate basename must be made unique, got {names:?}"
    );
    assert!(
        !names.iter().any(|n| n.contains("private")),
        "Luna-internal file must not appear in the zip"
    );
}

#[test]
fn place_label_for_nearest_city_or_coords() {
    assert_eq!(place_label_for(48.86, 2.35), "Paris");
    assert_eq!(place_label_for(40.71, -74.01), "New York City");
    let remote = place_label_for(0.0, 0.0);
    assert!(
        remote.contains('°'),
        "expected coordinate fallback, got {remote}"
    );
}

#[test]
fn q_resolves_places_dates_kinds_and_albums() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    adopt(root, "d1");
    {
        let conn = open_drive_db(root).unwrap();
        // (path, taken_at, kind, lat, lon, city, region, country)
        type PhotoRow = (
            &'static str,
            i64,
            &'static str,
            Option<f64>,
            Option<f64>,
            &'static str,
            &'static str,
            &'static str,
        );
        let rows: &[PhotoRow] = &[
            (
                "seattle.jpg",
                1_694_736_000,
                "image",
                Some(47.61),
                Some(-122.33),
                "Seattle",
                "Washington",
                "United States",
            ),
            (
                "bend.jpg",
                1_665_792_000,
                "image",
                Some(44.06),
                Some(-121.31),
                "Bend",
                "Oregon",
                "United States",
            ),
            (
                "bkk.jpg",
                1_703_462_400,
                "image",
                Some(13.75),
                Some(100.50),
                "Bangkok",
                "Bangkok",
                "Thailand",
            ),
            ("clip.mp4", 1_694_736_000, "video", None, None, "", "", ""),
            ("plain.jpg", 1_694_736_000, "image", None, None, "", "", ""),
        ];
        for (path, taken, kind, lat, lon, city, region, country) in rows {
            conn.execute(
                "INSERT INTO photos
                 (path, name, size, mtime, taken_at, kind, lat, lon,
                  place_label, place_city, place_region, place_country)
                 VALUES (?1, ?1, 100, ?2, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8)",
                params![path, taken, kind, lat, lon, city, region, country],
            )
            .unwrap();
        }
    }
    let central = test_central();
    let album = create_album(&central, "d1", "u1", "Camping Trip").unwrap();
    add_album_items(&central, &album.id, &[("d1".into(), "seattle.jpg".into())]).unwrap();

    let mounts = vec![("d1".into(), root.to_path_buf())];
    let names = |q: &str| -> Vec<String> {
        super::list_photos(
            &central,
            &mounts,
            None,
            &ListFilter {
                q: Some(q.into()),
                ..Default::default()
            },
            50,
            0,
        )
        .unwrap()
        .items
        .iter()
        .map(|p| p.path.clone())
        .collect()
    };

    assert_eq!(names("seattle"), ["seattle.jpg"]);
    assert_eq!(names("oregon"), ["bend.jpg"]);
    assert_eq!(names("thailand"), ["bkk.jpg"]);
    assert_eq!(names("videos"), ["clip.mp4"]);
    assert_eq!(names("christmas"), ["bkk.jpg"]);
    assert_eq!(names("september"), ["clip.mp4", "plain.jpg", "seattle.jpg"]);
    assert_eq!(names("2022"), ["bend.jpg"]);
    assert_eq!(names("no location"), ["clip.mp4", "plain.jpg"]);
    assert_eq!(names("camping trip"), ["seattle.jpg"]);
    // A resolved place keeps its text fallback: files named after a place
    // match even with no GPS.
    assert_eq!(names("bend"), ["bend.jpg"]);
    assert_eq!(names("nowhereville"), Vec::<String>::new());
}

#[test]
fn q_parses_natural_language_dates() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    adopt(root, "d1");
    {
        let conn = open_drive_db(root).unwrap();
        let rows: &[(&str, i64)] = &[
            ("sep19-2023.jpg", 1_695_081_600),  // 2023-09-19 UTC
            ("sep19-2024.jpg", 1_726_704_000),  // 2024-09-19 UTC
            ("sep20-2024.jpg", 1_726_790_400),  // 2024-09-20 UTC
            ("easter-2024.jpg", 1_711_843_200), // 2024-03-31 UTC
        ];
        for (path, taken) in rows {
            conn.execute(
                "INSERT INTO photos (path, name, size, mtime, taken_at, kind)
                 VALUES (?1, ?1, 100, ?2, ?2, 'image')",
                params![path, taken],
            )
            .unwrap();
        }
    }
    let mounts = vec![("d1".into(), root.to_path_buf())];
    let names = |q: &str| -> Vec<String> {
        let mut v: Vec<String> = list_photos(
            &mounts,
            None,
            &ListFilter {
                q: Some(q.into()),
                ..Default::default()
            },
            50,
            0,
        )
        .unwrap()
        .items
        .iter()
        .map(|p| p.path.clone())
        .collect();
        v.sort();
        v
    };

    // "september 19" is month+day, not a filename substring — every
    // year's Sep 19 matches.
    let sep19 = ["sep19-2023.jpg", "sep19-2024.jpg"];
    assert_eq!(names("september 19"), sep19);
    assert_eq!(names("sep 19th"), sep19);
    assert_eq!(names("the 19th of september"), sep19);
    assert_eq!(names("the 19th"), sep19);
    assert_eq!(names("9/19"), sep19);
    // With a year it narrows to one date.
    assert_eq!(names("september 19 2024"), ["sep19-2024.jpg"]);
    assert_eq!(names("19/9/2024"), ["sep19-2024.jpg"]);
    assert_eq!(names("easter 2024"), ["easter-2024.jpg"]);
}

#[test]
fn month_day_matches_same_day_across_years() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    adopt(root, "d1");
    {
        let conn = open_drive_db(root).unwrap();
        // (path, mtime, taken_at) — same UTC month-day across years, one
        // neighbor day, and an undated row whose mtime falls on the day.
        let rows: &[(&str, i64, i64)] = &[
            ("pi-2022.jpg", 1_647_216_000, 1_647_216_000), // 2022-03-14 UTC
            ("pi-2024.jpg", 1_710_417_600, 1_710_417_600), // 2024-03-14 12:00 UTC
            ("other.jpg", 1_678_838_400, 1_678_838_400),   // 2023-03-15 UTC
            ("undated.png", 1_710_374_400, 0),             // mtime 2024-03-14
        ];
        for (path, mtime, taken) in rows {
            conn.execute(
                "INSERT INTO photos (path, name, size, mtime, taken_at, kind)
                 VALUES (?1, ?1, 100, ?2, ?3, 'image')",
                params![path, mtime, taken],
            )
            .unwrap();
        }
    }
    let mounts = vec![("d1".into(), root.to_path_buf())];
    let paths = |month_day: Option<&str>| -> Vec<String> {
        let mut v: Vec<String> = list_photos(
            &mounts,
            None,
            &ListFilter {
                month_day: month_day.map(str::to_string),
                ..Default::default()
            },
            50,
            0,
        )
        .unwrap()
        .items
        .iter()
        .map(|p| p.path.clone())
        .collect();
        v.sort();
        v
    };

    assert_eq!(
        paths(Some("03-14")),
        ["pi-2022.jpg", "pi-2024.jpg", "undated.png"]
    );
    assert_eq!(paths(Some("03-15")), ["other.jpg"]);
    // Garbage is ignored rather than narrowing the list to nothing.
    assert_eq!(
        paths(Some("3-14")).len(),
        4,
        "invalid month_day must not filter"
    );
    assert_eq!(paths(Some("13-40")).len(), 4);
    assert_eq!(paths(None).len(), 4);
}

#[test]
fn add_album_items_sets_cover_drive_id() {
    let dir = tempfile::tempdir().unwrap();
    let photos_dir = dir.path().join("photos");
    std::fs::create_dir(&photos_dir).unwrap();
    let png = image::RgbaImage::from_pixel(4, 4, image::Rgba([2, 2, 2, 255]));
    png.save(photos_dir.join("x.png")).unwrap();
    scan("d1", &photos_dir).unwrap();
    let central = test_central();
    let album = create_album(&central, "d1", "u1", "Trip").unwrap();
    add_album_items(&central, &album.id, &[("d1".into(), "x.png".into())]).unwrap();
    let got = get_album(&central, "d1", &album.id).unwrap().unwrap();
    assert_eq!(got.cover_path, "x.png");
    assert_eq!(got.cover_drive_id, "d1");
    assert!(!got.cover_thumb.is_empty());
    remove_album_item(&central, &album.id, "d1", "x.png").unwrap();
    let cleared = get_album(&central, "d1", &album.id).unwrap().unwrap();
    assert!(cleared.cover_path.is_empty());
    assert!(cleared.cover_drive_id.is_empty());
}

#[test]
fn update_album_sets_cover() {
    let dir = tempfile::tempdir().unwrap();
    let photos_dir = dir.path().join("photos");
    std::fs::create_dir(&photos_dir).unwrap();
    let png = image::RgbaImage::from_pixel(4, 4, image::Rgba([3, 3, 3, 255]));
    png.save(photos_dir.join("cover.png")).unwrap();
    scan("d1", &photos_dir).unwrap();
    let central = test_central();
    let album = create_album(&central, "d1", "u1", "Trip").unwrap();
    add_album_items(&central, &album.id, &[("d1".into(), "cover.png".into())]).unwrap();
    update_album(
        &central,
        &album.id,
        None,
        Some(("d1".into(), "cover.png".into())),
    )
    .unwrap();
    let got = get_album(&central, "d1", &album.id).unwrap().unwrap();
    assert_eq!(got.cover_path, "cover.png");
    assert_eq!(got.cover_drive_id, "d1");
}

#[test]
fn scan_writes_no_thumbnails_and_a_full_view_upgrades_a_preview() {
    use super::preview::tests::{jpeg, photo};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("photos");
    std::fs::create_dir_all(&root).unwrap();
    // A sideways phone-style shot with a 480×360 embedded preview.
    std::fs::write(
        root.join("side.jpg"),
        photo(&jpeg(1600, 1200), 6, None, Some(&jpeg(480, 360))),
    )
    .unwrap();
    std::fs::write(
        root.join("camera.jpg"),
        photo(&jpeg(1600, 1200), 1, None, Some(&jpeg(800, 600))),
    )
    .unwrap();

    let report = scan("d1", &root).unwrap();
    assert_eq!((report.found, report.thumbnailed), (2, 0));
    let mounts = vec![("d1".into(), root.clone())];
    let page = list_photos(&mounts, None, &ListFilter::default(), 10, 0).unwrap();
    let side = page.items.iter().find(|p| p.path == "side.jpg").unwrap();
    assert_eq!(
        (side.width, side.height),
        (1200, 1600),
        "the size as it shows comes from the header"
    );
    assert!(!side.thumb.is_empty() && !side.thumb.contains("q=preview"));
    let camera = page.items.iter().find(|p| p.path == "camera.jpg").unwrap();
    assert!(!camera.thumb.is_empty() && !camera.thumb.contains("q=preview"));
    let dest = thumb_path(&root, "d1", "side.jpg").unwrap();
    assert!(!dest.exists(), "the scan must not decode a thumbnail");

    // An older cached preview thumbnail: the URL changes and a full view
    // upgrades it to full quality.
    let side_src = root.join("side.jpg");
    let (_, _, made, quality) = ensure_thumb_first(&side_src, &dest, "image").unwrap();
    assert!(made && quality == THUMB_PREVIEW);
    record_thumb(&root, "side.jpg", 1200, 1600, THUMB_PREVIEW).unwrap();
    assert_eq!(image::image_dimensions(&dest).unwrap(), (360, 480));
    let page = list_photos(&mounts, None, &ListFilter::default(), 10, 0).unwrap();
    let side = page.items.iter().find(|p| p.path == "side.jpg").unwrap();
    assert!(side.thumb.ends_with("&q=preview"), "{}", side.thumb);

    ensure_full_thumb("d1", &root, "side.jpg").unwrap();
    assert_eq!(image::image_dimensions(&dest).unwrap(), (480, 640));
    let page = list_photos(&mounts, None, &ListFilter::default(), 10, 0).unwrap();
    let side = page.items.iter().find(|p| p.path == "side.jpg").unwrap();
    assert_eq!((side.width, side.height), (1200, 1600));
    assert!(!side.thumb.contains("q=preview"));
}

#[test]
fn a_thumbnail_on_disk_counts_as_full_only_when_it_fills_the_box() {
    let dir = tempfile::tempdir().unwrap();
    let small = dir.path().join("small.jpg");
    image::RgbImage::new(320, 240).save(&small).unwrap();
    let big = dir.path().join("big.jpg");
    image::RgbImage::new(640, 480).save(&big).unwrap();
    assert_eq!(existing_thumb_quality(&small), THUMB_PREVIEW);
    assert_eq!(existing_thumb_quality(&big), THUMB_FULL);
    use image::metadata::Orientation;
    assert_eq!(
        displayed_size(4032, 3024, Orientation::Rotate90),
        (3024, 4032)
    );
    assert_eq!(
        displayed_size(4032, 3024, Orientation::FlipHorizontal),
        (4032, 3024)
    );
}

fn thumb_of(src: &Path) -> (u32, u32, image::DynamicImage) {
    let dest = src.with_file_name(format!(
        "{}.thumb.jpg",
        src.file_name().unwrap().to_string_lossy()
    ));
    let (w, h, made) = ensure_thumb(src, &dest, "image").unwrap();
    assert!(made, "{} got no thumbnail", src.display());
    let thumb = image::open(&dest).unwrap();
    assert!(thumb.width().max(thumb.height()) <= THUMB_MAX);
    (w, h, thumb)
}

#[test]
fn thumbnails_webp_bmp_and_tiff_stills() {
    let dir = tempfile::tempdir().unwrap();
    let rgb = image::RgbImage::from_pixel(1200, 800, image::Rgb([90, 140, 200]));
    for name in ["a.bmp", "a.tif", "a.tiff"] {
        let src = dir.path().join(name);
        rgb.save(&src).unwrap();
        let (w, h, thumb) = thumb_of(&src);
        assert_eq!((w, h), (1200, 800), "{name}");
        assert_eq!((thumb.width(), thumb.height()), (640, 427), "{name}");
    }
    // Lossy and lossless are different bitstreams; both decode through libwebp.
    let lossy = webp::Encoder::from_rgb(rgb.as_raw(), 1200, 800).encode(80.0);
    let src = dir.path().join("lossy.webp");
    std::fs::write(&src, &*lossy).unwrap();
    assert_eq!(thumb_of(&src).0, 1200);
    let src = dir.path().join("lossless.webp");
    rgb.save(&src).unwrap();
    assert_eq!(thumb_of(&src).1, 800);
}

#[test]
fn thumbnails_a_16_bit_tiff_scan() {
    let dir = tempfile::tempdir().unwrap();
    let src = dir.path().join("scan.tiff");
    image::ImageBuffer::<image::Rgb<u16>, Vec<u16>>::from_pixel(
        900,
        600,
        image::Rgb([30000, 40000, 50000]),
    )
    .save(&src)
    .unwrap();
    let (w, h, _) = thumb_of(&src);
    assert_eq!((w, h), (900, 600));
}

#[test]
fn thumbnails_a_camera_raw_from_its_stored_picture_and_turns_it_upright() {
    let dir = tempfile::tempdir().unwrap();
    let big = preview::tests::jpeg(1600, 1066);
    let small = preview::tests::jpeg(160, 120);
    // Orientation 6: the camera was held upright, the sensor lies sideways.
    let raw = raw::tests::tiff_with_previews([0x2A, 0], 6, &big, &small);
    for name in ["IMG_1.NEF", "IMG_2.dng", "IMG_3.arw"] {
        let src = dir.path().join(name);
        std::fs::write(&src, &raw).unwrap();
        let (w, h, thumb) = thumb_of(&src);
        assert_eq!((w, h), (1066, 1600), "{name} is reported as it shows");
        assert!(thumb.height() > thumb.width(), "{name} stands upright");
    }
    let empty = dir.path().join("empty.cr2");
    std::fs::write(&empty, b"II*\0\x08\0\0\0\0\0\0\0\0\0").unwrap();
    assert!(ensure_thumb(&empty, &dir.path().join("e.jpg"), "image").is_err());
}

#[test]
fn photos_take_every_common_still_extension_in_any_case() {
    for name in [
        "a.JPG", "a.jpe", "a.jfif", "a.PNG", "a.apng", "a.gif", "a.WebP", "a.avif", "a.bmp",
        "a.TIF", "a.tiff", "a.heic", "a.HEIF", "a.hif", "a.CR3", "a.nef", "a.RAF", "a.orf",
    ] {
        assert!(is_image(Path::new(name)), "{name}");
        assert!(is_media(Path::new(name)), "{name}");
    }
    for name in ["a.svg", "a.ico", "a.txt", "a.html", "a.mp4"] {
        assert!(!is_image(Path::new(name)), "{name}");
    }
    // Browsers show these as they are; everything else gets a made preview.
    for name in ["a.jpg", "a.webp", "a.avif", "a.bmp", "a.png", "a.gif"] {
        assert!(!needs_browser_preview(Path::new(name)), "{name}");
    }
    for name in ["a.heic", "a.tiff", "a.cr2", "a.dng", "a.raf"] {
        assert!(needs_browser_preview(Path::new(name)), "{name}");
    }
}

#[test]
fn the_upload_gate_knows_the_new_formats_and_still_refuses_markup() {
    assert!(sniff_media_bytes(b"RIFF\x24\0\0\0WEBPVP8 "));
    assert!(!sniff_media_bytes(b"RIFF\x24\0\0\0WAVEfmt "));
    assert!(sniff_media_bytes(b"BM\x36\0\x0c\0\0\0\0\0\0\0"));
    assert!(sniff_media_bytes(b"II*\0\x08\0\0\0\0\0"));
    assert!(sniff_media_bytes(b"MM\0*\0\0\0\x08\0\0"));
    assert!(sniff_media_bytes(b"IIRO\x08\0\0\0\0\0\0\0"));
    assert!(sniff_media_bytes(b"FUJIFILMCCD-RAW 0201FF"));
    assert!(sniff_media_bytes(b"\0\0\0\x1cftypavif\0\0\0\0"));
    assert!(!sniff_media_bytes(
        b"<svg xmlns=\"http://www.w3.org/2000/svg\">"
    ));
    assert!(!sniff_media_bytes(b"<!doctype html><script>"));
}

#[test]
fn format_filter_counts_aliases_together() {
    assert_eq!(normalize_format_ext("JPEG"), "jpg");
    assert_eq!(normalize_format_ext(".jfif"), "jpg");
    assert_eq!(normalize_format_ext("tif"), "tiff");
}

#[test]
fn a_marked_folder_and_its_subfolders_stay_out_of_the_gallery() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let img = image::RgbImage::from_pixel(4, 4, image::Rgb([1, 2, 3]));
    std::fs::create_dir_all(root.join("Trips/Spain")).unwrap();
    std::fs::create_dir_all(root.join("Scans")).unwrap();
    img.save(root.join("Trips/beach.jpg")).unwrap();
    img.save(root.join("Trips/Spain/plaza.jpg")).unwrap();
    img.save(root.join("Scans/receipt.jpg")).unwrap();

    assert!(!rel_excluded(root, "Trips/beach.jpg"));
    set_folder_excluded(root, "Trips", true).unwrap();
    assert!(root.join("Trips").join(NO_MEDIA_MARKER).exists());
    assert!(rel_excluded(root, "Trips/beach.jpg"));
    assert!(rel_excluded(root, "Trips/Spain/plaza.jpg"));
    assert!(!rel_excluded(root, "Scans/receipt.jpg"));
    // A live-indexed photo in a marked folder is refused too.
    assert!(
        index_one_meta("d1", root, "Trips/beach.jpg")
            .unwrap()
            .is_none()
    );

    set_folder_excluded(root, "Trips", false).unwrap();
    assert!(!rel_excluded(root, "Trips/Spain/plaza.jpg"));
    // Turning it off twice is not an error.
    set_folder_excluded(root, "Trips", false).unwrap();
}

#[test]
fn a_search_marker_keeps_a_folder_out_of_search_and_visible_in_photos() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    adopt(root, "d1");
    let img = image::RgbImage::from_pixel(4, 4, image::Rgb([1, 2, 3]));
    std::fs::create_dir_all(root.join("Trips/Spain")).unwrap();
    std::fs::create_dir_all(root.join("Scans")).unwrap();
    img.save(root.join("Trips/beach.jpg")).unwrap();
    img.save(root.join("Scans/receipt.jpg")).unwrap();

    set_folder_index_excluded(root, "Trips", true).unwrap();
    assert!(root.join("Trips").join(NO_INDEX_MARKER).exists());
    assert!(folder_index_excluded(&root.join("Trips")));
    assert!(!folder_excluded(&root.join("Trips")));
    assert!(rel_dir_index_excluded(root, "Trips/Spain"));
    for part in [IndexPart::Search, IndexPart::Ocr] {
        assert!(
            excluded_from(root, "Trips/Spain/beach.jpg", part),
            "{part:?}"
        );
    }
    assert!(!rel_excluded(root, "Trips/Spain/beach.jpg"));
    assert!(!excluded_from(root, "Scans/receipt.jpg", IndexPart::Search));
    assert!(!excluded_from(root, "Scans/receipt.jpg", IndexPart::Photos));
    assert!(
        index_one_meta("d1", root, "Trips/beach.jpg")
            .unwrap()
            .is_some()
    );

    // The gallery-only marker leaves search and OCR alone.
    set_folder_index_excluded(root, "Trips", false).unwrap();
    set_folder_excluded(root, "Trips", true).unwrap();
    assert!(excluded_from(root, "Trips/beach.jpg", IndexPart::Photos));
    assert!(!excluded_from(root, "Trips/beach.jpg", IndexPart::Search));
    assert!(!excluded_from(root, "Trips/beach.jpg", IndexPart::Ocr));

    set_folder_excluded(root, "Trips", false).unwrap();
    assert!(!excluded_from(root, "Trips/beach.jpg", IndexPart::Photos));
}

#[test]
fn an_email_backup_follows_its_own_indexing_switches() {
    use crate::mailbak::store::{Settings, Store};

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::fs::create_dir(root.join("Mail")).unwrap();
    let path = root.join("Mail/Fastmail.lunamailbak");
    let mut store = Store::open(&path).unwrap();
    store
        .save_settings(&Settings {
            index_search: false,
            index_ocr: true,
            index_photos: false,
            ..Default::default()
        })
        .unwrap();
    drop(store);

    let mail = "Mail/Fastmail.lunamailbak/Inbox/981/quote.pdf";
    assert!(excluded_from(root, mail, IndexPart::Search));
    assert!(!excluded_from(root, mail, IndexPart::Ocr));
    assert!(excluded_from(root, mail, IndexPart::Photos));
    // The backup file itself follows the same switches.
    assert!(excluded_from(
        root,
        "Mail/Fastmail.lunamailbak",
        IndexPart::Search
    ));
    assert!(!excluded_from(
        root,
        "Mail/Fastmail.lunamailbak",
        IndexPart::Ocr
    ));

    let switches = backup_indexing(root, "Mail/Fastmail.lunamailbak").expect("the switches");
    assert!(!switches.allows(IndexPart::Search));
    assert!(switches.allows(IndexPart::Ocr));
    assert!(!switches.allows(IndexPart::Photos));

    // A marker above the backup keeps all of its mail out.
    set_folder_index_excluded(root, "Mail", true).unwrap();
    assert!(excluded_from(root, mail, IndexPart::Ocr));
    set_folder_index_excluded(root, "Mail", false).unwrap();
    assert!(!excluded_from(root, mail, IndexPart::Ocr));

    // A file that is not a backup has no switches.
    assert!(backup_indexing(root, "Mail/notes.txt").is_none());
}

#[test]
fn a_drive_scan_leaves_attachment_photos_for_the_container_pass() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    adopt(root, "d1");
    {
        let conn = open_drive_db(root).unwrap();
        conn.execute(
            "INSERT INTO photos (path, name, size, mtime, taken_at, kind)
             VALUES (?1, ?2, 100, 1, 1, 'image')",
            params!["Fastmail.lunamailbak/Inbox/981/kitchen.jpg", "kitchen.jpg"],
        )
        .unwrap();
    }

    let report = scan("d1", root).unwrap();
    assert_eq!(report.pruned, 0);
    let left: i64 = open_drive_db(root)
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM photos WHERE path LIKE 'Fastmail.lunamailbak/%'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(left, 1, "the container pass owns that row");
}

#[test]
fn photo_search_splits_quick_and_full_and_ranks_by_match() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    adopt(root, "d1");
    {
        let conn = open_drive_db(root).unwrap();
        let rows: &[(&str, i64)] = &[
            ("dog.jpg", 1_700_000_000),
            ("beach.jpg", 1_700_000_200),
            ("receipt.jpg", 1_700_000_500),
        ];
        for (path, taken) in rows {
            conn.execute(
                "INSERT INTO photos (path, name, size, mtime, taken_at, kind)
                 VALUES (?1, ?1, 5, 1, ?2, 'image')",
                params![path, taken],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO index_entries (drive_id, parent, name, kind, size, modified, hidden)
                 VALUES ('d1', '', ?1, 'file', 5, 1, 0)",
                params![path],
            )
            .unwrap();
            let file = crate::files::content::store::Pending {
                parent: String::new(),
                name: (*path).to_string(),
                size: 5,
                modified: 1,
            };
            let text = match *path {
                "receipt.jpg" => Some("Grocer total 12.50"),
                "beach.jpg" => Some("dog on the sand"),
                _ => None,
            };
            crate::files::content::store::record(
                &conn,
                "d1",
                &file,
                if text.is_some() {
                    crate::files::content::store::State::Text
                } else {
                    crate::files::content::store::State::Empty
                },
                "",
                text,
            )
            .unwrap();
        }
    }
    let mounts = vec![("d1".into(), root.to_path_buf())];
    let search = |q: &str, quick: bool| {
        list_photos(
            &mounts,
            None,
            &ListFilter {
                q: Some(q.into()),
                quick,
                ..Default::default()
            },
            50,
            0,
        )
        .unwrap()
    };

    // Quick pass: names and metadata only.
    let quick = search("dog", true);
    let quick_paths: Vec<&str> = quick.items.iter().map(|p| p.path.as_str()).collect();
    assert_eq!(quick_paths, ["dog.jpg"]);
    assert_eq!(
        quick.items[0].search_match.as_ref().map(|m| m.kind),
        Some(PhotoMatchKind::Name)
    );

    // Full pass adds words read from photos; the name hit stays ahead of the
    // newer content hit, and the content hit carries its snippet pointers.
    let full = search("dog", false);
    let full_paths: Vec<&str> = full.items.iter().map(|p| p.path.as_str()).collect();
    assert_eq!(full_paths, ["dog.jpg", "beach.jpg"]);
    assert_eq!(
        full.items[1].search_match.as_ref().map(|m| m.kind),
        Some(PhotoMatchKind::Content)
    );
    assert!(full.items[1].search_match.as_ref().unwrap().doc.is_some());
    assert!(
        full.items[1]
            .search_match
            .as_ref()
            .unwrap()
            .snippet_expr
            .is_some()
    );

    // Per-word matching across name and content still needs every word.
    let quick_phrase = search("beach dog", true);
    assert!(quick_phrase.items.is_empty());
    let full_phrase = search("beach dog", false);
    let phrase_paths: Vec<&str> = full_phrase.items.iter().map(|p| p.path.as_str()).collect();
    assert_eq!(phrase_paths, ["beach.jpg"]);
    assert_eq!(
        full_phrase.items[0].search_match.as_ref().map(|m| m.kind),
        Some(PhotoMatchKind::Content)
    );

    // Pure date/place/filter queries keep timeline order and report a filter
    // match rather than ranking by name/content.
    assert!(!query_is_ranked(Some("september 19")));
    assert!(!query_is_ranked(Some("seattle")));
    assert!(!query_is_ranked(Some("last summer")));
    assert!(query_is_ranked(Some("beach dog")));
    let filtered = search("no location", false);
    let filtered_paths: Vec<&str> = filtered.items.iter().map(|p| p.path.as_str()).collect();
    assert_eq!(filtered_paths, ["receipt.jpg", "beach.jpg", "dog.jpg"]);
    assert!(
        filtered
            .items
            .iter()
            .all(|p| p.search_match.as_ref().map(|m| m.kind) == Some(PhotoMatchKind::Filter))
    );
}
