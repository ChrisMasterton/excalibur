use excalibur_tauri::{read_file, revision, save_diagram, SaveFileRequest, CONFLICT};
use std::fs;

#[test]
fn recovered_edits_cannot_replace_other_versions_or_recreate_deleted_files() {
    let dir = tempfile::tempdir().unwrap();
    for (name, original, draft) in [
        ("example.mmd", "graph TD\n A-->B", "graph TD\n A-->C"),
        (
            "drawing.excalidraw",
            r#"{"elements":[{"type":"text"}]}"#,
            r#"{"elements":[]}"#,
        ),
    ] {
        let path = dir.path().join(name);
        fs::write(&path, original).unwrap();
        let baseline = revision(read_file(&path).unwrap().as_bytes());
        let request =
            serde_json::json!({"path": path, "contents": draft, "expected_revision": baseline});
        let recovery = dir.path().join("recovery.json");
        fs::write(&recovery, request.to_string()).unwrap();
        fs::write(&path, "another editor").unwrap();
        let mut recovered: SaveFileRequest =
            serde_json::from_slice(&fs::read(recovery).unwrap()).unwrap();
        assert_eq!(save_diagram(&path, &recovered).unwrap_err(), CONFLICT);
        assert_eq!(read_file(&path).unwrap(), "another editor");
        recovered.save_copy = true;
        assert!(save_diagram(&path, &recovered).is_err());
        let copy = dir.path().join(format!("copy-{name}"));
        let next = save_diagram(&copy, &recovered).unwrap();
        assert_eq!(read_file(&copy).unwrap(), draft);
        assert_eq!(next, revision(draft.as_bytes()));
        recovered.save_copy = false;
        recovered.expected_revision = Some(next);
        recovered.path = Some(copy.display().to_string());
        recovered.contents = original.to_string();
        save_diagram(&copy, &recovered).unwrap();
        assert_eq!(read_file(&copy).unwrap(), original);
        fs::remove_file(&copy).unwrap();
        assert_eq!(save_diagram(&copy, &recovered).unwrap_err(), CONFLICT);
        assert!(!copy.exists());
        recovered.expected_revision = None;
        assert_eq!(save_diagram(&path, &recovered).unwrap_err(), CONFLICT);
        assert_eq!(read_file(&path).unwrap(), "another editor");
    }
}

#[test]
fn competing_saves_from_the_same_revision_have_one_winner() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("one.mmd");
    fs::write(&path, "original").unwrap();
    let results = ["edit one", "edit two"]
        .map(|contents| {
            let path = path.clone();
            std::thread::spawn(move || {
                let request = serde_json::from_value(serde_json::json!({
                    "path":path, "contents":contents, "expected_revision": revision(b"original")
                }))
                .unwrap();
                save_diagram(&path, &request)
            })
        })
        .map(|t| t.join().unwrap());
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert!(results.contains(&Err(CONFLICT.to_string())));
    assert!(results.contains(&Ok(revision(&fs::read(path).unwrap()))));
}
