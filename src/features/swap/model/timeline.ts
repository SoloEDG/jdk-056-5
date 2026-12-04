/**
 * 换电时间线：把调度事件重放到任意时刻，得到每架飞机的身份、相位、位置与电量。
 * 所有飞机身份（0..primary+reserve-1）在图形改动与重新核算之间保持不变。
 *
 * 性能：能耗表、通道分配、原子动作等静态数据通过 TimelineContext 只构建一次，
 * 逐帧查询复用，避免回放时重复计算。
 */
import type { ShowPlan, Vec3 } from "../../../shared/document";
import { GROUND_BASE, type SwapPlan, type SwapSpec } from "./types";
import { bezier } from "../../paths";
import { locationAt } from "../../timeline";
import { shapePoints } from "../../formations";
import { slotEnergyProfiles } from "./energy";

export type AircraftPhase = "formation" | "up" | "down" | "ground";

export type AircraftFrame = {
  id: number;
  phase: AircraftPhase;
  /** 当前值守灯点（地面/走廊途中可能为 null） */
  slot: number | null;
  position: Vec3;
  /** 当前电量 Wh */
  energyWh: number;
  batteryWh: number;
  /** 0..1 电量分数 */
  soc: number;
  /** 正在参与交接（共处期） */
  handover: boolean;
  /** 走廊航段进度 0..1（仅 up/down 相位有效） */
  transitProgress: number;
};

export type GroundFrame = {
  id: number;
  /** 充电坪占位序号（-1 表示未占坪，例如刚落地排队） */
  pad: number;
  soc: number;
  energyWh: number;
};

export type SwapFrame = {
  aircraft: AircraftFrame[];
  ground: GroundFrame[];
  /** 灯点 -> 在位飞机 id（交接期返回较晚到位者，即新飞机；两机都在天上） */
  occupants: (number | null)[];
  /** 交接共处中的灯点 */
  activeHandovers: number[];
};

type EnergyNode = { t: number; cum: number };
type Action = { at: number; kind: "launch" | "handover" | "depart" | "land"; slot: number; inId: number; outId: number };

export class TimelineContext {
  readonly cumulative: (slot: number, at: number) => number;
  readonly battery: number[];
  readonly lanes: Map<string, number>;
  readonly actions: Action[];
  readonly total: number;
  readonly aircraftTotal: number;

  constructor(
    readonly show: ShowPlan,
    readonly swap: SwapPlan,
  ) {
    const spec = swap.spec;
    this.total = show.total;
    this.aircraftTotal = show.count + spec.reserveCount;
    this.cumulative = makeCumulative(show, spec);
    this.battery = swap.aircraft.map((a) => a.batteryWh);
    this.lanes = buildLaneAssignments(swap);
    this.actions = buildActions(swap);
  }
}

function lerp3(a: Vec3, b: Vec3, t: number): Vec3 {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t };
}

/**
 * 起降走廊通道：同一时刻在走廊中的飞机按通道序号横向错开，
 * 保证共用物理走廊时仍满足真实三维间距。通道按正方形网格布点。
 */
function laneOffset(lane: number, minSeparation: number): Vec3 {
  const columns = 5;
  const col = lane % columns;
  const row = Math.floor(lane / columns);
  const pitch = minSeparation * 1.6;
  return {
    x: (col - (columns - 1) / 2) * pitch,
    y: (row - 1) * pitch,
    z: 0,
  };
}

function buildLaneAssignments(swap: SwapPlan): Map<string, number> {
  const segments = swap.events
    .flatMap((e) => [
      { key: `${e.inAircraft}:up`, from: e.launchAt, to: e.handoverAt },
      { key: `${e.outAircraft}:down`, from: e.departAt, to: e.landAt },
    ])
    .sort((a, b) => a.from - b.from || a.key.localeCompare(b.key));
  const map = new Map<string, number>();
  for (const seg of segments) {
    let candidate = 0;
    const occupied = new Set<number>();
    for (const [key, value] of map) {
      const other = segments.find((s) => s.key === key)!;
      if (other.from < seg.to && other.to > seg.from) occupied.add(value);
    }
    while (occupied.has(candidate)) candidate++;
    map.set(seg.key, candidate);
  }
  return map;
}

function buildActions(swap: SwapPlan): Action[] {
  const actions: Action[] = [];
  for (const event of swap.events) {
    actions.push(
      { at: event.launchAt, kind: "launch", slot: event.slot, inId: event.inAircraft, outId: event.outAircraft },
      { at: event.handoverAt, kind: "handover", slot: event.slot, inId: event.inAircraft, outId: event.outAircraft },
      { at: event.departAt, kind: "depart", slot: event.slot, inId: event.inAircraft, outId: event.outAircraft },
      { at: event.landAt, kind: "land", slot: event.slot, inId: event.inAircraft, outId: event.outAircraft },
    );
  }
  return actions.sort((a, b) => a.at - b.at);
}

