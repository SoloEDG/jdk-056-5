import type { ShowPlan } from "../../../shared/document";
import type { SwapPlan } from "../../swap/model/types";

export function downloadPlan(plan: ShowPlan, swap?: SwapPlan) {
  const payload = {
    version: 2,
    units: "meters-seconds",
    ...plan,
    swap: swap
      ? {
          feasible: swap.feasible,
          spec: swap.spec,
          aircraft: swap.aircraft,
          events: swap.events,
          failures: swap.failures,
          affectedSlots: swap.affectedSlots,
          checks: swap.checks,
          recompute: swap.recompute,
        }
      : undefined,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json",
  });
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = "drone-show-plan.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}
