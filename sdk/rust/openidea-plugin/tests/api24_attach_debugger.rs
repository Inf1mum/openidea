use openidea_plugin::{
    Debugger, Error, OutputMode, PluginExecutionConfiguration, PluginLaunchConfiguration, PluginRunConfiguration,
    RunAttachOptions, host, mock::MockHost,
};

#[test]
fn attach_debugger_records_the_call_and_refuses_foreign_runs_and_bad_calls() {
    let mock = MockHost::install().with_capabilities(&["process:java"]);
    mock.set_execution_configurations(vec![PluginExecutionConfiguration {
        launch: PluginLaunchConfiguration {
            config: PluginRunConfiguration {
                id: "spring".into(),
                name: "Spring Boot".into(),
                program: "java".into(),
                args: vec!["-jar".into(), "app.jar".into()],
                cwd: None,
                test: false,
                framework: None,
            },
            env: vec![],
            debugger: Some(Debugger::AttachChild { kind: "java".into(), command_contains: None }),
        },
        output_mode: OutputMode::Pipes,
    }]);

    let run_id = host::start_run("spring", &[], false).unwrap();
    let options = RunAttachOptions { timeout_ms: Some(30000), module: Some("src/main".into()) };
    host::attach_debugger(&run_id, "java", 8000, &options).unwrap();
    assert_eq!(mock.attached_debuggers(), vec![(run_id.clone(), "java".to_owned(), 8000, options)]);

    assert!(matches!(
        host::attach_debugger("missing", "java", 8000, &RunAttachOptions::default()),
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        host::attach_debugger(&run_id, "dotnet", 8000, &RunAttachOptions::default()),
        Err(Error::Invalid(_))
    ));
    assert!(matches!(host::attach_debugger(&run_id, "java", 0, &RunAttachOptions::default()), Err(Error::Invalid(_))));
    assert!(matches!(
        host::attach_debugger(&run_id, "python", 5678, &RunAttachOptions { timeout_ms: Some(500), module: None }),
        Err(Error::Invalid(_))
    ));
    assert!(mock.attached_debuggers().len() == 1);
}
