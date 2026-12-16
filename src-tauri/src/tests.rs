use super::*;
#[cfg(test)]
mod formats_and_metadata {
    use super::{
        mermaid_diagram_type, mermaid_frontmatter_title, project_diagram_display_names,
        project_display_name, write_diagram_display_name, write_project_display_name,
        PROJECT_METADATA_FILE,
    };
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn reads_title_from_frontmatter() {
        let source = "---\ntitle: Auth flow\nconfig:\n  theme: dark\n---\nflowchart TD\n  A --> B";
        assert_eq!(
            mermaid_frontmatter_title(source),
            Some("Auth flow".to_string())
        );
    }

    #[test]
    fn strips_quotes_and_bom() {
        let source = "\u{feff}---\ntitle: \"Order: ER\"\n---\nerDiagram";
        assert_eq!(
            mermaid_frontmatter_title(source),
            Some("Order: ER".to_string())
        );
    }

    #[test]
    fn ignores_title_outside_frontmatter() {
        assert_eq!(
            mermaid_frontmatter_title("flowchart TD\n  title: nope"),
            None
        );
        assert_eq!(mermaid_frontmatter_title("---\n---\ntitle: later"), None);
        assert_eq!(mermaid_frontmatter_title("---\ntitle:   \n---\n"), None);
    }

    #[test]
    fn detects_diagram_type_from_first_keyword() {
        assert_eq!(
            mermaid_diagram_type("flowchart TD\n  A --> B"),
            Some("flowchart")
        );
        assert_eq!(
            mermaid_diagram_type("graph LR\n  A --> B"),
            Some("flowchart")
        );
        assert_eq!(
            mermaid_diagram_type("erDiagram\n  USER ||--o{ ORDER : places"),
            Some("er")
        );
        assert_eq!(
            mermaid_diagram_type("stateDiagram-v2\n  [*] --> Idle"),
            Some("state")
        );
        assert_eq!(
            mermaid_diagram_type("pie showData\n  \"A\": 1"),
            Some("pie")
        );
        assert_eq!(
            mermaid_diagram_type("C4Context\n  title System"),
            Some("c4")
        );
    }

    #[test]
    fn diagram_type_skips_frontmatter_and_comments() {
        let source = "\u{feff}---\ntitle: Auth\n---\n\n%%{init: {\"theme\": \"dark\"}}%%\nsequenceDiagram\n  A->>B: hi";
        assert_eq!(mermaid_diagram_type(source), Some("sequence"));
        assert_eq!(mermaid_diagram_type("---\ntitle: cut off"), None);
        assert_eq!(mermaid_diagram_type("someUnknownThing\n  A --> B"), None);
    }

