/**
 * 换电调度器：按时间顺序的确定性离散仿真。
 * 交接只发生在编队停留窗口；走廊与充电坪按 0.5s 时间栅格记账。
 */
import type { ShowPlan } from "../../../shared/document";
import {
  holdWindows,
  type AircraftSpec,
  type SwapEvent,
  type SwapFailure,
  type SwapPlan,
  type SwapSpec,
  type HoldWindow,
  type SwapFailureReason,
} from "./types";
import { chargeFor, chargeSeconds, slotEnergyProfiles } from "./energy";

const TICK = 0.5;
const FLOAT_TOL = 1e-6;

type GroundState = { since: number; landedWh: number; landedAt: number };
type FlyingState = { stintStart: number; startWh: number };
type AircraftState = { spec: AircraftSpec; ground: GroundState | null; flying: FlyingState | null };
type EventEntry = {
  at: number;
  kind: "launch" | "land" | "handover" | "depart";
  slot: number;
  aircraft: number;
};
type EnergyNode = { t: number; cum: number };

export function buildSpecs(spec: SwapSpec, primaryCount: number): AircraftSpec[] {
  const total = primaryCount + spec.reserveCount;
  const aircraft: AircraftSpec[] = [];
  for (let id = 0; id < total; id++) {
    const override = spec.overrides[id] ?? {};
    aircraft.push({
      id,
      role: id < primaryCount ? "primary" : "reserve",
      batteryWh: override.batteryWh ?? spec.defaults.batteryWh,
      returnWh: override.returnWh ?? spec.defaults.returnWh,
    });
  }
  return aircraft;
}

function groundEnergyAt(state: AircraftState, spec: SwapSpec, at: number): number {
  const ground = state.ground!;
  return chargeFor(
    spec.chargeCurve,
    state.spec.batteryWh,
    ground.landedWh,
    Math.max(0, at - ground.since),
  );
}

