/**
 * 独立校验器：不信任调度器的记账，从事件 + 物理模型重新核算全部约束。
 * 使用单个 TimelineContext 复算，逐帧扫描只做一次。
 */
import type { ShowPlan } from "../../../shared/document";
import { distance } from "../../../shared/vector";
import { holdWindows, type SwapCheck, type SwapEvent, type SwapPlan } from "./types";
import { TimelineContext, frameWithContext } from "./timeline";

const SAMPLE = 0.5;

export function verifySwaps(show: ShowPlan, swap: SwapPlan): SwapCheck {
  const spec = swap.spec;
  const violations: SwapCheck["violations"] = [];
  const handoverSeparations: SwapCheck["handoverSeparations"] = [];
  const energyBreaches: SwapCheck["energyBreaches"] = [];
  const protectionBreaches: SwapCheck["protectionBreaches"] = [];
  const ctx = new TimelineContext(show, swap);

  // 单次时间扫描：覆盖连续性、走廊巡航间距、电量安全线一并核算
  let covered = true;
  for (let t = 0; t <= show.total + 1e-9; t += SAMPLE) {
    const time = Math.min(t, show.total);
    const frame = frameWithContext(ctx, time);

    // 覆盖：每个灯点都要有 formation 相位飞机值守
    const guards = new Array<number>(show.count).fill(0);
    for (const aircraft of frame.aircraft) {
      if (aircraft.phase === "formation" && aircraft.slot !== null) guards[aircraft.slot] += 1;
    }
    for (let slot = 0; slot < show.count; slot++) {
      if (guards[slot] === 0) {
        covered = false;
        violations.push({ first: slot, second: -1, time, distance: 0, context: "formation" });
      }
    }

    // 走廊巡航段间距（并入/偏出过渡段除外）
    const inTransit = frame.aircraft.filter(
      (a) =>
        (a.phase === "up" && a.transitProgress <= 0.8 + 1e-9) ||
        (a.phase === "down" && a.transitProgress >= 0.2 - 1e-9),
    );
    for (let i = 0; i < inTransit.length; i++) {
      for (let j = i + 1; j < inTransit.length; j++) {
        const d = distance(inTransit[i].position, inTransit[j].position);
        if (d < spec.minSeparation) {
          violations.push({
            first: inTransit[i].id,
            second: inTransit[j].id,
            time,
            distance: d,
            context: "transit",
          });
        }
      }
    }

    // 电量安全线：值守/上行必须保有 returnWh + margin；下行/地面不套用
    for (const aircraft of swap.aircraft) {
      const current = frame.aircraft.find((a) => a.id === aircraft.id)!;
      if (current.phase === "ground" || current.phase === "down") continue;
      if (current.energyWh < aircraft.returnWh + spec.reserveMarginWh - 1e-6) {
        energyBreaches.push({ aircraft: aircraft.id, time, socWh: current.energyWh });
      }
    }
  }

  // 共处间距：每次交接的共处窗口，检查事件双机的真实三维距离（含端点）
  for (const event of swap.events) {
    let min = Infinity;
    let minAt = event.handoverAt;
    for (let t = event.handoverAt; t <= event.departAt + 1e-9; t += 0.25) {
      const frame = frameWithContext(ctx, Math.min(t, show.total));
      const incoming = frame.aircraft.find((a) => a.id === event.inAircraft);
      const outgoing = frame.aircraft.find((a) => a.id === event.outAircraft);
      if (!incoming || !outgoing) continue;
      const d = distance(incoming.position, outgoing.position);
      if (d < min) {
        min = d;
        minAt = Math.min(t, show.total);
      }
      if (d < spec.minSeparation) {
        violations.push({
          first: event.inAircraft,
          second: event.outAircraft,
          time: Math.min(t, show.total),
          distance: d,
          context: "handover",
        });
      }
    }
    handoverSeparations.push({ slot: event.slot, time: minAt, min });
    event.minSeparation = Math.round(min * 1000) / 1000;
  }

  const corridorPeak = measureCorridorPeak(swap.events);
  const chargerPeak = measureChargerPeak(swap, show.total);

  // 保护窗口：窗口内不得存在交接机动（launch..land 与窗口相交）
  const windows = holdWindows(show);
  for (const event of swap.events) {
    for (const window of windows) {
      if (!spec.protectedFormationIds.includes(window.formationId)) continue;
      if (event.launchAt < window.end - 1e-9 && event.landAt > window.start + 1e-9) {
        protectionBreaches.push({ slot: event.slot, time: event.handoverAt });
      }
    }
  }

  return {
    covered,
    corridorPeak,
    chargerPeak,
    violations,
    handoverSeparations,
    energyBreaches,
    protectionBreaches,
  };
}

/** 重新统计走廊总在途并发峰值（上行下行共享同一物理走廊） */
function measureCorridorPeak(events: SwapEvent[]): number {
  const intervals: { start: number; end: number }[] = [];
  for (const e of events) {
    intervals.push({ start: e.launchAt, end: e.handoverAt });
    intervals.push({ start: e.departAt, end: e.landAt });
  }
  const points = intervals
    .flatMap((i) => [
      { t: i.start, d: 1 },
      { t: i.end, d: -1 },
    ])
    .sort((a, b) => a.t - b.t || a.d - b.d);
  let active = 0;
  let peak = 0;
  for (const p of points) {
    active += p.d;
    peak = Math.max(peak, active);
  }
  return peak;
}

/** 充电坪峰值：每架飞机在地面（落地→下次起飞，备用机从 0 起）即占一个坪 */
function measureChargerPeak(swap: SwapPlan, horizon: number): number {
  const groundIntervals = new Map<number, { start: number; end: number }[]>();
  const push = (id: number, start: number, end: number) => {
    const list = groundIntervals.get(id) ?? [];
    list.push({ start, end });
    groundIntervals.set(id, list);
  };
  const launchAfter = (id: number, after: number) =>
    swap.events.find((e) => e.inAircraft === id && e.launchAt >= after - 1e-9)?.launchAt;

  for (const aircraft of swap.aircraft) {
    if (aircraft.role === "reserve") {
      push(aircraft.id, 0, launchAfter(aircraft.id, 0) ?? horizon);
    }
  }
  for (const e of swap.events) {
    push(e.outAircraft, e.landAt, launchAfter(e.outAircraft, e.landAt) ?? horizon);
  }

  const points = Array.from(groundIntervals.values())
    .flat()
    .flatMap((i) => [
      { t: i.start, d: 1 },
      { t: i.end, d: -1 },
    ])
    .sort((a, b) => a.t - b.t || a.d - b.d);
  let active = 0;
  let peak = 0;
  for (const p of points) {
    active += p.d;
    peak = Math.max(peak, active);
  }
  return peak;
}
