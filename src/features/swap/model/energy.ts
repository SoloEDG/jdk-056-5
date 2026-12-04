/**
 * 电量与充电曲线数学（纯函数，可独立测试）
 */
import type { ChargePoint, SwapSpec } from "./types";
import type { ShowPlan, Vec3 } from "../../../shared/document";
import { bezier, bezierSpeed } from "../../paths";
import { distance } from "../../../shared/vector";

/** 线性插值 */
function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

/** 当前 soc（0..1）下的充电功率 Wh/s，按曲线点线性插值 */
export function chargePower(curve: ChargePoint[], soc: number): number {
  const clamped = Math.max(0, Math.min(1, soc));
  for (let i = 0; i < curve.length - 1; i++) {
    const a = curve[i];
    const b = curve[i + 1];
    if (clamped >= a.soc && clamped <= b.soc) {
      const t = b.soc === a.soc ? 0 : (clamped - a.soc) / (b.soc - a.soc);
      return lerp(a.power, b.power, t);
    }
  }
  return curve[curve.length - 1].power;
}

/**
 * 给定起始电量，充到目标 soc 需要的秒数（对分段曲线逐步积分，步长 0.25s）。
 * 目标超过满电时按充满处理。
 */
export function chargeSeconds(
  curve: ChargePoint[],
  batteryWh: number,
  startSoc: number,
  targetSoc: number,
): number {
  let soc = Math.max(0, Math.min(1, startSoc));
  const target = Math.max(soc, Math.min(1, targetSoc));
  const step = 0.25;
  let elapsed = 0;
  // 保护上限，避免异常曲线造成死循环
  const maxSeconds = batteryWh * 20 + 3600;
  while (soc < target - 1e-9 && elapsed < maxSeconds) {
    const power = chargePower(curve, soc);
    if (power <= 1e-9) return elapsed === 0 ? 0 : elapsed + (target - soc) * batteryWh / Math.max(power, 1e-6);
    const dsoc = (power * step) / batteryWh;
    if (soc + dsoc >= target) {
      elapsed += ((target - soc) * batteryWh) / power;
      soc = target;
      break;
    }
    soc += dsoc;
    elapsed += step;
  }
  return elapsed;
}

/** 从某时刻开始充电 availSeconds 秒后能达到的电量 Wh */
export function chargeFor(
  curve: ChargePoint[],
  batteryWh: number,
  startWh: number,
  availSeconds: number,
): number {
  let soc = Math.max(0, Math.min(1, startWh / batteryWh));
  let remain = Math.max(0, availSeconds);
  const step = 0.25;
  while (remain > 1e-9 && soc < 1 - 1e-9) {
    const power = chargePower(curve, soc);
    if (power <= 1e-9) break;
    const dt = Math.min(step, remain);
    soc = Math.min(1, soc + (power * dt) / batteryWh);
    remain -= dt;
  }
  return soc * batteryWh;
}

/** 一条转场航迹在 duration 内的总飞行距离（80 段折线积分） */
export function legPathLength(path: { points: [Vec3, Vec3, Vec3, Vec3] }, duration: number): number {
  const samples = 80;
  let length = 0;
  let previous = bezier(path, 0);
  for (let i = 1; i <= samples; i++) {
    const current = bezier(path, i / samples);
    length += distance(previous, current);
    previous = current;
  }
  void duration;
  return length;
}

/** 每个灯点在整场中的能耗画像：各停留段与转场段的能耗 */
export type SlotEnergyProfile = {
  /** 灯点编号在每个停留窗口结束（下一转场开始前）的累计能耗 Wh */
  cumulativeAtHoldEnd: number[];
  /** 灯点编号在每个转场结束时的累计能耗 Wh */
  cumulativeAtLegEnd: number[];
  /** 整场每灯点总能耗 */
  total: number;
};

export function slotEnergyProfiles(plan: ShowPlan, spec: SwapSpec): SlotEnergyProfile[] {
  const count = plan.count;
  const profiles: SlotEnergyProfile[] = [];
  for (let slot = 0; slot < count; slot++) {
    const holdEnds: number[] = [];
    const legEnds: number[] = [];
    let total = 0;
    // 首个编队停留
    total += plan.formations[0].hold * spec.hoverBurn;
    holdEnds[0] = total;
    plan.legs.forEach((leg, legIndex) => {
      const length = legPathLength(leg.paths[slot], leg.duration);
      // 转场期间始终点亮：悬停基线功耗 + 移动附加功耗
      total += leg.duration * spec.hoverBurn + length * spec.travelBurn;
      legEnds[legIndex] = total;
      total += plan.formations[legIndex + 1].hold * spec.hoverBurn;
      holdEnds[legIndex + 1] = total;
    });
    profiles.push({ cumulativeAtHoldEnd: holdEnds, cumulativeAtLegEnd: legEnds, total });
  }
  return profiles;
}

/** 任一航迹在指定时刻附近的瞬时速度（m/s），供地面走廊航迹能耗复核 */
export function instantSpeed(
  path: { points: [Vec3, Vec3, Vec3, Vec3] },
  t: number,
  duration: number,
): number {
  return bezierSpeed(path, t) / duration;
}
