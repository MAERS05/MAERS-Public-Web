"""运行 MAERS 的回归测试。"""

import argparse
import os
import sys
import time
import unittest
from collections import Counter

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass

STUDIO_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if STUDIO_DIR not in sys.path:
    sys.path.insert(0, STUDIO_DIR)

import tests as maers_tests  # noqa: E402

_LINE = '=' * 72


def build_suite(readonly_only=False, patterns=None):
    """按注册表构建测试套件，返回 (suite, 测试类列表)"""
    loader = unittest.TestLoader()
    if patterns:
        loader.testNamePatterns = [f'*{p}*' for p in patterns]
    classes = maers_tests.load_suite_classes(readonly_only=readonly_only)
    suite = unittest.TestSuite(loader.loadTestsFromTestCase(cls) for cls in classes)
    return suite, classes


def _short_error(test_case, tb):
    desc = test_case.shortDescription() or str(test_case)
    lines = [line.strip() for line in tb.strip().splitlines() if line.strip()]
    return f"{desc} -> {lines[-1] if lines else '未知错误'}"


def _count_by_class(suite):
    """必须在运行前调用：TestSuite 执行后会释放内部用例引用"""
    def walk(s):
        for item in s:
            if isinstance(item, unittest.TestSuite):
                yield from walk(item)
            else:
                yield item
    return Counter(type(t).__name__ for t in walk(suite))


def _print_summary(classes, totals, result, elapsed):
    """按套件汇总通过 / 失败 / 跳过数量"""
    failed = Counter(type(t).__name__ for t, _ in result.failures + result.errors)
    skipped = Counter(type(t).__name__ for t, _ in result.skipped)

    print(f"\n{_LINE}\n  {'套件':<46}{'用例':>6}{'失败':>6}{'跳过':>6}\n{'-' * 72}")
    for cls in classes:
        name = cls.__name__
        if not totals[name]:
            continue
        mark = '❌' if failed[name] else '✅'
        print(f"  {mark} {name:<44}{totals[name]:>6}{failed[name]:>6}{skipped[name]:>6}")
    print(_LINE)

    n_fail = len(result.failures) + len(result.errors)
    n_skip = len(result.skipped)
    if result.wasSuccessful():
        skip_note = f"，跳过 {n_skip} 项" if n_skip else ''
        print(f"  [ TEST ] ✅ 全部 {result.testsRun} 项测试通过{skip_note}，耗时 {elapsed:.2f}s")
    else:
        print(f"  [ TEST ] ❌ 共 {result.testsRun} 项，失败 {n_fail} 项，耗时 {elapsed:.2f}s")
        for tc, tb in result.failures + result.errors:
            print(f"    - {_short_error(tc, tb)}")
    print(_LINE + "\n")


def main(argv=None):
    parser = argparse.ArgumentParser(description='MAERS 全量自动化测试')
    parser.add_argument('--fast', action='store_true', help='仅检查本机资料索引')
    parser.add_argument('-k', dest='patterns', action='append', metavar='PATTERN', help='按用例名子串过滤，可多次指定')
    parser.add_argument('-x', '--failfast', action='store_true', help='首个失败即停止')
    parser.add_argument('-q', '--quiet', action='store_true', help='精简输出（不逐项打印用例）')
    args = parser.parse_args(argv)

    suite, classes = build_suite(readonly_only=args.fast, patterns=args.patterns)
    totals = _count_by_class(suite)
    start = time.time()
    # buffer=True：捕获用例（含后台线程）期间的业务日志，仅在失败时回显
    runner = unittest.TextTestRunner(verbosity=1 if args.quiet else 2, buffer=True, failfast=args.failfast)
    result = runner.run(suite)
    _print_summary(classes, totals, result, time.time() - start)
    return 0 if result.wasSuccessful() else 1


if __name__ == '__main__':
    sys.exit(main())
