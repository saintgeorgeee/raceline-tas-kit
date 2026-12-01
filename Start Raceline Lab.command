#!/bin/zsh
set -eu
cd -- "${0:A:h}/lab"

if ! command -v c++ >/dev/null 2>&1; then
    print -u2 'Install the macOS Command Line Tools with xcode-select --install.'
    exit 1
fi

if [[ ! -x .venv/bin/python ]]; then
    for python in python3.13 python3.14 python3.12 python3; do
        if command -v "$python" >/dev/null 2>&1 &&
            "$python" -c 'import sys; assert (3, 12) <= sys.version_info[:2] <= (3, 14)' >/dev/null 2>&1; then
            "$python" -m venv .venv
            break
        fi
    done
fi
if [[ ! -x .venv/bin/python ]]; then
    print -u2 'Install Python 3.12, 3.13, or 3.14, then run this launcher again.'
    exit 1
fi

if ! .venv/bin/python -c 'import casadi, numpy; assert (casadi.__version__, numpy.__version__) == ("3.8.2", "2.5.4")' >/dev/null 2>&1; then
    print 'Installing the numerical solver for Raceline Lab.'
    .venv/bin/python -m pip install --disable-pip-version-check --only-binary=:all: -r requirements-controllo.txt
fi
exec .venv/bin/python lab.py "$@"
