# R5.5 attempt 1 — VOID (harness misconfiguration, not a product finding)

Launcher omitted BUILDER_PLANNER_MODEL / BUILDER_AGENT_MODEL / BUILDER_REVIEW_MODEL,
so requirement enrichment (plan role) ran under the repo default model opencode-go/glm-5.3
instead of the confirmed opencode-go/deepseek-v4.1-flash.

The iteration failed inside requirement enrichment before any plan/implement/gate stage:
  requirement enrichment failed: evidence is not grounded in the collected context: "business.businessDescription"

No structural feedback implementation step was attempted. User approved one corrected rerun.
Original B-001 legacy evidence untouched.