/** 调度主入口 */
export function scheduleSwaps(show: ShowPlan, spec: SwapSpec, previous?: SwapPlan | null): SwapPlan {
  const profiles = slotEnergyProfiles(show, spec);
  const windows = holdWindows(show);
  const specs = buildSpecs(spec, show.count);
  const horizon = show.total;
  const nodeTable = buildEnergyNodes(show, profiles, spec.hoverBurn);

  const states: AircraftState[] = specs.map((aircraft) => ({
    spec: aircraft,
    ground:
      aircraft.role === "reserve"
        ? { since: 0, landedWh: aircraft.batteryWh, landedAt: 0 }
        : null,
    flying:
      aircraft.role === "primary"
        ? { stintStart: 0, startWh: aircraft.batteryWh }
        : null,
  }));

  const occupant = new Map<number, number>();
  for (let slot = 0; slot < show.count; slot++) occupant.set(slot, slot);

  const gridCount = Math.ceil(horizon / TICK) + 4;
  // 单条物理走廊：上行与下行共享总容量，记账所有在途区间
  const corridorIntervals: { start: number; end: number }[] = [];
  const chargerIntervals: { start: number; end: number }[] = [];

  const events: SwapEvent[] = [];
  const failures: SwapFailure[] = [];
  const queue: EventEntry[] = [];

  const gridIndex = (t: number) => Math.max(0, Math.min(gridCount - 1, Math.floor(t / TICK)));
  void gridIndex;

  /** 在已有在途区间上叠加 [start,end) 后，走廊并发峰值是否仍不超过容量 */
  function corridorFree(start: number, end: number): boolean {
    const points = [
      ...corridorIntervals.flatMap((i) => [
        { t: i.start, d: 1 },
        { t: i.end, d: -1 },
      ]),
      { t: start, d: 1 },
      { t: end, d: -1 },
    ].sort((a, b) => a.t - b.t || a.d - b.d);
    let active = 0;
    for (const p of points) {
      active += p.d;
      if (active > spec.corridorCapacity) return false;
    }
    return true;
  }

  function bookCorridor(start: number, end: number) {
    corridorIntervals.push({ start, end });
  }

  /** 若再叠加一个 [start,end) 占用，充电坪峰值是否仍不超容量 */
  function chargerAccepts(start: number, end: number): boolean {
    const points = [
      ...chargerIntervals.flatMap((i) => [
        { t: i.start, d: 1 },
        { t: i.end, d: -1 },
      ]),
      { t: start, d: 1 },
      { t: end, d: -1 },
    ].sort((a, b) => a.t - b.t || a.d - b.d);
    let active = 0;
    for (const p of points) {
      active += p.d;
      if (active > spec.chargers) return false;
    }
    return true;
  }

  const minSafeReturn = (state: AircraftState) => state.spec.returnWh + spec.reserveMarginWh;

  function cumulative(slot: number, at: number): number {
    const nodes = nodeTable[slot];
    if (at <= nodes[0].t) return 0;
    if (at >= nodes[nodes.length - 1].t) return nodes[nodes.length - 1].cum;
    for (let i = 0; i < nodes.length - 1; i++) {
      const a = nodes[i];
      const b = nodes[i + 1];
      if (at >= a.t && at <= b.t) {
        const rate = b.t === a.t ? 0 : (b.cum - a.cum) / (b.t - a.t);
        return a.cum + rate * (at - a.t);
      }
    }
    return nodes[nodes.length - 1].cum;
  }

  function energyAt(state: AircraftState, slot: number, at: number): number {
    const flying = state.flying!;
    return flying.startWh - (cumulative(slot, at) - cumulative(slot, flying.stintStart));
  }

  function handoverDeadline(slot: number, state: AircraftState): number {
    const flying = state.flying!;
    const targetCum = cumulative(slot, flying.stintStart) + flying.startWh - minSafeReturn(state);
    const nodes = nodeTable[slot];
    for (let i = 0; i < nodes.length - 1; i++) {
      const a = nodes[i];
      const b = nodes[i + 1];
      if (targetCum <= b.cum + FLOAT_TOL) {
        const rate = b.t === a.t ? Infinity : (b.cum - a.cum) / (b.t - a.t);
        if (!isFinite(rate)) return Math.min(b.t, horizon);
        return Math.max(flying.stintStart, Math.min(a.t + (targetCum - a.cum) / rate, horizon));
      }
    }
    return horizon;
  }

  /**
   * 该灯点在当前窗口时点是否已产生换电需求（只看电量 deadline，与窗口是否保护无关）。
   * 一旦 incumbent 的最晚安全离开时刻不晚于「下一个窗口结束」即视为到期，
   * 接班人需提前一个转场时长起飞，不能等到 deadline 所在窗才处理。
   */
  function needsSwap(slot: number, state: AircraftState, windowIndex: number): boolean {
    const deadline = handoverDeadline(slot, state);
    // 电量足以安全撑到终场：根本不需要换电
    if (deadline >= horizon - FLOAT_TOL) return false;
    const nextWindow = windows[windowIndex + 1];
    const horizonLimit = nextWindow ? nextWindow.end : horizon;
    return deadline <= horizonLimit + FLOAT_TOL;
  }

  const isProtected = (at: number) =>
    windows.some(
      (w) =>
        spec.protectedFormationIds.includes(w.formationId) &&
        at >= w.start - FLOAT_TOL &&
        at < w.end + FLOAT_TOL,
    );

  function processQueue(until: number) {
    queue.sort((a, b) => a.at - b.at);
    while (queue.length && queue[0].at <= until + FLOAT_TOL) {
      const entry = queue.shift()!;
      const state = states[entry.aircraft];
      if (entry.kind === "launch") {
        const wh = groundEnergyAt(state, spec, entry.at);
        state.ground = null;
        state.flying = { stintStart: entry.at, startWh: wh - state.spec.returnWh };
      } else if (entry.kind === "handover") {
        occupant.set(entry.slot, entry.aircraft);
      } else if (entry.kind === "land") {
        const flying = state.flying!;
        // 事件队列直接携带值守灯点，避免反查接班记录造成错配
        const downStart = entry.at - spec.transitSeconds;
        const burn =
          cumulative(entry.slot, downStart) - cumulative(entry.slot, flying.stintStart);
        const landedWh = Math.max(0, flying.startWh - burn - state.spec.returnWh);
        state.flying = null;
        state.ground = { since: entry.at, landedWh, landedAt: entry.at };
      }
    }
  }

  /** 当前窗口之后第一个可交接的非保护窗口（用于 handover 跨窗延伸） */
  function nextOpenWindow(afterIndex: number): HoldWindow | null {
    for (let i = afterIndex + 1; i < windows.length; i++) {
      if (!spec.protectedFormationIds.includes(windows[i].formationId)) return windows[i];
    }
    return null;
  }

  function trySchedule(slot: number, window: HoldWindow, deadline: number): SwapEvent | null {
    const outId = occupant.get(slot)!;
    const outState = states[outId];
    // handover 可落在当前窗；若当前窗资源紧张，允许延伸到下一个非保护窗
    const windowIndex = windows.indexOf(window);
    const spill = nextOpenWindow(windowIndex);
    const rangeEnd = spill ? Math.max(window.end, spill.end) : window.end;
    const earliest = window.start + spec.overlapSeconds / 2;
    // handover 必须保证 depart 不晚于 deadline，且不超出可用窗口范围
    const latest = Math.min(deadline - spec.overlapSeconds, rangeEnd - spec.overlapSeconds);
    if (latest < earliest - FLOAT_TOL) return null;

    for (let h = latest; h >= earliest - FLOAT_TOL; h -= TICK) {
      const handoverAt = Math.round(h * 1000) / 1000;
      if (isProtected(handoverAt)) continue;
      const launchAt = Math.max(0, handoverAt - spec.transitSeconds);
      const departAt = handoverAt + spec.overlapSeconds;
      const landAt = departAt + spec.transitSeconds;
      if (launchAt < -FLOAT_TOL || handoverAt - launchAt < spec.transitSeconds - FLOAT_TOL) continue;
      if (!corridorFree(launchAt, handoverAt)) continue;
      if (!corridorFree(departAt, landAt)) continue;
      if (energyAt(outState, slot, departAt) < minSafeReturn(outState) - FLOAT_TOL) continue;

      let chosen = -1;
      let chosenEnergy = -1;
      // 接班机抵达后的空中起始电量，必须覆盖该灯点从交接至终场的全部能耗 + 安全余量
      const stintBurn = cumulative(slot, horizon) - cumulative(slot, handoverAt);
      for (const state of states) {
        // 任何在地面且完成充电的飞机都可接班（含轮换落地后重新充满的主机）
        if (state.ground === null) continue;
        const available = groundEnergyAt(state, spec, launchAt);
        if (available < state.spec.returnWh + spec.reserveMarginWh - FLOAT_TOL) continue;
        if (!chargerAccepts(state.ground.since, launchAt)) continue;
        // 前瞻：空中起始电量（已扣去程回程能耗）需覆盖段内全部能耗，
        // 并在交班时仍保有一次安全返航所需的 returnWh + margin（不重复计算回程）。
        const airborneStart = available - state.spec.returnWh;
        if (airborneStart < stintBurn + spec.reserveMarginWh - FLOAT_TOL) continue;
        if (available > chosenEnergy) {
          chosen = state.spec.id;
          chosenEnergy = available;
        }
      }
      if (chosen < 0) continue;

      const inState = states[chosen];
      bookCorridor(launchAt, handoverAt);
      bookCorridor(departAt, landAt);
      chargerIntervals.push({ start: inState.ground!.since, end: launchAt });
      queue.push(
        { at: launchAt, kind: "launch", slot, aircraft: chosen },
        { at: handoverAt, kind: "handover", slot, aircraft: chosen },
        { at: departAt, kind: "depart", slot, aircraft: outId },
        { at: landAt, kind: "land", slot, aircraft: outId },
      );
      return {
        slot,
        ordinal: events.filter((e) => e.slot === slot).length,
        formationId: window.formationId,
        launchAt,
        handoverAt,
        departAt,
        landAt,
        outAircraft: outId,
        inAircraft: chosen,
        minSeparation: 0,
        stable: false,
      };
    }
    return null;
  }

  function buildFailure(slot: number, window: HoldWindow, deadline: number): SwapFailure {
    const reasons = new Set<SwapFailureReason>();
    if (
      spec.protectedFormationIds.includes(window.formationId) ||
      isProtected(window.start + spec.overlapSeconds / 2)
    )
      reasons.add("protected");
    if (deadline < window.start + spec.overlapSeconds / 2 - FLOAT_TOL) reasons.add("deadline");

    const launchAt = Math.max(0, window.end - spec.overlapSeconds - spec.transitSeconds);
    const handoverAt = launchAt + spec.transitSeconds;
    const departAt = handoverAt + spec.overlapSeconds;
    const landAt = departAt + spec.transitSeconds;
    if (!corridorFree(launchAt, handoverAt) || !corridorFree(departAt, landAt))
      reasons.add("corridor");

    const grounded = states.filter((s) => s.ground !== null);
    if (grounded.length === 0) reasons.add("reserve");
    let energyDeficit = 0;
    let chargerBlocked = false;
    // 与候选选择同一口径：接班机需覆盖该灯点从交接至终场的段内能耗 + 余量
    const stintBurn = cumulative(slot, horizon) - cumulative(slot, handoverAt);
    for (const s of grounded) {
      const available = groundEnergyAt(s, spec, launchAt);
      const airborneStart = available - s.spec.returnWh;
      energyDeficit = Math.max(
        energyDeficit,
        stintBurn + spec.reserveMarginWh - airborneStart,
      );
      if (!chargerAccepts(s.ground!.since, launchAt)) chargerBlocked = true;
    }
    if (energyDeficit > FLOAT_TOL) reasons.add("energy");
    if (chargerBlocked) reasons.add("charger");
    if (reasons.size === 0) reasons.add("reserve");

    return {
      slot,
      ordinal: events.filter((e) => e.slot === slot).length,
      formationId: window.formationId,
      deadline,
      reasons: Array.from(reasons),
      energyDeficitWh: Math.max(0, energyDeficit),
      corridorShortfall: reasons.has("corridor") ? 1 : 0,
      reserveShortfall: reasons.has("reserve") ? 1 : 0,
      chargerShortfall: reasons.has("charger") ? 1 : 0,
    };
  }

  // 主循环：逐停留窗口处理到期换电。
  // scheduled：本轮值守已安排交接的灯点；failed：已记录失败的灯点（只报一次）。
  const scheduled = new Set<number>();
  const failed = new Set<number>();
  // 记录每个灯点最近一次被判定需要换电的窗口与 deadline（用于全保护场景兜底）
  const pending = new Map<number, { windowIndex: number; deadline: number }>();

  for (const [windowIndex, window] of windows.entries()) {
    processQueue(window.start);

    // 无论窗口是否保护，都先记录到期需求，供全保护场景兜底
    for (let slot = 0; slot < show.count; slot++) {
      if (scheduled.has(slot) || failed.has(slot)) continue;
      const state = states[occupant.get(slot)!];
      if (needsSwap(slot, state, windowIndex))
        pending.set(slot, { windowIndex, deadline: handoverDeadline(slot, state) });
    }

    if (spec.protectedFormationIds.includes(window.formationId)) continue;

    const due: { slot: number; deadline: number }[] = [];
    for (let slot = 0; slot < show.count; slot++) {
      if (scheduled.has(slot) || failed.has(slot)) continue;
      const entry = pending.get(slot);
      if (entry && entry.windowIndex === windowIndex)
        due.push({ slot, deadline: entry.deadline });
    }
    due.sort((a, b) => a.deadline - b.deadline || a.slot - b.slot);

    for (const item of due) {
      const event = trySchedule(item.slot, window, item.deadline);
      if (event) {
        events.push(event);
        scheduled.add(item.slot);
        pending.delete(item.slot);
        processQueue(event.handoverAt + FLOAT_TOL);
        continue;
      }
      // 仅当之后再无可承接的非保护窗时，才判定为不可行并记录缺口
      const spill = nextOpenWindow(windowIndex);
      const canRetryLater =
        spill !== null && spill.start + spec.overlapSeconds / 2 <= item.deadline + FLOAT_TOL;
      if (!canRetryLater) {
        failures.push(buildFailure(item.slot, window, item.deadline));
        failed.add(item.slot);
        pending.delete(item.slot);
      }
    }
  }
  processQueue(horizon);

  // 兜底：仍有到期换电需求却从未在任何非保护窗得到处理（例如全部窗口被保护）
  for (const [slot, entry] of pending) {
    if (scheduled.has(slot) || failed.has(slot)) continue;
    const window = windows[entry.windowIndex] ?? windows[windows.length - 1];
    failures.push(buildFailure(slot, window, entry.deadline));
    failed.add(slot);
  }

  stabilize(events, previous ?? null);
  const affectedSlots = diffAffected(events, previous ?? null);
  const corridorPeak = peakOverlap(corridorIntervals);
  const chargerPeak = peakOverlap(chargerIntervals);

  // 每架飞机的最终电量：在空中按其当前值守灯点核算，在地面按充电积分
  const runtime = states.map((state) => {
    let finalSocWh: number;
    if (state.ground) finalSocWh = groundEnergyAt(state, spec, horizon);
    else {
      const slot = slotFlownBy(events, state.spec.id, horizon);
      finalSocWh = slot >= 0 ? energyAt(state, slot, horizon) : state.flying!.startWh;
    }
    return {
      id: state.spec.id,
      role: state.spec.role,
      batteryWh: state.spec.batteryWh,
      returnWh: state.spec.returnWh,
      swaps: events.filter(
        (e) => e.inAircraft === state.spec.id || e.outAircraft === state.spec.id,
      ).length,
      finalSocWh: Math.max(0, finalSocWh),
    };
  });

  return {
    spec,
    feasible: failures.length === 0,
    events: events.sort((a, b) => a.handoverAt - b.handoverAt || a.slot - b.slot),
    failures,
    affectedSlots,
    aircraft: runtime,
    checks: {
      covered: true,
      corridorPeak,
      chargerPeak,
      violations: [],
      handoverSeparations: [],
      energyBreaches: [],
      protectionBreaches: [],
    },
    recompute: (previous?.recompute ?? 0) + (previous ? 1 : 0),
    total: horizon,
  };
}

