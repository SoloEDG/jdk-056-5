import type { SwapPlan, SwapSpec } from "./types";

/**
 * 默认硬件与地面参数。
 * 长演出（约 108s、6 个编队）中主机电池不足以安全飞完整场，每个灯点需要一次换电；
 * 主机按灯点编号采用两档电池，使换电 deadline 自然分散到两个停留窗，
 * 备用机/走廊/充电坪构成可调节的真实瓶颈。
 */
export function defaultSwapSpec(): SwapSpec {
  const overrides: SwapSpec["overrides"] = {};
  // 两档电池：偶数灯点较早到期（ring2 窗），奇数灯点较晚（heart2 窗），
  // 把 40 次换电拆成两个约 20 架的批次，给地面回收充电留出时间。
  for (let slot = 0; slot < 40; slot++) {
    overrides[slot] = { batteryWh: slot % 2 === 0 ? 7.0 : 9.0 };
  }
  return {
    reserveCount: 40,
    hoverBurn: 0.08,
    travelBurn: 0.001,
    reserveMarginWh: 0.3,
    // 快充曲线：恒流快充到 70%，随后恒压衰减（约 25s 可满电）
    chargeCurve: [
      { soc: 0, power: 0.5 },
      { soc: 0.7, power: 0.45 },
      { soc: 0.95, power: 0.22 },
      { soc: 1, power: 0.1 },
    ],
    // 40 灯点分两批换电，每批约 20 架；40 通道保证开箱可行，
    // 调小滑块即可观察走廊/机队/充电坪的可量化缺口。
    corridorCapacity: 40,
    chargers: 40,
    transitSeconds: 4,
    overlapSeconds: 2,
    handoverOffset: 3,
    minSeparation: 2.4,
    // 终章星芒为关键造型：该停留窗口禁止交接机动
    protectedFormationIds: ["finale"],
    defaults: { batteryWh: 7.2, returnWh: 0.5 },
    overrides,
  };
}

export type GapSummary = {
  unscheduledSlots: number;
  totalEnergyDeficitWh: number;
  maxEnergyDeficitWh: number;
  reserveShortfall: number;
  corridorShortfall: number;
  chargerShortfall: number;
  protectedBlocked: number;
  deadlineBlocked: number;
};

/** 聚合不可行时的最低缺口（每种资源给出至少需要补足的量） */
export function summarizeGaps(plan: SwapPlan): GapSummary {
  const summary: GapSummary = {
    unscheduledSlots: new Set(plan.failures.map((f) => f.slot)).size,
    totalEnergyDeficitWh: 0,
    maxEnergyDeficitWh: 0,
    reserveShortfall: 0,
    corridorShortfall: 0,
    chargerShortfall: 0,
    protectedBlocked: 0,
    deadlineBlocked: 0,
  };
  for (const failure of plan.failures) {
    summary.totalEnergyDeficitWh += failure.energyDeficitWh;
    summary.maxEnergyDeficitWh = Math.max(
      summary.maxEnergyDeficitWh,
      failure.energyDeficitWh || 0,
    );
    summary.reserveShortfall += failure.reserveShortfall;
    summary.corridorShortfall += failure.corridorShortfall;
    summary.chargerShortfall += failure.chargerShortfall;
    if (failure.reasons.includes("protected")) summary.protectedBlocked += 1;
    if (failure.reasons.includes("deadline")) summary.deadlineBlocked += 1;
  }
  return summary;
}