function slotPosition(show: ShowPlan, slot: number, time: number): Vec3 {
  const location = locationAt(show, time);
  if (location.leg) return bezier(location.leg.paths[slot], location.progress);
  return shapePoints(location.formation!, show.count)[slot];
}

function makeCumulative(show: ShowPlan, spec: SwapSpec) {
  const profiles = slotEnergyProfiles(show, spec);
  const tables: EnergyNode[][] = [];
  for (let slot = 0; slot < show.count; slot++) {
    const nodes: EnergyNode[] = [
      { t: 0, cum: 0 },
      { t: show.formations[0].hold, cum: show.formations[0].hold * spec.hoverBurn },
    ];
    show.legs.forEach((leg, i) => {
      nodes.push({ t: leg.end, cum: profiles[slot].cumulativeAtLegEnd[i] });
      nodes.push({
        t: leg.end + show.formations[i + 1].hold,
        cum: profiles[slot].cumulativeAtHoldEnd[i + 1],
      });
    });
    tables.push(nodes);
  }
  return (slot: number, at: number) => {
    const nodes = tables[slot];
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
  };
}

function chargeAt(startWh: number, batteryWh: number, spec: SwapSpec, seconds: number) {
  let soc = Math.max(0, Math.min(1, startWh / batteryWh));
  let remain = Math.max(0, seconds);
  const step = 0.25;
  while (remain > 1e-9 && soc < 1 - 1e-9) {
    const power = powerAt(spec, soc);
    if (power <= 1e-9) break;
    const dt = Math.min(step, remain);
    soc = Math.min(1, soc + (power * dt) / batteryWh);
    remain -= dt;
  }
  return soc * batteryWh;
}

function powerAt(spec: SwapSpec, soc: number): number {
  const curve = spec.chargeCurve;
  for (let i = 0; i < curve.length - 1; i++) {
    const a = curve[i];
    const b = curve[i + 1];
    if (soc >= a.soc && soc <= b.soc) {
      const t = b.soc === a.soc ? 0 : (soc - a.soc) / (b.soc - a.soc);
      return a.power + (b.power - a.power) * t;
    }
  }
  return curve[curve.length - 1].power;
}

