#!/usr/bin/env node
// airsim CLI entry point. Command dispatch is wired by another task; for now it prints usage.

const USAGE = `Usage: airsim <command> [options]

Commands:
  validate <config>     Validate a simulation config
  plan <config>         Compile and show the plan
  up <config>           Start a Run
  down [runId]          Stop a Run
  status [runId]        Show Run status
  logs [runId]          Show traffic logs
  restart <service>     Restart a service of a Run
  conform [runId]       Run conformance tests
  export [runId]        Export events / reports
  prune                 Remove stopped Runs and orphaned resources

Options:
  --server <url>        Protocol Server URL (default http://localhost:4300)
  -h, --help            Show this help
`;

process.stdout.write(USAGE);
