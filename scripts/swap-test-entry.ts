import { makePlan } from "../src/features/timeline/model/plan";
import { initialFormations } from "../src/features/formations/model/formations";
import { defaultSwapSpec, summarizeGaps } from "../src/features/swap/model/config";
import { scheduleSwaps, buildSpecs } from "../src/features/swap/model/scheduler";
import { verifySwaps } from "../src/features/swap/model/verify";
import { frameAt } from "../src/features/swap/model/timeline";
import { chargeFor, chargeSeconds, slotEnergyProfiles } from "../src/features/swap/model/energy";
import type { SwapSpec } from "../src/features/swap/model/types";

export function runAll({ assert }: { assert: typeof import("node:assert/strict") }): string[] {
  const log: string[] = [];
  const plan = makePlan(initialFormations, 40, 5, 5, 5);
  log.push(`演出总时长 ${plan.total.toFixed(1)}s，${plan.count} 架主机，${plan.formations.length} 个编队`);

  // 1. 充电曲线：快充到 80% 比满电快，且 chargeFor 与 chargeSeconds 互逆
  {
    const spec = defaultSwapSpec();
    const battery = 7.2;
    const to80 = chargeSeconds(spec.chargeCurve, battery, 0, 0.8);
    const toFull = chargeSeconds(spec.chargeCurve, battery, 0, 1);
    assert.ok(to80 > 0 && toFull > to80, "充满应晚于充到 80%");
    const after = chargeFor(spec.chargeCurve, battery, 0, to80);
    assert.ok(Math.abs(after - battery * 0.8) < 0.2, `充电积分互逆误差 ${after}`);
    log.push(`✓ 充电曲线：80% 用时 ${to80.toFixed(1)}s，满电 ${toFull.toFixed(1)}s`);
  }

  // 2. 默认参数下必须产生换电（主机电量不足以安全飞完整场）
  const spec = defaultSwapSpec();
  const profiles = slotEnergyProfiles(plan, spec);
  const maxTotal = Math.max(...profiles.map((p) => p.total));
  log.push(`单灯点最大累计能耗 ${maxTotal.toFixed(2)} Wh（满电 ${spec.defaults.batteryWh} Wh）`);

  // 默认配置本身即设计为资源充足、全程可行
  const abundant: SwapSpec = spec;
  const swap = scheduleSwaps(plan, abundant, null);
  log.push(
    `充足资源：${swap.events.length} 次交接，可行=${swap.feasible}，失败=${swap.failures.length}`,
  );
  assert.equal(swap.feasible, true, "充足资源下应可行");
  assert.ok(swap.events.length >= plan.count, "每个灯点至少应安排一次换电");

  // 3. 独立校验：连续性、电量、保护窗口、间距
  const checks = verifySwaps(plan, swap);
  assert.ok(checks.covered, "任何时刻灯点都必须有人值守");
  assert.equal(checks.energyBreaches.length, 0, "不应出现电量跌破安全返航线");
  assert.equal(checks.protectionBreaches.length, 0, "保护窗口内不应有交接");
  assert.equal(checks.violations.length, 0, "不应有走廊/共处间距违规");
  assert.ok(checks.corridorPeak <= abundant.corridorCapacity, "走廊峰值不得超容量");
  assert.ok(checks.chargerPeak <= abundant.chargers, "充电坪峰值不得超容量");
  const worstHandover = Math.min(...checks.handoverSeparations.map((h) => h.min));
  log.push(
    `✓ 校验：连续性 OK，电量/保护/间距违规均 0，共处最小间距 ${worstHandover.toFixed(2)} m`,
  );
  assert.ok(worstHandover >= spec.minSeparation, "共处间距需达到最小安全间距");

  // 4. 时间线：每个时刻在空 formation 飞机恰好覆盖全部灯点；身份集合稳定
  for (const t of [0, 10, plan.total * 0.5, plan.total]) {
    const frame = frameAt(plan, swap, Math.min(t, plan.total));
    const guarding = frame.aircraft.filter((a) => a.phase === "formation");
    assert.equal(guarding.length, plan.count, `t=${t} 值守机数量应等于灯点数`);
    const ids = new Set(frame.aircraft.map((a) => a.id));
    assert.equal(ids.size, plan.count + abundant.reserveCount, "飞机身份集合稳定且唯一");
    for (const a of frame.aircraft) assert.ok(a.soc >= 0 && a.soc <= 1.0001, "soc 越界");
  }
  log.push("✓ 时间线：灯点全程有人，身份集合稳定，电量分数合法");

  // 5. 地面占位与剩余电量：满电备用机初始在地面，soc=1
  {
    const frame = frameAt(plan, swap, 0);
    const reserves = frame.ground.filter((g) => g.id >= plan.count);
    assert.equal(reserves.length, abundant.reserveCount, "初始备用机全部在地面");
    assert.ok(reserves.every((g) => Math.abs(g.soc - 1) < 1e-6), "备用机初始满电");
  }
  log.push("✓ 地面占位：备用机初始满电占坪");

  // 6. 不可行场景与最低缺口：把走廊和备用机压到极小
  {
    const tight: SwapSpec = { ...spec, reserveCount: 1, corridorCapacity: 1, chargers: 1 };
    const bad = scheduleSwaps(plan, tight, null);
    assert.equal(bad.feasible, false, "资源不足时应判定不可行");
    const gaps = summarizeGaps(bad);
    assert.ok(gaps.unscheduledSlots > 0, "应给出未覆盖灯点数");
    log.push(
      `✓ 不可行场景：${gaps.unscheduledSlots} 个灯点无法安排，能量缺口峰值 ${gaps.maxEnergyDeficitWh.toFixed(2)} Wh，通道缺口 ${gaps.corridorShortfall}，机队缺口 ${gaps.reserveShortfall}`,
    );
  }

  // 7. 保护窗口过紧：把全部编队设为保护，应出现 protected 缺口
  {
    const locked: SwapSpec = {
      ...spec,
      reserveCount: 40,
      corridorCapacity: 40,
      chargers: 40,
      protectedFormationIds: initialFormations.map((f) => f.id),
    };
    const bad = scheduleSwaps(plan, locked, null);
    assert.ok(bad.failures.some((f) => f.reasons.includes("protected")), "应报保护窗口冲突");
    log.push("✓ 全窗口保护时正确报告 protected 缺口");
  }

  // 8. 身份稳定性：用同一份计划二次核算，所有事件 stable=true
  {
    const again = scheduleSwaps(plan, abundant, swap);
    assert.ok(again.events.every((e) => e.stable), "相同输入二次核算身份与时刻应稳定");
    assert.deepEqual(
      again.aircraft.map((a) => a.id),
      swap.aircraft.map((a) => a.id),
      "飞机身份编号顺序不变",
    );
    log.push("✓ 重新核算：飞机身份与交接配对保持稳定");
  }

  // 9. 图形改动后只标记受影响灯点，身份集合不变
  {
    const changed = initialFormations.map((f, i) =>
      i === 1 ? { ...f, scale: f.scale + 6 } : f,
    );
    const plan2 = makePlan(changed, 40, 5, 5, 5);
    const swap2 = scheduleSwaps(plan2, abundant, swap);
    assert.deepEqual(
      swap2.aircraft.map((a) => a.id),
      swap.aircraft.map((a) => a.id),
      "图形改动后身份编号仍不变",
    );
    assert.ok(Array.isArray(swap2.affectedSlots), "应给出受影响灯点集合");
    const verify2 = verifySwaps(plan2, swap2);
    assert.ok(verify2.covered, "改动后仍需全程覆盖灯点");
    log.push(`✓ 图形改动：受影响灯点 ${swap2.affectedSlots.length} 个，身份编号不变，覆盖完整`);
  }

  // 10. 单机参数覆盖：电池容量被正确读取（默认值与 override 两级）
  {
    const plain: SwapSpec = { ...spec, overrides: {} };
    const specs = buildSpecs(plain, plan.count);
    assert.equal(specs[0].batteryWh, plain.defaults.batteryWh);
    const customized: SwapSpec = {
      ...plain,
      overrides: { 0: { batteryWh: 5 } },
    };
    assert.equal(buildSpecs(customized, plan.count)[0].batteryWh, 5, "单机覆盖应生效");
    // 默认配置为多档电池，编号不同的主机容量可以不同，但身份固定
    const defaultSpecs = buildSpecs(spec, plan.count);
    assert.ok(defaultSpecs.every((s) => s.batteryWh > 0), "所有主机都有有效电池容量");
    log.push("✓ 单机电池/回程参数覆盖生效");
  }

  return log;
}
