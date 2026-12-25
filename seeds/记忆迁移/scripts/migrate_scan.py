#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""记忆迁移：勘查 + 生成导入索引。用法见 SKILL.md。

只读：本脚本只扫描和报告，不复制、不移动、不改写任何原件。
按迁移流程，勘查完必须先报给用户分类确认，才进入导入。
"""
import argparse
import datetime
import os
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

SKIP_DIRS = {"node_modules", ".git", "dist", "build", ".svn", "__pycache__", ".cache", "target", "venv", ".venv"}
SKIP_EXT = {".log", ".tmp", ".lock", ".pyc", ".dll", ".exe", ".zip", ".7z"}

# 明显是会话流水/备份，不当作记忆
FLOW_HINTS = ("session", "backup", "archive", "_archive", "history", "chat", "迁移备份")


def summarize(path, max_lines=30):
    """只读前 30 行取标题，长文档绝不整读。"""
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            lines = []
            for _ in range(max_lines):
                line = fh.readline()
                if line == "":
                    break
                lines.append(line.rstrip())
    except OSError as exc:
        return "读不了：" + str(exc)
    for line in lines:
        s = line.strip().lstrip("#").strip()
        if s:
            return s[:20]
    return "(空壳)"


def classify(path, size):
    lower = path.lower()
    name = os.path.basename(lower)
    if any(h in lower for h in FLOW_HINTS):
        return "C"  # 会话流水/备份：报给用户，不导
    if size < 300:
        return "D"  # 空壳
    if size > 10 * 1024:
        return "B"  # 长文档：只建索引，不拆
    if name in ("claude.md", "agents.md", "readme.md") or "rule" in name or "memory" in name:
        return "A"
    return "B"


def main():
    parser = argparse.ArgumentParser(description="勘查记忆来源，输出分类清单和导入索引草稿")
    parser.add_argument("root", nargs="+", help="要勘查的目录或文件")
    parser.add_argument("--out", default=None, help="把 INDEX 表格写到指定 md 文件")
    parser.add_argument("--max", type=int, default=500, help="最多报告多少条，默认 500")
    args = parser.parse_args()

    rows = []
    for root in args.root:
        if os.path.isfile(root):
            rows.append((root, os.path.getsize(root)))
            continue
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d.lower() not in SKIP_DIRS]
            for name in filenames:
                ext = os.path.splitext(name)[1].lower()
                if ext in SKIP_EXT or ext not in ("", ".md", ".txt", ".json", ".yaml", ".yml", ".docx"):
                    continue
                full = os.path.join(dirpath, name)
                try:
                    rows.append((full, os.path.getsize(full)))
                except OSError:
                    continue

    buckets = {"A": [], "B": [], "C": [], "D": []}
    now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    for path, size in rows:
        kind = classify(path, size)
        buckets[kind].append({
            "path": path, "size": size, "kind": kind,
            "title": summarize(path) if size <= 10 * 1024 else "(长文档，未读正文)",
            "time": now,
        })

    labels = {
        "A": "A. 像记忆的（明确规则/经验/偏好）",
        "B": "B. 不确定（可能是项目文档、设计稿、笔记）",
        "C": "C. 不算记忆但必须报给用户（会话流水/日志/备份）",
        "D": "D. 空壳或跳过",
    }
    print("勘查 %d 个文件" % len(rows))
    for key in ("A", "B", "C", "D"):
        items = buckets[key]
        total = sum(i["size"] for i in items)
        print("")
        print("%s：%d 个，%.1f KB" % (labels[key], len(items), total / 1024.0))
        for item in items[:args.max]:
            print("  %7.1fKB  %-60s  %s" % (item["size"] / 1024.0, item["path"], item["title"]))
        if len(items) > args.max:
            print("  ... 另有 %d 个未列出（用 --max 放大）" % (len(items) - args.max))

    print("")
    print("下一步：把上面清单给用户确认 A 类是否全收、B 类收哪些。**先确认，再复制**。")

    if args.out:
        lines = ["# 导入索引", "", "| 文件 | 原路径 | 大小 | 摘要 | 导入时间 |", "|---|---|---|---|---|"]
        for key in ("A", "B"):
            for item in buckets[key]:
                lines.append("| %s | %s | %.1fKB | %s | %s |" % (
                    os.path.basename(item["path"]), item["path"],
                    item["size"] / 1024.0, item["title"], item["time"]))
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write("\n".join(lines) + "\n")
        print("索引草稿已写 " + args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
