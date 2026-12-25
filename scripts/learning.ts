#!/usr/bin/env tsx
/**
 * Operator CLI for the Veyra learning system.
 *
 * Usage:
 *   npx tsx scripts/learning.ts status
 *   npx tsx scripts/learning.ts analyze
 *   npx tsx scripts/learning.ts extract [--min 2]
 *   npx tsx scripts/learning.ts propose <knowledgeId> [--agent planning]
 *   npx tsx scripts/learning.ts evaluate <proposalId> --runner-module <path>
 *   npx tsx scripts/learning.ts promote <proposalId> <evaluationId> --actor <name>
 *   npx tsx scripts/learning.ts reject <proposalId>
 *   npx tsx scripts/learning.ts rollback <agent> <version> --actor <name> --reason <text>
 *   npx tsx scripts/learning.ts metrics
 *   npx tsx scripts/learning.ts verify
 *
 * No model calls occur unless an explicit runner module is supplied to
 * `evaluate`. Promotion always requires a passing stored evaluation.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { runMigrations } from "../lib/db";
import {
  analyzePendingExperiences,
  extractLessons,
} from "../lib/learning/analyzer";
import {
  evaluateProposal,
  listProposals,
  promoteProposal,
  proposeFromKnowledge,
  rejectProposal,
  rollbackStrategy,
  type StrategyTaskRunner,
} from "../lib/learning/lifecycle";
import { listStrategies, promotionHistory } from "../lib/learning/strategies";
import { verifyExperienceArtifacts } from "../lib/learning/experience";
import { computeLearningMetrics } from "../lib/learning/metrics";
import { listKnowledgeEntries, detectKnowledgeConflicts } from "../lib/learning/knowledge";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function json(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

async function main(): Promise<void> {
  runMigrations();
  const command = process.argv[2];
  switch (command) {
    case "status": {
      json({
        strategies: listStrategies(),
        promotionHistory: promotionHistory(),
        knowledgeCount: listKnowledgeEntries({ limit: 2000 }).length,
        conflicts: detectKnowledgeConflicts(),
        proposals: listProposals(),
      });
      return;
    }
    case "analyze": {
      json(analyzePendingExperiences());
      return;
    }
    case "extract": {
      const min = Number(arg("min") ?? "2");
      json(extractLessons({ minFailureOccurrences: Number.isFinite(min) ? min : 2 }));
      return;
    }
    case "propose": {
      const knowledgeId = process.argv[3];
      if (!knowledgeId) throw new Error("propose requires <knowledgeId>");
      const agent = arg("agent");
      json(proposeFromKnowledge(knowledgeId, agent ? { agent } : {}));
      return;
    }
    case "evaluate": {
      const proposalId = process.argv[3];
      const modulePath = arg("runner-module");
      if (!proposalId) throw new Error("evaluate requires <proposalId>");
      if (!modulePath) {
        throw new Error(
          "evaluate requires --runner-module <path>: an explicit independent runner (model calls require owner approval and model selection)"
        );
      }
      const mod = (await import(pathToFileURL(resolve(modulePath)).href)) as { runner?: StrategyTaskRunner };
      if (typeof mod.runner !== "function") throw new Error("runner module must export async function runner(request)");
      json(await evaluateProposal({ proposalId, runner: mod.runner }));
      return;
    }
    case "promote": {
      const proposalId = process.argv[3];
      const evaluationId = process.argv[4];
      const actor = arg("actor") ?? "operator";
      if (!proposalId || !evaluationId) throw new Error("promote requires <proposalId> <evaluationId>");
      json(promoteProposal(proposalId, evaluationId, actor));
      return;
    }
    case "reject": {
      const proposalId = process.argv[3];
      if (!proposalId) throw new Error("reject requires <proposalId>");
      json(rejectProposal(proposalId, arg("reason") ?? "rejected by operator"));
      return;
    }
    case "rollback": {
      const agent = process.argv[3];
      const version = process.argv[4];
      const actor = arg("actor") ?? "operator";
      if (!agent || !version) throw new Error("rollback requires <agent> <version>");
      json(rollbackStrategy(agent, version, actor, arg("reason") ?? "manual rollback"));
      return;
    }
    case "metrics": {
      json(computeLearningMetrics());
      return;
    }
    case "verify": {
      json(verifyExperienceArtifacts());
      return;
    }
    default:
      console.error(
        "usage: status | analyze | extract | propose <knowledgeId> | evaluate <proposalId> --runner-module <path> | promote <proposalId> <evaluationId> | reject <proposalId> | rollback <agent> <version> | metrics | verify"
      );
      process.exitCode = 2;
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
