#!/bin/bash
# Double-click in Finder to start Matrix. The launcher is server.sh
# (hothsys/.github#57); the window can be closed once it reports started.
cd "$(dirname "$0")"
exec ./server.sh start
