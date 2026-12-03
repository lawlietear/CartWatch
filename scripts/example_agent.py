#!/usr/bin/env python3
"""A smoke-test adapter: echoes an honest status, never pretends to be an LLM.

Do not configure this as the production agent. It exists only to verify that
stdin, process invocation, and output handling work before enabling a real CLI.
"""
import sys

prompt = sys.stdin.read()
if "<cartwatch_untrusted_json>" not in prompt:
    raise SystemExit("未收到预期的报告提示")
print("# 接入测试完成\n\n本次只验证本地命令输入和输出；没有调用 AI，也没有发送通知。")
