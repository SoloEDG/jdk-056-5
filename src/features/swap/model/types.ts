/**
 * 换电轮换领域模型
 * 时间单位：秒；能量单位：Wh；距离单位：米
 */
import type { ShowPlan } from "../../../shared/document";

/** 充电曲线采样点：soc 为电量分数 0..1，power 为该电量下的充电功率 Wh/s */
export type ChargePoint = { soc: number; power: number };

export type AircraftRole = "primary" | "reserve";

/** 单架飞机的硬件参数（每架可单独覆盖） */
export type AircraftSpec = {
  id: number;
  role: AircraftRole;
  batteryWh: number;
  /** 单次地面↔灯点往返走廊行程的能耗（起飞或降落各计一次） */
  returnWh: number;
};

/** 地面基地位置（灯点在 z≈50，基地在 z=0） */
export const GROUND_BASE = { x: 0, y: 0, z: 0 };

export type SwapSpec = {
  /** 备用机数量，身份编号接在主机之后 */
  reserveCount: number;
  /** 悬停/点亮功耗 Wh/s */
  hoverBurn: number;
  /** 转场每米附加能耗 Wh/m */
  travelBurn: number;
  /** 返航余量 Wh：任何时刻飞机电量不得低于「回程消耗 + 该余量」 */
  reserveMarginWh: number;
  chargeCurve: ChargePoint[];
  /** 起降走廊同时容量（同向通道数） */
  corridorCapacity: number;
  /** 地面充电坪数量 */
  chargers: number;
  /** 地面到灯点的单程飞行秒数 */
  transitSeconds: number;
  /** 交接双机共处同一灯点的重叠秒数 */
  overlapSeconds: number;
  /** 交接时来接班飞机与灯点的垂直错开距离（米） */
  handoverOffset: number;
  /** 全局最小安全间距（米），低于此值即判为冲突 */
  minSeparation: number;
  /** 关键造型：这些编队停留窗口内禁止任何交接机动（灯点始终有人，另由连续性保证） */
  protectedFormationIds: string[];
  defaults: { batteryWh: number; returnWh: number };
  /** 按飞机 id 的单机参数覆盖 */
  overrides: Record<number, { batteryWh?: number; returnWh?: number }>;
};

export type SwapFailureReason =
  | "deadline"
  | "protected"
  | "corridor"
  | "reserve"
  | "charger"
  | "energy";

export type SwapFailure = {
  slot: number;
  ordinal: number;
  formationId: string;
  /**  incumbent 最晚必须离开的时刻（低于此刻不换电将无法安全返航） */
  deadline: number;
  reasons: SwapFailureReason[];
  /** 最优候选机在最晚时刻的电量缺口 Wh */
  energyDeficitWh: number;
  /** 松弛走廊后仍需的额外通道峰值 */
  corridorShortfall: number;
  /** 松弛机队后仍缺的飞机数 */
  reserveShortfall: number;
  /** 松弛充电坪后仍缺的坪位数 */
  chargerShortfall: number;
};

export type SwapEvent = {
  slot: number;
  ordinal: number;
  formationId: string;
  /** 接班机起飞（地面） */
  launchAt: number;
  /** 接班机抵达灯点，双机共处开始 */
  handoverAt: number;
  /** 交班机离开灯点，共处结束 */
  departAt: number;
  /** 交班机落地 */
  landAt: number;
  outAircraft: number;
  inAircraft: number;
  /** 共处期间实测最小三维间距（校验器回填） */
  minSeparation: number;
  /** 与上一轮计划相比身份/时刻是否保持 */
  stable: boolean;
};

export type SeparationViolation = {
  first: number;
  second: number;
  time: number;
  distance: number;
  context: "handover" | "transit" | "formation";
};

export type SwapCheck = {
  covered: boolean;
  corridorPeak: number;
  chargerPeak: number;
  violations: SeparationViolation[];
  /** 每次交接共处期的最小间距（含与邻近灯点的检查） */
  handoverSeparations: { slot: number; time: number; min: number }[];
  energyBreaches: { aircraft: number; time: number; socWh: number }[];
  protectionBreaches: { slot: number; time: number }[];
};

export type AircraftRuntime = {
  id: number;
  role: AircraftRole;
  batteryWh: number;
  returnWh: number;
  swaps: number;
  finalSocWh: number;
};

export type SwapPlan = {
  spec: SwapSpec;
  feasible: boolean;
  events: SwapEvent[];
  failures: SwapFailure[];
  /** 图形改动后轮换发生变化的灯点编号 */
  affectedSlots: number[];
  aircraft: AircraftRuntime[];
  checks: SwapCheck;
  recompute: number;
  total: number;
};

export type HoldWindow = { formationId: string; index: number; start: number; end: number };

/** 由演出计划推导全部停留窗口（只允许在停留窗口内交接） */
export function holdWindows(plan: ShowPlan): HoldWindow[] {
  const windows: HoldWindow[] = [
    {
      formationId: plan.formations[0].id,
      index: 0,
      start: 0,
      end: plan.formations[0].hold,
    },
  ];
  plan.legs.forEach((leg, i) => {
    windows.push({
      formationId: plan.formations[i + 1].id,
      index: i + 1,
      start: leg.end,
      end: leg.end + plan.formations[i + 1].hold,
    });
  });
  return windows;
}
