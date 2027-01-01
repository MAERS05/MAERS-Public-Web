# -*- coding: utf-8 -*-
"""
Node.js 运行时夹具：在 PROJECT_ROOT 下以原生 ESM 执行断言脚本。

未安装 Node.js 时失败，禁止将未执行的加密验证报告为通过。
"""

import shutil
import subprocess
import unittest

from .helpers import PROJECT_ROOT

NODE_BIN = shutil.which('node')

# 脚本以该标记结尾才视为执行完整（防止中途 return / 未捕获的 Promise 被误判为通过）
_OK_MARKER = '__MAERS_NODE_OK__'

# ---------- 可组合的浏览器环境 mock 片段 ----------

MOCK_KV = """
const memoryKV = () => {
    const entries = new Map();
    return {
        entries,
        async get(key, type) {
            const value = entries.get(key)?.value;
            return value === undefined ? null : type === 'json' ? JSON.parse(value) : value;
        },
        async getWithMetadata(key, type) {
            assert.equal(type, 'stream');
            const entry = entries.get(key);
            return entry ? {value: new Blob([entry.value]).stream(), metadata:entry.metadata} :
                {value:null, metadata:null};
        },
        async put(key, value, options) {
            assert.equal(options.expirationTtl, 30 * 24 * 60 * 60);
            entries.set(key, {value:typeof value === 'string' ? value : await new Response(value).arrayBuffer(),
                metadata:options.metadata});
        },
        async list({prefix, cursor, limit}) {
            const all = [...entries.keys()].filter(name=>name.startsWith(prefix)).sort();
            const start = Number(cursor || 0), end = start + limit;
            return {keys:all.slice(start,end).map(name=>({name, metadata:entries.get(name).metadata})),
                list_complete:end >= all.length, cursor:String(end)};
        },
        async delete(key) { entries.delete(key); }
    };
};
"""

class NodeTestCase(unittest.TestCase):
    """提供 run_node_esm()：组合 mock 前置片段 + 断言主体，并校验完成标记"""

    @classmethod
    def setUpClass(cls):
        if not NODE_BIN:
            raise RuntimeError("未检测到 Node.js，无法执行前端与加密测试")

    timeout = 30

    def run_node_esm(self, body, *, preamble=(), node_args=()):
        """
        body 中应使用动态 import()，确保在 preamble 注入全局 mock 之后才加载被测模块
        （静态 import 会被提升到脚本最前执行）。
        """
        script = '\n'.join((
            "import assert from 'node:assert/strict';",
            *preamble,
            body,
            f"console.log('{_OK_MARKER}');",
        ))
        proc = subprocess.run(
            [NODE_BIN, *node_args, '--input-type=module', '-e', script],
            cwd=PROJECT_ROOT, capture_output=True, text=True,
            encoding='utf-8', errors='replace', timeout=self.timeout,
        )
        if proc.returncode != 0 or _OK_MARKER not in proc.stdout:
            self.fail(
                f"Node.js 运行时测试失败 (exit={proc.returncode}):\n"
                f"STDOUT: {proc.stdout}\nSTDERR: {proc.stderr}"
            )
        return proc.stdout.replace(_OK_MARKER, '').strip()