/** 基于预计算上下文求某一时刻的完整帧（轻量，无静态数据重建） */
export function frameWithContext(ctx: TimelineContext, time: number): SwapFrame {
  const { show, swap } = ctx;
  const spec = swap.spec;
  const total = ctx.aircraftTotal;
  const transit = spec.transitSeconds;
  const { cumulative, battery, lanes } = ctx;

  const phase = new Array<AircraftPhase>(total).fill("ground") as AircraftPhase[];
  const slotOf = new Array<number | null>(total).fill(null);
  const stintStart = new Array<number>(total).fill(0);
  const startWh = new Array<number>(total).fill(0);
  const groundSince = new Array<number>(total).fill(0);
  const groundWh = new Array<number>(total).fill(0);

  for (let id = 0; id < total; id++) {
    if (id < show.count) {
      phase[id] = "formation";
      slotOf[id] = id;
      stintStart[id] = 0;
      startWh[id] = battery[id];
    } else {
      phase[id] = "ground";
      groundSince[id] = 0;
      groundWh[id] = battery[id];
    }
  }

  const occupants: (number | null)[] = Array.from({ length: show.count }, (_, slot) => slot);
  const activeHandovers = new Set<number>();

  // 重放不晚于 time 的原子动作
  for (const action of ctx.actions) {
    if (action.at > time + 1e-9) break;
    const { kind, slot, inId, outId } = action;
    if (kind === "launch") {
      const launchWh = chargeAt(groundWh[inId], battery[inId], spec, action.at - groundSince[inId]);
      phase[inId] = "up";
      slotOf[inId] = slot;
      stintStart[inId] = action.at;
      startWh[inId] = launchWh - swap.aircraft[inId].returnWh;
    } else if (kind === "handover") {
      phase[inId] = "formation";
      activeHandovers.add(slot);
      occupants[slot] = inId;
    } else if (kind === "depart") {
      phase[outId] = "down";
      slotOf[outId] = slot;
    } else if (kind === "land") {
      activeHandovers.delete(slot);
      const burn =
        cumulative(slot, action.at - transit) - cumulative(slot, stintStart[outId]);
      const landed = Math.max(0, startWh[outId] - burn - swap.aircraft[outId].returnWh);
      phase[outId] = "ground";
      slotOf[outId] = null;
      groundSince[outId] = action.at;
      groundWh[outId] = landed;
    }
  }

  // 当前时刻每架在走廊中飞机的通道序号
  const activeLane = new Map<number, number>();
  for (const e of swap.events) {
    if (time >= e.launchAt - 1e-9 && time < e.handoverAt - 1e-9)
      activeLane.set(e.inAircraft, lanes.get(`${e.inAircraft}:up`) ?? 0);
    if (time >= e.departAt - 1e-9 && time < e.landAt - 1e-9)
      activeLane.set(e.outAircraft, lanes.get(`${e.outAircraft}:down`) ?? 0);
  }

  const frames: AircraftFrame[] = [];
  for (let id = 0; id < total; id++) {
    let position: Vec3 = GROUND_BASE;
    let energyWh = battery[id];
    let handover = false;
    let transitProgress = 0;

    if (phase[id] === "ground") {
      position = GROUND_BASE;
      energyWh = chargeAt(groundWh[id], battery[id], spec, time - groundSince[id]);
    } else if (phase[id] === "up") {
      const event = swap.events.find(
        (e) => e.inAircraft === id && time >= e.launchAt && time < e.handoverAt + 1e-9,
      );
      const target = event ? slotPosition(show, event.slot, time) : GROUND_BASE;
      transitProgress = event
        ? Math.max(0, Math.min(1, (time - event.launchAt) / transit))
        : 0;
      const lane = laneOffset(activeLane.get(id) ?? 0, spec.minSeparation);
      const laneBottom = { x: lane.x, y: lane.y, z: GROUND_BASE.z };
      const laneTop = { x: lane.x, y: lane.y, z: target.z };
      if (transitProgress <= 0.8) {
        position = lerp3(laneBottom, laneTop, transitProgress / 0.8);
      } else {
        position = lerp3(laneTop, target, (transitProgress - 0.8) / 0.2);
      }
      energyWh = startWh[id] + swap.aircraft[id].returnWh * (1 - transitProgress);
    } else if (phase[id] === "down") {
      const event = swap.events.find(
        (e) => e.outAircraft === id && time >= e.departAt && time < e.landAt + 1e-9,
      );
      const origin = event ? slotPosition(show, event.slot, time) : GROUND_BASE;
      transitProgress = event
        ? Math.max(0, Math.min(1, (time - event.departAt) / transit))
        : 0;
      const lane = laneOffset(activeLane.get(id) ?? 0, spec.minSeparation);
      const laneTop = { x: lane.x, y: lane.y, z: origin.z };
      const laneBottom = { x: lane.x, y: lane.y, z: GROUND_BASE.z };
      if (transitProgress <= 0.2) {
        position = lerp3(origin, laneTop, transitProgress / 0.2);
      } else {
        position = lerp3(laneTop, laneBottom, (transitProgress - 0.2) / 0.8);
      }
      const slot = event?.slot ?? slotOf[id] ?? 0;
      const burn =
        cumulative(slot, event ? event.departAt : time) - cumulative(slot, stintStart[id]);
      energyWh = Math.max(
        0,
        startWh[id] - burn - swap.aircraft[id].returnWh * transitProgress,
      );
    } else {
      const slot = slotOf[id]!;
      position = slotPosition(show, slot, time);
      const burn = cumulative(slot, time) - cumulative(slot, stintStart[id]);
      energyWh = startWh[id] - burn;
      handover = activeHandovers.has(slot);
      if (handover) {
        const event = swap.events.find(
          (e) => e.slot === slot && time >= e.handoverAt - 1e-9 && time <= e.departAt + 1e-9,
        );
        if (event && event.inAircraft === id)
          position = { ...position, z: position.z + spec.handoverOffset };
      }
    }

    frames.push({
      id,
      phase: phase[id],
      slot: slotOf[id],
      position,
      energyWh: Math.max(0, energyWh),
      batteryWh: battery[id],
      soc: battery[id] > 0 ? Math.max(0, Math.min(1, energyWh / battery[id])) : 0,
      handover,
      transitProgress,
    });
  }

  const grounded = frames
    .filter((f) => f.phase === "ground")
    .sort(
      (a, b) =>
        (groundSince[a.id] ?? 0) - (groundSince[b.id] ?? 0) || a.id - b.id,
    );
  const ground: GroundFrame[] = grounded.map((f, index) => ({
    id: f.id,
    pad: index < spec.chargers ? index : -1,
    soc: f.soc,
    energyWh: f.energyWh,
  }));

  return { aircraft: frames, ground, occupants, activeHandovers: Array.from(activeHandovers) };
}

/** 兼容签名：内部缓存上下文，连续多帧查询时自动复用 */
const contextCache = new WeakMap<SwapPlan, TimelineContext>();

export function frameAt(show: ShowPlan, swap: SwapPlan, time: number): SwapFrame {
  let ctx = contextCache.get(swap);
  if (!ctx || ctx.show !== show) {
    ctx = new TimelineContext(show, swap);
    contextCache.set(swap, ctx);
  }
  return frameWithContext(ctx, time);
}
