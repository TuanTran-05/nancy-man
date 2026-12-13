#!/usr/bin/env bash

ops_cli_test_mode_allowed() {
  [[ "${1:-}" == '1' && "${2:-}" =~ ^[0-9]+$ && "${2:-}" != 0 ]]
}
