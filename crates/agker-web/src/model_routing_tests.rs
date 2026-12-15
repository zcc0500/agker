//! Backend route contract regression tests; never calls an external provider.
use super::*;
use agker_store::model_routing::{AgentModelRoute, ProviderSave};

fn app() -> App {
    App {
        port: 0,
        home: std::env::temp_dir(),
        workspace_roots: Vec::new(),
        token: Arc::new("routing-fixture-token".into()),
        public_dir: Arc::new(String::new()),
        store: Arc::new(Mutex::new(Store::open_memory().unwrap())),
        proxy: Arc::new(Mutex::new(None)),
        installing: Arc::new(Mutex::new(HashSet::new())),
        commands: agker_agentd::commands::CommandManager::default(),
        turn_fixture: None,
    }
}
fn save(app: &App, kind: &str) -> String {
    app.store
        .lock()
        .unwrap()
        .save_provider(&ProviderSave {
            id: None,
            name: "Fixture provider".into(),
            base_url: "https://example.invalid/v1".into(),
            upstream_kind: kind.into(),
            api_key: "routing-fixture-key".into(),
            enabled: true,
        })
        .unwrap()
        .id
}
fn bind(app: &App, id: &str) {
    app.store
        .lock()
        .unwrap()
        .set_agent_model_route(&AgentModelRoute {
            agent: "claude".into(),
            provider_id: id.into(),
            model_id: "saved-model".into(),
        })
        .unwrap();
}
fn resolve(
    app: &App,
    explicit: Option<&Value>,
    model: Option<&str>,
) -> Result<EffectiveRoute, (i32, String)> {
    resolve_route_with_environment(app, "claude", explicit, model, false, None)
}

#[tokio::test]
async fn rpc_writes_and_discovery_require_token_before_validation_or_network() {
    let app = app();
    for method in [
        "provider.save",
        "provider.delete",
        "provider.models",
        "agentModels.set",
        "provider.set",
    ] {
        assert_eq!(
            dispatch(&app, method, &json!({})).await.1.unwrap().0,
            -32010,
            "{method}"
        );
        assert_eq!(
            dispatch(&app, method, &json!({"token":"incorrect"}))
                .await
                .1
                .unwrap()
                .0,
            -32010,
            "{method}"
        );
    }
    assert_eq!(
        dispatch(&app, "provider.list", &json!({})).await.0,
        json!([])
    );
    assert_eq!(
        dispatch(&app, "agentModels.get", &json!({})).await.0,
        json!([])
    );
}

#[tokio::test]
async fn rpc_provider_contract_is_redacted_preserves_blank_key_and_protects_references() {
    let app = app();
    let p = json!({"token":app.token.as_str(),"name":"One","baseUrl":"https://example.invalid/v1","upstreamKind":"anthropic","apiKey":"routing-fixture-key","enabled":true});
    let (saved, error) = dispatch(&app, "provider.save", &p).await;
    assert!(error.is_none(), "{error:?}");
    let id = saved["id"].as_str().unwrap();
    assert_eq!(saved.as_object().unwrap().len(), 6);
    assert!(!saved.to_string().contains("routing-fixture-key"));
    assert!(saved.get("keyHint").is_none());
    let mut update = p.clone();
    update["id"] = json!(id);
    update["apiKey"] = json!("");
    assert!(dispatch(&app, "provider.save", &update).await.1.is_none());
    assert_eq!(
        app.store
            .lock()
            .unwrap()
            .provider_secret(id)
            .unwrap()
            .unwrap()
            .api_key,
        "routing-fixture-key"
    );
    let route =
        json!({"token":app.token.as_str(),"agent":"claude","providerId":id,"modelId":"manual-id"});
    assert!(dispatch(&app, "agentModels.set", &route).await.1.is_none());
    assert_eq!(
        dispatch(
            &app,
            "provider.delete",
            &json!({"token":app.token.as_str(),"id":id})
        )
        .await
        .1
        .unwrap()
        .0,
        -32006
    );
    assert!(
        dispatch(
            &app,
            "agentModels.set",
            &json!({"token":app.token.as_str(),"agent":"claude","providerId":"","modelId":""})
        )
        .await
        .1
        .is_none()
    );
    assert!(
        dispatch(
            &app,
            "provider.delete",
            &json!({"token":app.token.as_str(),"id":id})
        )
        .await
        .1
        .is_none()
    );
}

