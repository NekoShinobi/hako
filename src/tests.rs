use super::*;
use actix_multipart::test::create_form_data_payload_and_headers;
use actix_web::{
    http::StatusCode,
    test::{TestRequest, call_service, init_service, read_body, read_body_json},
};
use tempfile::TempDir;

const TEST_KEY: [u8; 32] = [7; 32];

// State backed by a migrated SQLite file and an upload directory, both inside
// `dir`. Nothing is read from DATABASE_URL or UPLOAD_DIR, so a developer's own
// data is never touched.
async fn test_state(dir: &TempDir) -> web::Data<AppState> {
    let db_path = dir.path().join("test.db");
    let db = sea_orm::Database::connect(format!("sqlite:{}?mode=rwc", db_path.display()))
        .await
        .expect("connect to the test database");
    init_db(&db).await.expect("migrate the test database");

    web::Data::new(AppState {
        db,
        upload_dir: dir.path().join("uploads"),
        cipher: Aes256Gcm::new(&TEST_KEY.into()),
        max_file_size: 1024 * 1024,
        file_expiry_minutes: 5,
    })
}

#[actix_web::test]
async fn uploaded_file_downloads_with_identical_bytes() {
    let dir = TempDir::new().unwrap();
    let state = test_state(&dir).await;
    let app = init_service(App::new().app_data(state.clone()).configure(api_routes)).await;

    // Every byte value, including NUL, CRLF and invalid UTF-8, over enough
    // length to span several chunks.
    let content: Vec<u8> = (0..=u8::MAX).cycle().take(200_000).collect();

    let (body, headers) = create_form_data_payload_and_headers(
        "file",
        Some("round-trip.bin".to_string()),
        Some("application/octet-stream".parse().unwrap()),
        content.clone().into(),
    );
    let request = headers
        .into_iter()
        .fold(TestRequest::post().uri("/upload"), |req, header| {
            req.insert_header(header)
        })
        .set_payload(body)
        .to_request();

    let response = call_service(&app, request).await;
    assert_eq!(response.status(), StatusCode::OK);
    let upload: serde_json::Value = read_body_json(response).await;
    assert_eq!(upload["size"], content.len());
    assert_eq!(upload["hash"], hex::encode(Sha256::digest(&content)));
    let token = upload["token"].as_str().expect("upload returns a token");

    // The blob on disk must be ciphertext, or the round trip proves less than
    // it appears to: storing plaintext would also return identical bytes.
    let stored = std::fs::read(state.upload_dir.join(token)).unwrap();
    assert_ne!(stored, content);
    assert_eq!(decrypt_data(&state.cipher, &stored).unwrap(), content);

    let request = TestRequest::get()
        .uri(&format!("/file/{token}"))
        .to_request();
    let response = call_service(&app, request).await;
    assert_eq!(response.status(), StatusCode::OK);
    let disposition = response
        .headers()
        .get("Content-Disposition")
        .unwrap()
        .to_str()
        .unwrap();
    assert!(disposition.contains("filename=\"round-trip.bin\""));
    // Not assert_eq!, which would print both 200 kB bodies on failure.
    assert!(
        read_body(response).await == content,
        "downloaded bytes differ from the upload"
    );
}

#[actix_web::test]
async fn unknown_token_is_not_found() {
    let dir = TempDir::new().unwrap();
    let state = test_state(&dir).await;
    let app = init_service(App::new().app_data(state).configure(api_routes)).await;

    // Well-formed but never issued, so it reaches the database lookup; then
    // malformed, which is rejected before it.
    for token in ["0".repeat(TOKEN_BYTES * 2), "not-a-token".to_string()] {
        let request = TestRequest::get()
            .uri(&format!("/file/{token}"))
            .to_request();
        let response = call_service(&app, request).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "token {token}");
    }
}
