#!/usr/bin/env python3
"""Old name of taskmaster_statusline.py, for sessions whose installed hooks still call it. Delete after the cutover."""
import os
import runpy

runpy.run_path(os.path.join(os.path.dirname(os.path.abspath(__file__)), "taskmaster_statusline.py"), run_name="__main__")