#[test]
fn saved_route_beats_legacy_and_explicit_model_override_is_deliberate() {
    let app = app();
    app.store
        .lock()
        .unwrap()
        .set_settings(&[
            ("provider.base_url", "https://legacy.invalid/v1"),
            ("provider.api_key", "legacy-key"),
        ])
        .unwrap();
    let id = save(&app, "anthropic");
    bind(&app, &id);
    let saved = resolve(&app, None, None).unwrap();
    assert_eq!(saved.model.as_deref(), Some("saved-model"));
    assert_eq!(
        saved.upstream.unwrap().base_url,
        "https://example.invalid/v1"
    );
    let model_override = resolve(&app, None, Some("one-turn-model")).unwrap();
    assert_eq!(model_override.model.as_deref(), Some("one-turn-model"));
    assert_ne!(saved.scope, model_override.scope);
}

#[test]
fn explicit_provider_beats_saved_but_environment_pin_beats_explicit() {
    let app = app();
    let id = save(&app, "anthropic");
    bind(&app, &id);
    let explicit = json!({"baseUrl":"https://explicit.invalid/v1","token":"explicit-fixture-key","upstreamKind":"anthropic"});
    assert_eq!(
        resolve(&app, Some(&explicit), None)
            .unwrap()
            .upstream
            .unwrap()
            .base_url,
        "https://explicit.invalid/v1"
    );
    let pin = agker_proxy::Upstream {
        base_url: "https://pin.invalid/v1".into(),
        api_key: "pin-fixture-key".into(),
        kind: agker_proxy::UpstreamKind::Anthropic,
    };
    assert_eq!(
        resolve_route_with_environment(&app, "claude", Some(&explicit), None, true, Some(pin))
            .unwrap()
            .upstream
            .unwrap()
            .base_url,
        "https://pin.invalid/v1"
    );
    assert!(
        resolve_route_with_environment(&app, "claude", Some(&explicit), None, true, None).is_err()
    );
}

#[test]
fn disabled_route_and_invalid_override_do_not_fall_back_to_native_or_legacy() {
    let app = app();
    let id = save(&app, "anthropic");
    bind(&app, &id);
    app.store
        .lock()
        .unwrap()
        .save_provider(&ProviderSave {
            id: Some(id),
            name: "Fixture provider".into(),
            base_url: "https://example.invalid/v1".into(),
            upstream_kind: "anthropic".into(),
            api_key: String::new(),
            enabled: false,
        })
        .unwrap();
    assert_eq!(resolve(&app, None, None).err().unwrap().0, -32006);
    assert!(
        resolve(
            &app,
            Some(&json!({"baseUrl":"https://example.invalid","token":""})),
            None
        )
        .is_err()
    );
}

#[tokio::test]
async fn rpc_rejects_unsupported_agent_protocol_pairs() {
    let app = app();
    let anthropic = save(&app, "anthropic");
    for agent in ["codex", "gemini"] {
        assert_eq!(dispatch(&app,"agentModels.set",&json!({"token":app.token.as_str(),"agent":agent,"providerId":anthropic,"modelId":"m"})).await.1.unwrap().0,-32602);
    }
    let responses = save(&app, "openai_responses");
    assert_eq!(dispatch(&app,"agentModels.set",&json!({"token":app.token.as_str(),"agent":"claude","providerId":responses,"modelId":"m"})).await.1.unwrap().0,-32602);
}

#[test]
fn provider_version_key_endpoint_kind_and_model_are_native_context_boundaries() {
    let app = app();
    let id = save(&app, "anthropic");
    bind(&app, &id);
    let initial = resolve(&app, None, None).unwrap().scope;
    let mut p = ProviderSave {
        id: Some(id),
        name: "Fixture provider".into(),
        base_url: "https://example.invalid/v1".into(),
        upstream_kind: "anthropic".into(),
        api_key: "changed-fixture-key".into(),
        enabled: true,
    };
    app.store.lock().unwrap().save_provider(&p).unwrap();
    let changed_key = resolve(&app, None, None).unwrap().scope;
    assert_ne!(initial, changed_key);
    p.api_key = String::new();
    p.base_url = "https://another.invalid/v1".into();
    app.store.lock().unwrap().save_provider(&p).unwrap();
    let changed_base = resolve(&app, None, None).unwrap().scope;
    assert_ne!(changed_key, changed_base);
    p.upstream_kind = "openai_chat".into();
    app.store.lock().unwrap().save_provider(&p).unwrap();
    let changed_kind = resolve(&app, None, None).unwrap().scope;
    assert_ne!(changed_base, changed_kind);
    assert_ne!(
        changed_kind,
        resolve(&app, None, Some("new-model")).unwrap().scope
    );
    assert!(!changed_kind.contains("changed-fixture-key"));
}
