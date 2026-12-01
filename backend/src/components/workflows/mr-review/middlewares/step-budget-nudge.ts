import { HumanMessage } from '@langchain/core/messages';
import { getConfig } from '@langchain/langgraph';
import { createMiddleware } from 'langchain';

import {
  emitCorrectiveNudgeEndEvent,
  emitCorrectiveNudgeStartEvent,
} from '#components/workflows/emit.js';
import type { WorkflowRuntime } from '#components/workflows/mr-review/state.js';

import { logger } from '#utils/logger.js';

// A review turn takes about 4 graph steps, so the last 20% of a 400-step limit is about 20 turns: enough to post drafts and publish.
const NUDGE_AT_FRACTION = 0.8;

const STEP_BUDGET_PROMPT =
  "You have used most of this review's step budget: only about 20 more turns remain before the run is stopped and everything unposted is lost. Stop investigating now. Post the findings you already have as draft notes, publish them, and finish the review.";

export function stepBudgetNudgeMiddleware() {
  return createMiddleware({
    name: 'StepBudgetNudge',
    wrapModelCall: async (request, handler) => {
      const configurable = (request.runtime as WorkflowRuntime).configurable;
      const budget = configurable?.stepBudget;
      const { metadata, recursionLimit } = getConfig();
      const step = metadata?.langgraph_step;
      if (!budget || typeof step !== 'number' || !recursionLimit) {
        return handler(request);
      }

      // langgraph_step counts from the graph's starting checkpoint, not from 0, and the limit is relative to that start.
      budget.startStep ??= step;
      const used = step - budget.startStep;
      if (used < recursionLimit * NUDGE_AT_FRACTION) return handler(request);

      if (!budget.nudged) {
        budget.nudged = true;
        const id = crypto.randomUUID();
        emitCorrectiveNudgeStartEvent(request.runtime, {
          id,
          middleware: 'StepBudgetNudge',
          prompt: STEP_BUDGET_PROMPT,
        });
        emitCorrectiveNudgeEndEvent(request.runtime, { id, error: '' });
        logger.info(
          {
            repoKey: configurable.repoKey,
            codeChangeRequestNumber: configurable.codeChangeRequestNumber,
            stepsUsed: used,
            recursionLimit,
          },
          'step budget nudge sent',
        );
      }

      // Re-sent on every remaining call rather than written to state: a HumanMessage in state would carry into the MR's next review as prior history.
      return handler({
        ...request,
        messages: [...request.messages, new HumanMessage(STEP_BUDGET_PROMPT)],
      });
    },
    afterAgent: (_state, runtime) => {
      const configurable = (runtime as WorkflowRuntime).configurable;
      if (configurable?.stepBudget?.nudged) {
        logger.info(
          {
            repoKey: configurable.repoKey,
            codeChangeRequestNumber: configurable.codeChangeRequestNumber,
          },
          'review finished after step budget nudge',
        );
      }
      return undefined;
    },
  });
}
