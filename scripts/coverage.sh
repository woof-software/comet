#!/bin/sh
set -eu

# Hardhat 3 collects coverage through its test runner.
NODE_OPTIONS='--max-old-space-size=8192' exec hardhat test --coverage "$@"
