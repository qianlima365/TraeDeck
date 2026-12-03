#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
npx --yes @vscode/vsce package --no-dependencies -o traedeck-desktop-bridge.vsix
