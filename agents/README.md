# shetePro — personal skills group

Personal skills maintained by **shetePro**. Each skill lives in its own directory
with a `SKILL.md`, so the group can be edited and audited independently of the
marketplace/installed skills.

Current skills:

- `shetePro-skills-use` — records every skill used during a session and produces the
  required `## Skills 使用` summary section at the bottom of the final answer.

## Layout

```
agents/
  README.md
  shetePro-skills-use/
    SKILL.md
    scripts/skills-usage.sh
.agents/
  skills/shetePro-skills-use -> ../../agents/shetePro-skills-use   # omp discovery path
```

`.agents/skills/` is a discovery root (omp provider `agents`, priority 70): skills are
loaded one level under `skills/`, so `agents/<skill>/SKILL.md` alone is invisible. The
symlink exists only so the catalog exposes `shetePro-skills-use`; keep it.

Runtime records are written to `data/skills-usage/` (git-ignored) — one TSV file per
session, plus a `current` pointer. Override the location with `SKILLS_USAGE_DIR`.