function buildEnergyNodes(
  plan: ShowPlan,
  profiles: ReturnType<typeof slotEnergyProfiles>,
  hoverBurn: number,
): EnergyNode[][] {
  const table: EnergyNode[][] = [];
  for (let slot = 0; slot < plan.count; slot++) {
    const nodes: EnergyNode[] = [
      { t: 0, cum: 0 },
      { t: plan.formations[0].hold, cum: plan.formations[0].hold * hoverBurn },
    ];
    plan.legs.forEach((leg, i) => {
      nodes.push({ t: leg.end, cum: profiles[slot].cumulativeAtLegEnd[i] });
      nodes.push({
        t: leg.end + plan.formations[i + 1].hold,
        cum: profiles[slot].cumulativeAtHoldEnd[i + 1],
      });
    });
    table.push(nodes);
  }
  return table;
}

function peakOverlap(intervals: { start: number; end: number }[]): number {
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

function stabilize(events: SwapEvent[], previous: SwapPlan | null) {
  if (!previous) return;
  const bySlot = new Map<number, SwapEvent[]>();
  for (const e of previous.events) {
    const list = bySlot.get(e.slot) ?? [];
    list.push(e);
    bySlot.set(e.slot, list);
  }
  for (const e of events) {
    const prior = bySlot.get(e.slot)?.[e.ordinal];
    e.stable =
      !!prior &&
      prior.inAircraft === e.inAircraft &&
      prior.outAircraft === e.outAircraft &&
      Math.abs(prior.handoverAt - e.handoverAt) < TICK;
  }
}

function diffAffected(events: SwapEvent[], previous: SwapPlan | null): number[] {
  if (!previous) return Array.from(new Set(events.map((e) => e.slot))).sort((a, b) => a - b);
  const prior = new Map(previous.events.map((e) => [`${e.slot}:${e.ordinal}`, e]));
  const affected = new Set<number>();
  for (const e of events) {
    const old = prior.get(`${e.slot}:${e.ordinal}`);
    if (
      !old ||
      old.inAircraft !== e.inAircraft ||
      old.outAircraft !== e.outAircraft ||
      Math.abs(old.handoverAt - e.handoverAt) >= TICK
    )
      affected.add(e.slot);
  }
  for (const e of previous.events)
    if (!events.some((n) => `${n.slot}:${n.ordinal}` === `${e.slot}:${e.ordinal}`))
      affected.add(e.slot);
  return Array.from(affected).sort((a, b) => a - b);
}

function slotFlownBy(events: SwapEvent[], aircraft: number, at: number): number {
  const relevant = events
    .filter((e) => e.inAircraft === aircraft && e.handoverAt <= at + FLOAT_TOL)
    .sort((a, b) => b.handoverAt - a.handoverAt);
  return relevant.length ? relevant[0].slot : -1;
}

export function timeToFull(spec: SwapSpec, batteryWh: number, startWh: number): number {
  return chargeSeconds(spec.chargeCurve, batteryWh, startWh / batteryWh, 1);
}
