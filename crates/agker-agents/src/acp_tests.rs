//! Offline protocol/process fixtures, never supplier CLIs or account state.
use crate::{TurnEvent, TurnSpec, run_turn_with_script};
use std::sync::{Arc, Mutex};

const SERVER: &str = r##"#!/usr/bin/python3 -I
import json, os, pathlib, sys
assert sys.argv[1:] == ['acp']
def reply(req, result):
 print(json.dumps({'jsonrpc':'2.0', 'id':req['id'], 'result':result}), flush=True)
for line in sys.stdin:
 req=json.loads(line); method=req['method']; params=req['params']
 if method=='initialize':
  reply(req, {'protocolVersion':1, 'agentCapabilities':{'loadSession':True}})
 elif method in ('session/new','session/load'):
  assert params['cwd']==os.environ['FIXTURE_CWD']
  session=params.get('sessionId', 'fixture-'+os.environ['FIXTURE_SCOPE'])
  reply(req, {'sessionId':session})
 elif method=='session/set_model':
  assert params['modelId']=='fixture-model'
  reply(req,{})
 elif method=='session/prompt':
  assert params['prompt']==[{'type':'text','text':'--not-an-option\nsecond line'}]
  sid=params['sessionId']
  if os.environ.get('KIMI_CODE_HOME'):
   path=pathlib.Path(os.environ['KIMI_CODE_HOME'])/'sessions'/'workspace'/sid/'agents'/'main'/'wire.jsonl'
   path.parent.mkdir(parents=True,exist_ok=True)
   with path.open('a') as out:
    out.write(json.dumps({'type':'turn.ended','agentId':os.environ.get('FIXTURE_AGENT','main'),'reason':os.environ.get('FIXTURE_OUTCOME','completed'),'error':{'code':'provider.rate_limit','message':'fixture limit'}})+'\n')
  print(json.dumps({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':sid,'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'fixture answer'}}}}),flush=True)
  print(json.dumps({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':sid,'update':{'sessionUpdate':'tool_call','toolCallId':'call-1','title':'read fixture'}}}),flush=True)
  reply(req,{'stopReason':'end_turn'})
"##;

fn temp_dir() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "agker-acp-fixture-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir(&dir).unwrap();
    dir
}

#[tokio::test]
async fn verified_acp_prompt_model_session_and_scope_roundtrip() {
    let dir = temp_dir();
    for agent in ["opencode", "kimi"] {
        for scope in ["a", "b"] {
            let config = dir.join(format!("{agent}-{scope}"));
            for resume in [None, Some(format!("fixture-{scope}"))] {
                let mut spec = TurnSpec::new("unused", "--not-an-option\nsecond line");
                spec.agent = agent.into();
                spec.resume = resume;
                spec.cwd = Some(dir.clone());
                spec.config_dir = Some(config.clone());
                spec.model = Some("fixture-model".into());
                spec.env = vec![
                    ("FIXTURE_CWD".into(), dir.to_string_lossy().into_owned()),
                    ("FIXTURE_SCOPE".into(), scope.into()),
                ];
                let events = Arc::new(Mutex::new(Vec::new()));
                let out = events.clone();
                let result = run_turn_with_script(SERVER, spec, move |event| {
                    out.lock().unwrap().push(event)
                })
                .unwrap()
                .wait()
                .await
                .unwrap();
                assert_eq!(result.code, 0, "{:?}", events.lock().unwrap());
                assert_eq!(
                    *events.lock().unwrap(),
                    vec![
                        TurnEvent::Started,
                        TurnEvent::Session {
                            id: format!("fixture-{scope}")
                        },
                        TurnEvent::Text {
                            delta: "fixture answer".into()
                        },
                        TurnEvent::ToolUse {
                            name: "read fixture".into()
                        },
                        TurnEvent::Result {
                            text: String::new(),
                            is_error: false
                        },
                        TurnEvent::Exited { code: 0 }
                    ]
                );
            }
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn permission_request_is_cancelled_and_fails_the_turn_without_claiming_execution_prevention()
{
    let script = SERVER.replace(
        "  sid=params['sessionId']\n",
        "  sid=params['sessionId']\n  if os.environ.get('FIXTURE_PERMISSION'):\n   print(json.dumps({'jsonrpc':'2.0','id':'permission-1','method':'session/request_permission','params':{'sessionId':sid,'toolCallId':'tool-1'}}),flush=True)\n   response=json.loads(sys.stdin.readline())\n   assert response=={'jsonrpc':'2.0','id':'permission-1','result':{'outcome':{'outcome':'cancelled'}}}\n   pathlib.Path(os.environ['FIXTURE_PERMISSION_RESULT']).write_text(json.dumps(response))\n   time.sleep(60)\n",

    );
    let dir = temp_dir();
    let response_path = dir.join("permission-response.json");
    let mut spec = TurnSpec::new("unused", "--not-an-option\nsecond line");
    spec.agent = "opencode".into();
    spec.cwd = Some(dir.clone());
    spec.config_dir = Some(dir.join("private-opencode"));
    spec.env = vec![
        ("FIXTURE_CWD".into(), dir.to_string_lossy().into_owned()),
        ("FIXTURE_SCOPE".into(), "permission".into()),
        ("FIXTURE_PERMISSION".into(), "1".into()),
        (
            "FIXTURE_PERMISSION_RESULT".into(),
            response_path.to_string_lossy().into_owned(),
        ),
    ];
    let events = Arc::new(Mutex::new(Vec::new()));
    let out = events.clone();
    let outcome = run_turn_with_script(&script, spec, move |event| out.lock().unwrap().push(event))
        .unwrap()
        .wait()
        .await
        .unwrap();
    assert_ne!(
        outcome.code, 0,
        "the ACP permission failure stops the current turn"
    );
    let response: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&response_path).unwrap()).unwrap();
    assert_eq!(
        response,
        serde_json::json!({"jsonrpc":"2.0","id":"permission-1","result":{"outcome":{"outcome":"cancelled"}}})
    );
    assert!(events.lock().unwrap().iter().any(|event| matches!(event, TurnEvent::Result { text, is_error: true } if text.contains("cancelled") && text.contains("termination was attempted"))));
    assert!(!events.lock().unwrap().iter().any(|event| matches!(
        event,
        TurnEvent::Result {
            is_error: false,
            ..
        }
    )));
    // This fixture verifies only the fail-closed protocol reply and failed turn;
    // it cannot establish that a real or non-compliant Agent did not execute a tool.
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn kimi_end_turn_does_not_hide_native_rate_limit_failure() {
    let dir = temp_dir();
    let mut spec = TurnSpec::new("unused", "--not-an-option\nsecond line");
    spec.agent = "kimi".into();
    spec.cwd = Some(dir.clone());
    spec.config_dir = Some(dir.join("private-kimi"));
    spec.env = vec![
        ("FIXTURE_CWD".into(), dir.to_string_lossy().into_owned()),
        ("FIXTURE_SCOPE".into(), "failure".into()),
        ("FIXTURE_OUTCOME".into(), "failed".into()),
    ];
    let events = Arc::new(Mutex::new(Vec::new()));
    let out = events.clone();
    run_turn_with_script(SERVER, spec, move |event| out.lock().unwrap().push(event))
        .unwrap()
        .wait()
        .await
        .unwrap();
    assert!(events.lock().unwrap().iter().any(|event|matches!(event,TurnEvent::Result{text,is_error:true} if text.contains("fixture limit"))));
    assert!(!events.lock().unwrap().iter().any(|event| matches!(
        event,
        TurnEvent::Result {
            is_error: false,
            ..
        }
    )));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn cancellation_is_bounded_and_exited_is_last() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let out = events.clone();
    let mut spec = TurnSpec::new("unused", "fixture");
    spec.agent = "opencode".into();
    let mut handle = run_turn_with_script(
        "#!/usr/bin/python3 -I\nimport time\ntime.sleep(60)\n",
        spec,
        move |event| out.lock().unwrap().push(event),
    )
    .unwrap();
    handle.cancel();
    let result = tokio::time::timeout(std::time::Duration::from_secs(4), handle.wait())
        .await
        .unwrap()
        .unwrap();
    assert_ne!(result.code, 0);
    assert!(matches!(
        events.lock().unwrap().last(),
        Some(TurnEvent::Exited { .. })
    ));
}

#[tokio::test]
async fn stale_kimi_main_success_and_new_subagent_success_do_not_complete_this_turn() {
    let dir = temp_dir();
    let config = dir.join("kimi");
    let path = config.join("sessions/workspace/fixture-stale/agents/main/wire.jsonl");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(
        &path,
        "{\"type\":\"turn.ended\",\"agentId\":\"main\",\"reason\":\"completed\"}\n",
    )
    .unwrap();
    let mut spec = TurnSpec::new("unused", "--not-an-option\nsecond line");
    spec.agent = "kimi".into();
    spec.config_dir = Some(config);
    spec.cwd = Some(dir.clone());
    spec.resume = Some("fixture-stale".into());
    spec.env = vec![
        ("FIXTURE_CWD".into(), dir.to_string_lossy().into_owned()),
        ("FIXTURE_SCOPE".into(), "stale".into()),
        ("FIXTURE_AGENT".into(), "subagent".into()),
    ];
    let events = Arc::new(Mutex::new(Vec::new()));
    let out = events.clone();
    run_turn_with_script(SERVER, spec, move |event| out.lock().unwrap().push(event))
        .unwrap()
        .wait()
        .await
        .unwrap();
    assert!(events.lock().unwrap().iter().any(|event|matches!(event,TurnEvent::Result{text,is_error:true} if text.contains("no verified main-agent outcome"))));
    assert!(!events.lock().unwrap().iter().any(|event| matches!(
        event,
        TurnEvent::Result {
            is_error: false,
            ..
        }
    )));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn modern_model_ack_with_explicit_wrong_current_value_is_refused() {
    let script = SERVER.replace("reply(req, {'sessionId':session})", "reply(req, {'sessionId':session,'configOptions':[{'id':'model','category':'model','currentValue':'default'}]})")
        .replace("elif method=='session/set_model':", "elif method=='session/set_config_option':")
        .replace("assert params['modelId']=='fixture-model'", "assert params['value']=='fixture-model'")
        .replace("reply(req,{})", "reply(req,{'configOptions':[{'id':'model','currentValue':'wrong-model'}]})");
    let dir = temp_dir();
    let mut spec = TurnSpec::new("unused", "--not-an-option\nsecond line");
    spec.agent = "opencode".into();
    spec.cwd = Some(dir.clone());
    spec.model = Some("fixture-model".into());
    spec.env = vec![
        ("FIXTURE_CWD".into(), dir.to_string_lossy().into_owned()),
        ("FIXTURE_SCOPE".into(), "model".into()),
    ];
    let events = Arc::new(Mutex::new(Vec::new()));
    let out = events.clone();
    run_turn_with_script(&script, spec, move |event| out.lock().unwrap().push(event))
        .unwrap()
        .wait()
        .await
        .unwrap();
    assert!(events.lock().unwrap().iter().any(|event|matches!(event,TurnEvent::Result{text,is_error:true} if text.contains("did not select"))));
    assert!(
        !events
            .lock()
            .unwrap()
            .iter()
            .any(|event| matches!(event, TurnEvent::Text { .. }))
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn acp_scoped_storage_and_native_provider_route_capabilities_are_distinct() {
    for agent in ["opencode", "kimi"] {
        let caps = crate::capabilities(agent);
        assert!(caps.conversation_adapter && caps.native_session_adapter);
        assert!(!caps.third_party_provider_adapter);
        let profile =
            crate::launch::profile_for_session(agent, "hello", Some("model"), Some("id")).unwrap();
        assert_eq!(profile.args, ["acp"]);
        assert_eq!(profile.mode, crate::OutputMode::Acp);
    }
}
