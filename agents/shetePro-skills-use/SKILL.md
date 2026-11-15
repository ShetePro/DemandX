---
name: shetePro-skills-use
description: Use on every task in this repo — read it before using any other skill, and again before writing the final answer. Keeps a per-session log of skill usage (`data/skills-usage/*.tsv`) and requires a `## Skills 使用` summary table at the bottom of the final reply; skip the table only when no skill was read.
metadata:
  author: shetePro
  version: "1.0.0"
---

# shetePro skills 使用情况报告

每次会话使用 skill 时都要留痕，会话结束在最终回复底部汇总本任务用过的 skill。

## 规则

1. **读即记录。** 每当读入/应用一个 skill（`skill://<name>`、项目内 skill 目录等），
   立刻记录一条，不要等到最后凭记忆补写。
2. **记录内容 = skill 名 + 一句用途。** 用途写这次用它干了什么，不是 skill 的描述。
3. **最终回复底部必须有 `## Skills 使用` 段落**，内容为汇总表（skill / 次数 / 用途）。
   本技能自身若被使用，也要计入。
4. **没读任何 skill 时**：不输出该段落（空段落等于噪音）。
5. 记录文件落在 `data/skills-usage/`（已 gitignore），一个会话一个 TSV 文件。

## 用法

脚本：`agents/shetePro-skills-use/scripts/skills-usage.sh`（在仓库根目录执行）。

```bash
# 会话开始：建一个 session（可选，record 会在缺失时自动建）
bash agents/shetePro-skills-use/scripts/skills-usage.sh start

# 每用到一个 skill 就记一条
bash agents/shetePro-skills-use/scripts/skills-usage.sh record writing-skills "按 TDD 流程写技能"

# 收尾前：打印汇总表，粘进最终回复
bash agents/shetePro-skills-use/scripts/skills-usage.sh summary

# 其他
bash agents/shetePro-skills-use/scripts/skills-usage.sh list   # 列出历史会话
bash agents/shetePro-skills-use/scripts/skills-usage.sh end     # 关闭当前会话并打印汇总
```

`SKILLS_USAGE_DIR` 可覆盖记录目录。`summary` 输出即为要粘贴的 markdown 表格。

## 最终回复格式

```markdown
<正常的工作内容、结论、验证结果>

## Skills 使用

| Skill | 次数 | 用途 |
| --- | --- | --- |
| `writing-skills` | 1 | 按 TDD 流程写技能 |
| `shetePro-skills-use` | 1 | 记录本会话 skill 使用并汇总 |
```

## 常见错误

| 错误 | 修正 |
| --- | --- |
| 会话结束才凭记忆补记 | 读完 skill 立刻 `record` |
| 用途写成 skill 的通用描述 | 写这次用它做的具体事 |
| 忘了加 `## Skills 使用` 段落 | 收尾前跑一次 `summary` |
| 汇总里漏掉本技能自身 | 本技能用到了也要记 |
| 表格里出现没用过的 skill | 只记真正读入并用到的 |
