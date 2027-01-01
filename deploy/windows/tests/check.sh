#!/bin/sh
# Windows版のインストーラーのPowerShellを、手元（macOSやLinux）で確かめる：構文、PSScriptAnalyzer、Pester。
# PowerShellの公式のコンテナで、deploy/windows/tests/check.ps1 を流す（PSScriptAnalyzerとPesterはコンテナの中に入れる）。
#   sh deploy/windows/tests/check.sh
# Windows PowerShell 5.1でしか出ない違い（文字コードなど）は、WindowsのPCで -Checkを動かして確かめる。
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
exec docker run --rm -v "$repo:/src:ro" mcr.microsoft.com/powershell:7.4-ubuntu-22.04 \
  pwsh -NoProfile -File /src/deploy/windows/tests/check.ps1 "$@"