    #[test]
    fn project_metadata_keeps_project_and_diagram_display_names() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "excalibur-project-metadata-{}-{nonce}",
            std::process::id()
        ));
        let nested = root.join("flows");
        fs::create_dir_all(&nested).unwrap();
        let diagram = nested.join("auth.mmd");
        fs::write(&diagram, "flowchart TD\n  A --> B\n").unwrap();
        fs::write(
            root.join(PROJECT_METADATA_FILE),
            "{\n  \"owner\": \"architecture\"\n}\n",
        )
        .unwrap();

        write_project_display_name(&root, "Example architecture").unwrap();
        write_diagram_display_name(&root, &diagram, "Account flow").unwrap();

        assert_eq!(
            project_display_name(&root),
            Some("Example architecture".to_string())
        );
        assert_eq!(
            project_diagram_display_names(&root).get("flows/auth.mmd"),
            Some(&"Account flow".to_string())
        );
        let metadata: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(root.join(PROJECT_METADATA_FILE)).unwrap())
                .unwrap();
        assert_eq!(metadata["owner"], "architecture");
        assert_eq!(metadata["diagrams"][0]["path"], "flows/auth.mmd");

        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod persistence_tests {
    use super::*;

    #[test]
    fn native_open_requests_queue_until_the_frontend_is_ready() {
        let mut pending = PendingFileState::default();
        assert!(pending.receive("first.mmd".into()).is_none());
        assert!(pending.receive("second.mmd".into()).is_none());
        assert_eq!(pending.take(), vec!["first.mmd", "second.mmd"]);
        assert_eq!(
            pending.receive("third.mmd".into()),
            Some("third.mmd".into())
        );
        assert!(pending.take().is_empty());
    }

    #[test]
    fn corrupted_storage_is_retained_and_missing_storage_is_empty() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("projects.json");
        assert!(read_json::<Vec<ProjectItem>>(&path).unwrap().is_empty());
        fs::write(&path, b"{broken").unwrap();
        assert!(read_json::<Vec<ProjectItem>>(&path).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"{broken");
        assert!(read_json::<Vec<ProjectItem>>(dir.path()).is_err());
    }

    #[test]
    fn replacement_preserves_existing_bytes_on_failure_and_cleans_temporary_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("diagram.mmd");
        write_file(&path, "first").unwrap();
        write_file(&path, "second").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "second");
        let original = fs::metadata(&path).unwrap().permissions();
        let mut readonly = original.clone();
        readonly.set_readonly(true);
        fs::set_permissions(&path, readonly).unwrap();
        assert!(write_file(&path, "must not replace").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "second");
        fs::set_permissions(&path, original).unwrap();
        let directory_target = dir.path().join("directory");
        fs::create_dir(&directory_target).unwrap();
        assert!(write_file(&directory_target, "cannot replace a directory").is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn failed_source_metadata_write_rolls_back_destination_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let target = dir.path().join("target");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&target).unwrap();
        let source_metadata = source.join(PROJECT_METADATA_FILE);
        let target_metadata = target.join(PROJECT_METADATA_FILE);
        fs::write(
            &source_metadata,
            r#"{"diagrams":[{"path":"a.mmd","displayName":"Portable label","extra":7}]}"#,
        )
        .unwrap();
        let original_target = b"{ \"extra\": 23 }";
        fs::write(&target_metadata, original_target).unwrap();
        let original_permissions = fs::metadata(&source_metadata).unwrap().permissions();
        let mut permissions = original_permissions.clone();
        permissions.set_readonly(true);
        fs::set_permissions(&source_metadata, permissions).unwrap();
        assert!(relocate_diagram_metadata_between(
            &source,
            &target,
            &source.join("a.mmd"),
            &target.join("a.mmd")
        )
        .is_err());
        assert_eq!(fs::read(&target_metadata).unwrap(), original_target);
        fs::set_permissions(&source_metadata, original_permissions).unwrap();
        // A destination metadata file created by the operation must disappear on rollback.
        fs::remove_file(&target_metadata).unwrap();
        let mut permissions = fs::metadata(&source_metadata).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&source_metadata, permissions).unwrap();
        assert!(relocate_diagram_metadata_between(
            &source,
            &target,
            &source.join("a.mmd"),
            &target.join("a.mmd")
        )
        .is_err());
        assert!(!target_metadata.exists());
    }

    #[test]
    fn dotted_folders_are_classified_by_the_filesystem() {
        let dir = tempfile::tempdir().unwrap();
        let dotted = dir.path().join("project.mmd");
        fs::create_dir(&dotted).unwrap();
        assert_eq!(classify_path(&dotted).unwrap(), "directory");
        let drawing = dotted.join("flow.mmd");
        fs::write(&drawing, "flowchart TD").unwrap();
        assert_eq!(classify_path(&drawing).unwrap(), "mermaid");
        assert!(classify_path(&dotted.join("missing")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn saving_a_symlink_updates_its_target_and_preserves_permissions() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("real.mmd");
        let link = dir.path().join("link.mmd");
        fs::write(&target, "before").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o640)).unwrap();
        symlink(&target, &link).unwrap();
        write_file(&link, "after").unwrap();
        assert!(fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::read_to_string(&target).unwrap(), "after");
        assert_eq!(
            fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o640
        );
    }
}
