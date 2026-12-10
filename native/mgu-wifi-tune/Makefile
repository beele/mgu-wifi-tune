# SPDX-License-Identifier: GPL-3.0-or-later
.PHONY: target test clean

target:
	python3 tools/build_ioctl.py

test: target
	node test/daemon_test.js

clean:
	rm -rf build
